const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const engineTools = import('../../tools/audio-engine-session.mjs');

function requireBuiltExecutable(context, engineTools, name) {
  const executable = join(engineTools.builtExecutableDirectory(), name);
  if (existsSync(executable)) return executable;

  const message = `Native audio engine executable is missing: ${executable}. Run npm run build:audio-engine.`;
  if (process.env[engineTools.requireExecutableEnv] === '1') assert.fail(message);
  context.skip(message);
  return null;
}

async function checkNullSession(context, variant) {
  const tools = await engineTools;
  const executable = requireBuiltExecutable(context, tools,
    tools.executableNames(process.platform, process.arch)[variant]);
  if (!executable) return;

  await tools.withAudioEngine(executable, ['--backend', 'null'], async session => {
    const { message: hello } = await session.receive('hello');
    assert.equal(hello.version, tools.protocolVersion);
    assert.ok(hello.backends.includes('null'));

    await session.send({ type: 'hello', version: tools.protocolVersion });
    await session.send({ type: 'openSession', sampleRate: 48000, outputChannels: 2, inputChannels: 0, periodFrames: 128 });
    const { message: opened } = await session.receive('sessionState', message => message.state === 'open');
    assert.equal(opened.sampleRate, 48000);
    assert.equal(opened.outputChannels, 2);
    assert.equal(opened.inputChannels, 0);
    assert.equal(opened.periodFrames, 128);
    assert.equal(opened.width, 2);

    const frames = 193;
    const planar = Buffer.alloc(2 * frames * Float32Array.BYTES_PER_ELEMENT);
    for (let i = 0; i < frames; i += 1) {
      planar.writeFloatLE((i % 17) / 20, i * 4);
      planar.writeFloatLE(-(i % 29) / 30, (frames + i) * 4);
    }
    await session.send({ type: 'renderNull', frames }, planar);
    const { message: rendered, attachment } = await session.receive('nullOutput');
    assert.equal(rendered.frames, frames);
    assert.equal(rendered.channelCount, 2);
    assert.equal(attachment.length, planar.length);
    for (let offset = 0; offset < planar.length; offset += 4) {
      const actual = attachment.readFloatLE(offset);
      const expected = planar.readFloatLE(offset);
      assert.ok(Math.abs(actual - expected) < 1e-6, `sample ${offset / 4}: ${actual} differs from ${expected}`);
    }

    await session.send({ type: 'closeSession' });
    await session.receive('sessionState', message => message.state === 'closed');
    const { code, signal, diagnostics } = await session.finish();
    assert.equal(signal, null, diagnostics);
    assert.equal(code, 0, diagnostics);
  });
}

test('native audio engine baseline opens, renders and closes a null session over stdio',
  context => checkNullSession(context, 'baseline'));

async function withProcessTap(context, action) {
  const tools = await engineTools;
  const executable = process.env.EFFETUNE_TEST_TAP_EXECUTABLE || requireBuiltExecutable(
    context, tools, tools.executableNames(process.platform, process.arch).baseline);
  if (!executable) return;
  await tools.withAudioEngine(executable, ['--backend', 'null'], async session => {
    assert.equal((await session.receive('hello')).message.processTap, true);
    await session.send({ type: 'hello', version: 1 });
    await session.send({ type: 'openSession', inputDeviceId: 'none', outputChannels: 2 });
    const opened = (await session.receive('sessionState', m => m.state === 'open')).message;
    await session.send({ type: 'startStream' });
    const initial = (await session.receive('networkDelayApplied')).message;
    assert.equal(initial.outputGeneration, opened.outputGeneration);
    assert.equal(initial.localEnabled, true);
    await session.send({ type: 'listTapApps', requestId: 91 });
    const { apps, requestId } = (await session.receive('tapApps')).message;
    assert.equal(requestId, 91);
    assert.ok(apps.some(app => app.token === 'allow' && app.sameOutput));
    const state = async (generation, expected) => (await session.receive('inputState',
      m => m.source === 'processTap' && m.generation === generation && m.state === expected)).message;
    const select = async (generation, token = 'allow') => {
      await session.send({ type: 'prepareTap', generation, token });
      await session.receive('tapPrepared', m => m.generation === generation);
      await session.send({ type: 'startTap', generation });
      await state(generation, 'processing');
    };
    await action(session, { apps, state, select });
    const eof = performance.now();
    assert.equal((await session.finish()).code, 0);
    assert.ok(performance.now() - eof < 2000, 'parent EOF waited for pending HAL work');
  }, { env: { ...process.env, EFFETUNE_AUDIO_ENGINE_NULL: '1', EFFETUNE_TEST_PROCESS_TAP: '1' } });
}

async function configureTapEffect(session, type, parameters, masterBypass = false) {
  const { encodeDspPipelineDescriptor } = await import('../../js/audio/dsp-pipeline-descriptor.js');
  const { DSP_PARAM_PACKERS } = await import('../../js/audio/dsp-params.generated.js');
  const effects = Array.isArray(type) ? type : [{type, parameters}];
  const descriptor = Buffer.from(encodeDspPipelineDescriptor(effects.map((effect, i) => ({
    instanceId:i + 1, enabled:effect.enabled ?? true, inputBus:0, outputBus:0, sectionGate:true,
  }))));
  const buffers = [descriptor];
  let paramsOffset = descriptor.length;
  const plugins = effects.map((effect, i) => {
    const packer = DSP_PARAM_PACKERS.get(effect.type);
    const params = packer.pack(effect.parameters ?? {});
    const plugin = {id:i + 1, type:effect.type, layoutHash:packer.hash, paramsOffset, paramsCount:params.length};
    buffers.push(Buffer.from(params.buffer));
    paramsOffset += params.byteLength;
    return plugin;
  });
  await session.send({type:'configurePipeline',revision:1,masterBypass,descriptorBytes:descriptor.length,plugins},
    Buffer.concat(buffers));
}

test('process tap verifies consent, ignores late start and checks local gain at the output', context =>
  withProcessTap(context, async (session, { state, select }) => {
    await session.send({ type: 'prepareTap', generation: 1, token: 'deny' });
    assert.equal((await state(1, 'failed')).reason, 'permissionDenied');
    await session.send({ type: 'prepareTap', generation: 2, token: 'delayed' });
    await state(2, 'preparing');
    await session.send({ type: 'stopTap', generation: 2 });
    await session.send({ type: 'startTap', generation: 2 });
    assert.equal((await state(2, 'stopped')).reason, 'cancelled');
    await select(3);
    let peak = 0;
    while (peak < .2) {
      await session.receive('clock');
      await session.send({ type: 'testReadOutput' });
      peak = (await session.receive('testOutput')).message.peak;
    }
    await session.send({ type: 'setNetworkOutputLocalDelay', requestId: 5, localEnabled: false });
    assert.equal((await state(3, 'stopped')).reason, 'localDisabled');
    assert.equal((await session.receive('networkDelayApplied', m => m.requestId === 5)).message.localEnabled, false);
    await session.send({ type: 'prepareTap', generation: 4, token: 'allow' });
    assert.equal((await state(4, 'failed')).reason, 'localDisabled');
    await session.send({ type: 'setNetworkOutputLocalDelay', requestId: 6, localEnabled: true });
    assert.equal((await session.receive('networkDelayApplied', m => m.requestId === 6)).message.localEnabled, true);
    await select(5);
  }));

test('process tap refresh discovers a second player during capture and can select it next', context =>
  withProcessTap(context, async (session, { apps, state, select }) => {
    assert.ok(!apps.some(app => app.token === 'second'));
    await session.send({ type: 'watchTapApp', requestId: 1, identity: 'fixture-player' });
    const match = (await session.receive('tapMatch', m => m.requestId === 1)).message;
    await select(1, match.token);
    await session.send({ type: 'listTapApps', requestId: 2 });
    const refreshed = (await session.receive('tapApps', m => m.requestId === 2)).message;
    const second = refreshed.apps.find(app => app.name === 'Second player' && app.sameOutput);
    assert.ok(second);
    await session.send({ type: 'stopTap', generation: 1 });
    assert.equal((await state(1, 'stopped')).reason, 'cancelled');
    await select(2, second.token);
  }));

test('process tap leaves input on for preview and detects a stopped capture clock', context =>
  withProcessTap(context, async (session, { state, select }) => {
    await session.send({ type: 'frequencyPreview', frequency: 440 });
    await select(1);
    await session.send({ type: 'frequencyPreview', frequency: 0 });
    await session.send({ type: 'stopTap', generation: 1 });
    assert.equal((await state(1, 'stopped')).reason, 'cancelled');
    await select(2, 'lost');
    assert.equal((await state(2, 'failed')).reason, 'inputLost');
    await session.send({ type: 'prepareTap', generation: 3, token: 'blocked' });
    await state(3, 'preparing');
    await session.send({ type: 'beginPluginAsset', transferId: 67, byteLength: 4096 });
  }));

test('process tap follows input mixing and wakes a stopped output only for the selected app', context =>
  withProcessTap(context, async (session, { state, select }) => {
    await select(1);
    // Browser capture writes the ordinary feed port. Both .25 inputs must reach the same output.
    const {kinds, encodeFrame} = require('../../electron/audio-engine-protocol.cjs');
    const frames = 9600;
    const pcm = Buffer.from(new Float32Array(frames * 2).fill(.25).buffer);
    await session.write(encodeFrame(kinds.feed,{type:'feed',channelCount:2,frames,generation:1,sourceFrame:0},pcm));
    const first = (await session.receive('clock')).message.pipelineFrame;
    await session.receive('clock', m => m.pipelineFrame >= first + frames);
    await session.send({type:'testReadOutput'});
    assert.ok((await session.receive('testOutput')).message.peak > .4, 'Browser and app audio must mix');
    await session.send({type:'feedSilence',generation:1,sourceFrame:frames});
    await session.send({ type: 'fileStart', generation: 1, track: 1, startFrame: 0,
      sampleRate: 48000, channelCount: 2, gain: 1 });
    await session.receive('clock', m => m.fileGeneration === 1 && m.fileTrack === 1);
    await session.send({ type: 'setInputMix', enabled:false });
    assert.equal((await state(1, 'stopped')).reason, 'conflict');
    await session.send({ type:'watchTapApp', requestId:12, identity:'fixture-player' });
    await session.send({ type:'stopStream' });
    await session.receive('sessionState', m => m.state === 'stopped');
    await session.send({ type:'setInputMix', enabled:true });
    await session.receive('tapWake', m => m.requestId === 12);
    await session.send({ type:'startStream' });
    const {token} = (await session.receive('tapMatch', m => m.requestId === 12)).message;
    await select(2, token);
    await session.send({ type:'stopTap', generation:2 });
    assert.equal((await state(2, 'stopped')).reason, 'cancelled');
  }));

test('process tap preserves a playing Browser and its local delay through registration, release and reacquisition', context =>
  withProcessTap(context, async (session, {state, select}) => {
    const {kinds, encodeFrame} = require('../../electron/audio-engine-protocol.cjs');
    const readPeak = async () => {
      await session.send({type:'testReadOutput'});
      return (await session.receive('testOutput')).message;
    };
    await session.send({type:'setNetworkOutputLocalDelay',requestId:8,active:true,delayMs:200,localEnabled:true});
    await session.receive('networkDelayApplied', m => m.localDelaySamples === 9600);
    // Two seconds of real feed fit the ring. No further writes or asynchronous JS timer
    // are needed during the handovers. The 200 ms delay outlasts each observation.
    const frames = 96000;
    const pcm = Buffer.from(new Float32Array(frames * 2).fill(.375).buffer);
    await session.write(encodeFrame(kinds.feed,{type:'feed',channelCount:2,frames,generation:1,sourceFrame:0},pcm));
    do { await session.receive('clock'); } while ((await readPeak()).peak < .35);
    const checkBrowser = async operation => {
      await readPeak();
      const start = (await session.receive('clock')).message.pipelineFrame;
      let now = start;
      while (now < start + 3840) {
        now = (await session.receive('clock')).message.pipelineFrame;
        const out = await readPeak();
        if (out.frames) assert.ok(out.peak >= .35, `${operation} cut the Browser output at frame ${now}`);
      }
    };
    await session.send({type:'prepareTap',generation:1,token:'allow'});
    await session.receive('tapPrepared');
    await checkBrowser('registering the tap');
    await session.send({type:'startTap',generation:1});
    await state(1,'processing');
    await session.send({type:'stopTap',generation:1});
    await state(1,'stopped');
    await checkBrowser('releasing the tap');
    await select(2);
    await checkBrowser('reacquiring the tap');
    await session.send({type:'stopTap',generation:2});
    await state(2,'stopped');
  }));

test('process tap drops DSP and local delay history and accepts valid digital silence', context =>
  withProcessTap(context, async (session, { state, select }) => {
    await configureTapEffect(session, [
      {type:'OscillatorPlugin', enabled:false},
      {type:'DelayPlugin', parameters:{ds:150, dp:0, mx:100, fb:0}},
    ]);
    await session.receive('pipelineApplied');
    await session.send({ type: 'setNetworkOutputLocalDelay', requestId: 8, active: true,
      delayMs: 150, localEnabled: true });
    const delay = (await session.receive('networkDelayApplied', m => m.requestId === 8)).message;
    assert.equal(delay.localDelaySamples, 7200);
    await select(1);
    const readPeak = async () => {
      await session.receive('clock');
      await session.send({ type: 'testReadOutput' });
      return (await session.receive('testOutput')).message;
    };
    while ((await readPeak()).peak < .2) { /* Wait for both 150 ms delays. */ }
    await session.send({ type: 'stopTap', generation: 1 });
    await state(1, 'stopped');
    await readPeak();
    await select(2, 'silent');
    let frames = 0;
    while (frames < 110400) {
      const out = await readPeak();
      frames += out.frames;
      assert.equal(out.peak, 0, 'old audio resurfaced after selecting the silent source');
    }
    await session.send({ type: 'stopTap', generation: 2 });
    assert.equal((await state(2, 'stopped')).reason, 'cancelled');
  }));

test('process tap remains selected alongside a source-generating chain', context =>
  withProcessTap(context, async (session, { state, select }) => {
    await select(1);
    await configureTapEffect(session, 'OscillatorPlugin', {});
    await session.receive('pipelineApplied');
    await session.send({ type:'stopTap', generation:1 });
    assert.equal((await state(1, 'stopped')).reason, 'cancelled');
  }));

test('process tap retains its selection through bypass, chain edits and output transitions', context =>
  withProcessTap(context, async (session, { state, select }) => {
    const receiveWhileSelected = async (type, matches = () => true) => {
      for (;;) {
        const frame = await session.readFrame();
        assert.ok(frame, `sidecar exited while waiting for ${type}`);
        const m = frame.message;
        if (m.type === 'inputState' && m.source === 'processTap' && m.generation === 1)
          assert.ok(m.state !== 'failed' && m.state !== 'stopped', `selection ended: ${m.reason}`);
        if (m.type === type && matches(m)) return m;
      }
    };
    const assertReturning = async operation => {
      // At 48 kHz this spans both the 2400-sample output delay and the 30 ms fade.
      const windowFrames = 4800;
      const first = (await receiveWhileSelected('clock')).pipelineFrame;
      await receiveWhileSelected('clock', m => m.pipelineFrame >= first + windowFrames);
      const readOutput = async () => {
        await session.send({ type: 'testReadOutput' });
        return receiveWhileSelected('testOutput');
      };
      await readOutput(); // Discard samples from before the edit and its settling period.
      let frames = 0, peak = 0;
      // Accumulate a fixed interval of actual output, including any capture re-priming.
      while (frames < windowFrames) {
        await receiveWhileSelected('clock');
        const output = await readOutput();
        frames += output.frames;
        peak = Math.max(peak, output.peak);
      }
      assert.ok(peak > .1, `selected app returned peak ${peak} over ${frames} frames after ${operation}`);
    };
    await select(1);
    for (const [type, bypass] of [['VolumePlugin', true], ['VolumePlugin', false], ['DelayPlugin', false]]) {
      await configureTapEffect(session, type, {}, bypass);
      await receiveWhileSelected('pipelineApplied');
      await assertReturning(`${type} (master bypass ${bypass})`);
    }
    for (const samples of [2400, 0]) {
      await session.send({ type: 'setOutputDelay', samples });
      await receiveWhileSelected('outputDelaySet', m => m.samples === samples);
      await assertReturning(`output delay ${samples}`);
    }
    for (const gain of [.75, 1]) {
      await session.send({ type: 'fadeOutput', gain, duration: .03 });
      await receiveWhileSelected('outputFaded', m => m.gain === gain);
      await assertReturning(`output fade to ${gain}`);
    }
    await session.send({ type: 'stopTap', generation: 1 });
    assert.equal((await state(1, 'stopped')).reason, 'cancelled');
  }));

test('process tap stays unavailable on an ordinary null device with a version-one parent', async context => {
  const tools = await engineTools;
  const executable = process.env.EFFETUNE_TEST_TAP_EXECUTABLE || requireBuiltExecutable(
    context, tools, tools.executableNames(process.platform, process.arch).baseline);
  if (!executable) return;
  await tools.withAudioEngine(executable, ['--backend', 'null'], async session => {
    assert.equal((await session.receive('hello')).message.processTap, false);
    await session.send({ type: 'hello', version: 1 });
    await session.send({ type: 'openSession', inputDeviceId: 'null-in', outputChannels: 2 });
    assert.equal((await session.receive('sessionState')).message.inputChannels, 2);
    await session.send({ type: 'listTapApps', requestId: 1 });
    assert.equal((await session.receive('commandRejected')).message.command, 'listTapApps');
    await session.send({ type: 'startStream' });
    await session.receive('clock', m => m.pipelineFrame > 0);
    await session.send({ type: 'closeSession' });
    await session.receive('sessionState', m => m.state === 'closed');
    assert.equal((await session.finish()).code, 0);
  }, { env: { ...process.env, EFFETUNE_AUDIO_ENGINE_NULL: '1', EFFETUNE_TEST_PROCESS_TAP: '0' } });
});

test('rebuilding a running device holds all output until the matching restore finishes', async context => {
  const tools = await engineTools;
  const executable = requireBuiltExecutable(context,tools,tools.executableNames(process.platform,process.arch).baseline);
  if (!executable) return;
  await tools.withAudioEngine(executable,['--backend','null'],async session => {
    const peak = async () => {
      await session.send({type:'testReadOutput'});
      return (await session.receive('testOutput')).message;
    };
    const release = async id => {
      await session.send({type:'releaseRecovery',recoveryId:id});
      return (await session.receive('recoveryReleased',m => m.recoveryId === id)).message.accepted;
    };
    const readInterval = async () => {
      await session.receive('clock');
      return peak();
    };
    const assertSilentFrames = async message => {
      let observed = 0;
      while (observed < 4096) {
        const interval = await readInterval();
        assert.equal(interval.peak, 0, message);
        observed += interval.frames;
      }
      assert.ok(observed >= 4096);
    };
    await session.receive('hello');
    await session.send({type:'hello',version:1});
    await session.send({type:'openSession',sampleRate:48000,outputChannels:4,inputDeviceId:'null-in'});
    assert.equal((await session.receive('dspReady')).message.recoveryId,0);
    await session.send({type:'testSetInput',level:.25});
    assert.equal((await session.receive('testInputSet')).message.accepted,true);
    await session.send({type:'startStream'});
    await session.receive('clock', m => m.pipelineFrame >= 8192);
    assert.ok((await peak()).peak > .2,'the test input reached the real-time device');
    await session.send({type:'testDeviceReset',outputChannels:2});
    const id = (await session.receive('dspReady')).message.recoveryId;
    assert.ok(id > 0);
    await peak();
    assert.equal(await release(id+1),false);
    await assertSilentFrames('A recovery hold must mute every observed callback.');
    assert.equal(await release(id),true);
    assert.equal(await release(id),false);
    let restored;
    do {
      restored = await readInterval();
    } while (restored.peak <= .2);
    assert.ok(restored.peak > .2);
    await session.send({type:'stopStream'});
    await session.receive('sessionState',m => m.state === 'stopped');
    await peak();
    await session.send({type:'testSetInput',level:0});
    await session.receive('testInputSet');
    await session.send({type:'startStream'});
    await session.receive('sessionState',m => m.state === 'running');
    await assertSilentFrames('Restart replayed audio from the previous capture clock.');
    await session.send({type:'closeSession'});
    await session.receive('sessionState',m => m.state === 'closed');
    assert.equal((await session.finish()).code,0);
  },{env:{...process.env,EFFETUNE_AUDIO_ENGINE_NULL:'1'}});
});
test('native audio engine v3 opens, renders and closes a null session over stdio',
  { skip: process.arch !== 'x64' }, context => checkNullSession(context, 'v3'));

test('native audio engine rejects an oversized frame before reading its body', async context => {
  const tools = await engineTools;
  const { baseline } = tools.executableNames(process.platform, process.arch);
  const executable = requireBuiltExecutable(context, tools, baseline);
  if (!executable) return;

  await tools.withAudioEngine(executable, ['--backend', 'null'], async session => {
    await session.receive('hello');
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(tools.maximumFrameBytes + 1);
    await session.write(prefix);
    assert.equal(await session.readFrame(), null);
    const { code, signal } = await session.finish();
    assert.equal(signal, null);
    assert.ok(Number.isInteger(code) && code !== 0);
  });
});

test('native audio engine enumerates the null backend as JSON without opening a session', async context => {
  const tools = await engineTools;
  const { baseline } = tools.executableNames(process.platform, process.arch);
  const executable = requireBuiltExecutable(context, tools, baseline);
  if (!executable) return;

  const result = spawnSync(executable, ['--list-devices', '--backend', 'null'], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const listing = JSON.parse(result.stdout);
  assert.equal(listing.backend, 'null');
  assert.equal(listing.backends[0], process.platform === 'win32' ? 'wasapi' : 'miniaudio');
  assert.ok(Array.isArray(listing.inputs));
  assert.ok(Array.isArray(listing.outputs));
});

test('native audio engine network PCM acknowledgements keep the same source epoch flowing', async context => {
  const tools = await engineTools;
  const { baseline } = tools.executableNames(process.platform, process.arch);
  const executable = requireBuiltExecutable(context, tools, baseline);
  if (!executable) return;

  await tools.withAudioEngine(executable, ['--backend', 'null'], async session => {
    await session.receive('hello');
    await session.send({ type: 'hello', version: tools.protocolVersion });
    await session.send({ type: 'openSession', sampleRate: 44100, outputChannels: 2, inputChannels: 0, periodFrames: 128 });
    await session.receive('sessionState', message => message.state === 'open');
    await session.send({ type: 'setNetworkOutputPort', attached: true });

    const frames = 2048;
    const input = Buffer.alloc(2 * frames * Float32Array.BYTES_PER_ELEMENT);
    for (let i = 0; i < frames; i += 1) {
      input.writeFloatLE(0.25, i * 4);
      input.writeFloatLE(-0.5, (frames + i) * 4);
    }
    let epoch;
    for (let packet = 0; packet < 10; packet += 1) {
      await session.send({ type: 'renderNull', frames }, input);
      await session.receive('nullOutput');
      const network = await session.readFrame();
      assert.equal(network.kind, 4);
      assert.equal(network.message.type, 'pcm');
      assert.equal(network.message.frames, frames);
      assert.equal(network.message.sampleRate, 44100);
      assert.equal(network.message.channelCount, 2);
      assert.equal(network.attachment.length, frames * 2 * Int16Array.BYTES_PER_ELEMENT);
      assert.ok(network.attachment.readInt16LE(0) > 0 && network.attachment.readInt16LE(2) < 0);
      epoch ??= network.message.sourceEpoch;
      assert.equal(network.message.sourceEpoch, epoch);
      assert.equal(network.message.sourceFrame, packet * frames);
      await session.send({ type: 'pcm-ack', sourceEpoch: epoch, sourceFrame: network.message.sourceFrame });
    }
    const { code, signal, diagnostics } = await session.finish();
    assert.equal(signal, null, diagnostics);
    assert.equal(code, 0, diagnostics);
  });
});

test('native audio engine v3 reports its dedicated unsupported CPU exit code', async context => {
  const tools = await engineTools;
  const { v3 } = tools.executableNames(process.platform, process.arch);
  if (!v3) {
    context.skip('Only x64 ships a v3 executable.');
    return;
  }
  const executable = requireBuiltExecutable(context, tools, v3);
  if (!executable) return;

  const env = { ...process.env, [tools.forceBaselineEnv]: '1' };
  await tools.withAudioEngine(executable, ['--backend', 'null'], async session => {
    assert.equal(await session.readFrame(), null);
    const { code, signal, diagnostics } = await session.finish();
    assert.equal(signal, null, diagnostics);
    assert.equal(code, tools.unsupportedCpuExitCode, diagnostics);
  }, { env });
});

test('the running native engine drains a burst of control work in order', async context => {
  const tools = await engineTools;
  const names = tools.executableNames(process.platform,process.arch);
  const executable = requireBuiltExecutable(context,tools,names.baseline);
  if (!executable) return;
  await tools.withAudioEngine(executable,['--backend','null'],async session => {
    await session.receive('hello');
    await session.send({type:'hello',version:tools.protocolVersion});
    await session.send({type:'openSession',outputDeviceId:'default',sampleRate:48000,outputChannels:2,coreAudioBufferFrames:2048});
    const opened = await session.receive('sessionState',message => message.state === 'open');
    assert.equal(opened.message.outputBufferFrames,2048);
    await session.send({type:'startStream'});
    await session.receive('sessionState',message => message.state === 'running');
    const count=256;
    await Promise.all(Array.from({length:count},(_,requestId) => session.send({type:'requestDspLatency',requestId})));
    for(let requestId=0;requestId<count;++requestId){
      const reply=await session.receive('dspLatencyResponse');
      assert.equal(reply.message.requestId,requestId);
    }
    assert.equal((await session.finish()).code,0);
  },{env:{...process.env,EFFETUNE_AUDIO_ENGINE_NULL:'1'}});
});
