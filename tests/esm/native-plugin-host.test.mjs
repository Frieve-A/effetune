import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import engineProtocol from '../../electron/audio-engine-protocol.cjs';
import { encodeDspPipelineDescriptor } from '../../js/audio/dsp-pipeline-descriptor.js';
import { getPluginExecutionChannelSelection } from '../../js/audio/plugin-execution-capabilities.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { appleAuClasses, auRun, findBuiltFixture } from '../helpers/native-plugin-fixtures.mjs';
import {
  builtExecutableDirectory, executableNames, protocolVersion, requireExecutableEnv, withAudioEngine,
} from '../../tools/audio-engine-session.mjs';

const { kinds, encodeFrame } = engineProtocol;
const rate = 48000;
const classes = {
  gain: 'EFFE7E01000000000000000000000001',
  latency: 'EFFE7E02000000000000000000000001',
  fault: 'EFFE7E04000000000000000000000001',
};
const engine = join(builtExecutableDirectory(), executableNames(process.platform, process.arch).baseline);

// The test plug-ins are built with the C++ tests of any configuration.
const vst3Fixture = findBuiltFixture('vst3-test-plugins/effetune-test-fault.vst3');
const plugins = vst3Fixture && join(vst3Fixture, '..');
const format = auRun ? 'au' : 'vst3';
const type = auRun ? 'AuPlugin' : 'Vst3Plugin';
const modules = auRun ? [...Object.values(auRun.classes), ...Object.values(appleAuClasses)].map(cid => ({cid, format}))
  : Object.entries(classes).map(([name, cid]) => ({cid, format, path: join(plugins ?? '', `effetune-test-${name}.vst3`)}));

function available(context, shared = false) {
  if (auRun && !shared) { context.skip('Uses the VST 3 fixture parameter or editor contract.'); return false; }
  if (existsSync(engine) && (auRun || plugins)) return true;
  assert.notEqual(process.env[requireExecutableEnv], '1', 'Build the native audio engine and its tests first');
  context.skip('Build the native audio engine and its tests first.');
  return false;
}

// The engine starts one host per node; the fault plug-in names a file after each host's process id
// and logs its editor's events to editor.log.
function withEngine(action, { realtime = false, env: extra = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'effetune-vst3-')));
  const directory = join(root, 'hosts');
  mkdirSync(directory);
  const editorLog = join(root, 'editor.log');
  const env = { ...process.env, EFFETUNE_TEST_FAULT_PIDS: directory, EFFETUNE_TEST_FAULT_EDITOR: editorLog, ...extra };
  if (realtime) env.EFFETUNE_AUDIO_ENGINE_NULL = '1';
  const hostIds = () => readdirSync(directory).map(Number);
  // A Windows host releases editor.log a beat after its editor closes, so a read
  // that lands in that window fails with EBUSY. Wait briefly for the release.
  const syncSleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const editorEvents = () => {
    if (!existsSync(editorLog)) return [];
    for (let attempt = 0; ; attempt++) {
      try { return readFileSync(editorLog, 'utf8').trim().split(/\r?\n/); }
      catch (error) {
        if (error?.code !== 'EBUSY' || attempt >= 40) throw error;
        syncSleep(50);
      }
    }
  };
  return withAudioEngine(engine, ['--backend', 'null'],
    session => action(engineSession(session, hostIds, editorEvents)), { env })
    .finally(() => rmSync(root, { recursive: true, force: true }));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitUntilGone(pid) {
  for (let attempt = 0; attempt < 60 && alive(pid); ++attempt) await delay(50);
  assert.equal(alive(pid), false, `VST 3 host ${pid} is still running`);
}

function stateBody(component) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x33565445, 0);
  header.writeUInt32LE(component.length, 4);
  header.writeUInt32LE(0, 8);
  return Buffer.concat([header, component]);
}
const gainState = gain => { const b = Buffer.alloc(4); b.writeFloatLE(gain, 0); return stateBody(b); };
const latencyState = latency => { const b = Buffer.alloc(4); b.writeInt32LE(latency, 0); return stateBody(b); };

function planar(channels, frames, sample) {
  const buffer = Buffer.alloc(channels * frames * 4);
  for (let channel = 0; channel < channels; ++channel)
    for (let frame = 0; frame < frames; ++frame)
      buffer.writeFloatLE(sample(channel, frame), (channel * frames + frame) * 4);
  return buffer;
}

function engineSession(session, hostIds, editorEvents) {
  const states = new Map();
  const fetched = new Map();
  // Every control message, for messages that arrive while blocks render, and attachment sizes.
  const messages = [];
  const sizes = new WeakMap();
  let channels = 0, fed = 0, played = 0;
  let feedSample = () => 0;
  async function next(type, predicate = () => true) {
    for (;;) {
      const frame = await session.readFrame();
      assert.ok(frame, `The audio engine exited before sending ${type}`);
      if (frame.kind !== kinds.control) continue;
      const { message } = frame;
      messages.push(message);
      sizes.set(message, frame.attachment?.byteLength ?? 0);
      if (message.type === 'pluginHostState') states.set(message.id, message);
      if (message.type === 'pluginHostStateBody' && message.requestId) fetched.set(message.requestId, frame.attachment);
      if (message.type === type && predicate(message)) return frame;
    }
  }
  function output({ message, attachment }) {
    const samples = new Float32Array(attachment.buffer.slice(attachment.byteOffset,
      attachment.byteOffset + attachment.byteLength));
    assert.ok(samples.every(Number.isFinite), 'All output must be finite');
    const frames = message.frames;
    return { channel: c => samples.subarray(c * frames, (c + 1) * frames) };
  }
  return {
    session, states, fetched, messages, hostIds, editorEvents, next,
    state: id => states.get(id),
    size: message => sizes.get(message),
    async open(count, periodFrames = 128) {
      channels = count;
      await next('hello');
      await session.send({ type: 'hello', version: protocolVersion });
      await session.send({ type: 'openSession', sampleRate: rate, outputChannels: count, inputChannels: 0, periodFrames });
      await next('sessionState', m => m.state === 'open');
      await session.send({ type: 'pluginHostModules', modules });
    },
    // nodes: [{ id, plugin: 'gain' | 'latency' | 'fault' | <built-in type>, channel, cid, enabled, skip }]
    async configure(nodes) {
      const parts = [];
      let offset = 0;
      const entries = nodes.map(({ id, plugin, channel = 'A', cid = (auRun?.classes ?? classes)[plugin], skip = false }) => {
        if (cid)
          return { id, type, cid, kind: 'fx', layoutHash: 0x56535433, paramsOffset: 0, paramsCount: 0,
            channelCount: getPluginExecutionChannelSelection(channel, channels).requiredChannels, skip };
        const packer = DSP_PARAM_PACKERS.get(plugin);
        const params = packer.pack({});
        parts.push(Buffer.from(params.buffer, params.byteOffset, params.byteLength));
        offset += params.byteLength;
        return { id, type: plugin, layoutHash: packer.hash, paramsOffset: offset - params.byteLength, paramsCount: params.length };
      });
      const descriptor = encodeDspPipelineDescriptor(nodes.map(({ id, channel = 'A', enabled = true }) =>
        ({ instanceId: id, enabled, inputBus: 0, outputBus: 0, channel, sectionGate: true })), channels);
      await session.send({ type: 'configurePipeline', descriptorOffset: offset, descriptorBytes: descriptor.length, plugins: entries },
        Buffer.concat([...parts, Buffer.from(descriptor)]));
      await next('pipelineApplied');
    },
    send: (message, attachment) => session.send(message, attachment),
    // One block; input(channel, frame) gives the samples.
    async render(input = () => 0, frames = 128) {
      await session.send({ type: 'renderNull', frames }, planar(channels, frames, input));
      return output(await next('nullOutput'));
    },
    // One device callback; the input is fed ahead.
    async renderDevice(frames) {
      if (fed - played < 4 * frames) {
        const count = 8 * frames, start = fed;
        await session.write(encodeFrame(kinds.feed, { channelCount: channels, frames: count, generation: 1, sourceFrame: start },
          planar(channels, count, (channel, frame) => feedSample(channel, start + frame))));
        fed += count;
      }
      await session.send({ type: 'renderNullDevice', frames, position: played });
      played += frames;
      return output(await next('nullOutput'));
    },
    feed(sample) { feedSample = sample; },
    async renderUntil(predicate, { render = () => this.render(), limit = 20000 } = {}) {
      for (let block = 0; block < limit; ++block) {
        const result = await render();
        if (predicate(result)) return result;
      }
      assert.fail(`The expected plug-in host state did not arrive: ${JSON.stringify([...states.values()])}`);
    },
    async until(id, states, options) {
      await this.renderUntil(() => states.includes(this.state(id)?.state), options);
      return this.state(id);
    },
    async finish() {
      const result = await session.finish();
      assert.equal(result.code, 0, result.diagnostics);
      for (const pid of hostIds()) await waitUntilGone(pid);
    },
  };
}

const signal = (channel, frame) => Math.fround(Math.sin((frame + 1) * 0.037 * (channel + 1)) * 0.5);
const equalScaled = (actual, reference, scale) => actual.every((value, i) => value === Math.fround(reference[i] * scale));

for (const channels of auRun?.external ? [] : [1, 2, 6, 16]) {
  test(`${auRun ? 'an Audio Unit' : 'a VST 3'} gain effect processes ${channels} channel(s) exactly`, async context => {
    if (!available(context, true)) return;
    await withEngine(async engine => {
      await engine.open(channels);
      await engine.configure([{ id: 1, plugin: 'gain' }]);
      assert.equal((await engine.until(1, ['ready', 'failed', 'channels'])).state, 'ready');
      for (let block = 0; block < 4; ++block) {
        const input = (channel, frame) => signal(channel, block * 128 + frame);
        const result = await engine.render(input);
        for (let channel = 0; channel < channels; ++channel)
          assert.ok(result.channel(channel).every((value, frame) => value === Math.fround(input(channel, frame) * 0.5)),
            `Channel ${channel + 1} of block ${block} differs`);
      }
      await engine.finish();
    });
  });
}

test('a hosted effect that rejects the layout passes the signal through', async context => {
  if (auRun?.external || !available(context, true)) {
    if (auRun?.external) context.skip('Uses the stereo test effect.');
    return;
  }
  await withEngine(async engine => {
    await engine.open(6);
    await engine.configure([{ id: 1, plugin: 'fault' }]);
    assert.equal((await engine.until(1, ['ready', 'failed', 'channels'])).state, 'channels');
    for (let block = 0; block < 4; ++block) {
      const input = (channel, frame) => signal(channel, block * 128 + frame);
      const result = await engine.render(input);
      for (let channel = 0; channel < 6; ++channel)
        assert.ok(result.channel(channel).every((value, frame) => value === input(channel, frame)));
    }
    await engine.finish();
  });
});

if (auRun) {
  test('installed Audio Units process stereo audio', async () => {
    for (const cid of [appleAuClasses.delay, auRun.classes.gain]) {
      await withEngine(async engine => {
        await engine.open(2);
        await engine.configure([{ id: 1, cid }]);
        const ready = await engine.until(1, ['ready', 'failed', 'channels']);
        assert.equal(ready.state, 'ready', JSON.stringify(ready));
        const block = await engine.render(signal);
        if (cid === appleAuClasses.delay || !auRun.external)
          assert.ok(block.channel(0).some((sample, frame) => sample !== signal(0, frame)));
        await engine.finish();
      });
    }
  });

  if (!auRun.external) {
    test('the native engine restarts crashed and unresponsive Audio Unit hosts', async () => {
      await withEngine(async engine => {
        await engine.open(2);
        await engine.configure([{ id: 1, plugin: 'fault' }]);
        await engine.until(1, ['ready']);
        for (const pid of [1, 3]) {
          const [previous] = engine.hostIds().filter(alive);
          engine.states.delete(1);
          await engine.send({ type: 'pluginHostSetParam', id: 1, pid, value: 1, end: false });
          await engine.until(1, ['recovered'], { render: () => engine.render(signal) });
          await waitUntilGone(previous);
        }
        assert.equal(engine.hostIds().length, 3);
        await engine.finish();
      });
    });

    test('an Audio Unit reports latency changes and both finite and infinite tails', async () => {
      await withEngine(async engine => {
        await engine.open(2);
        await engine.configure([{ id: 1, plugin: 'latency' }]);
        const ready = await engine.until(1, ['ready', 'failed', 'channels']);
        assert.equal(ready.state, 'ready', JSON.stringify(ready));
        assert.equal(ready.latency, 64);
        assert.equal(ready.tail, rate / 4);
        await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 0, value: 128 / rate, end: true });
        await engine.renderUntil(() => engine.state(1)?.latency === 128);
        await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 1, value: 1, end: true });
        await engine.renderUntil(() => engine.state(1)?.tail === 0xffffffff);
        await engine.finish();
      });
    });

    test('Audio Unit state can be fetched, restored and reset', async () => {
      await withEngine(async engine => {
        await engine.open(2);
        await engine.configure([{ id: 1, plugin: 'gain' }]);
        await engine.until(1, ['ready']);
        const setGain = value => engine.send({ type: 'pluginHostSetParam', id: 1, pid: 0, value, end: true });
        const waitGain = scale => engine.renderUntil(block =>
          block.channel(0).every((sample, frame) => sample === Math.fround(signal(0, frame) * scale)),
        { render: () => engine.render(signal) });
        await setGain(0.25);
        await waitGain(0.25);
        await engine.send({ type: 'pluginHostFetchState', id: 1, requestId: 1 });
        await engine.renderUntil(() => engine.fetched.has(1), {
          render: async () => { await delay(5); return engine.render(); }, limit: 400,
        });
        const saved = engine.fetched.get(1);
        assert.ok(saved?.byteLength);
        await setGain(0.75);
        await waitGain(0.75);
        await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, saved);
        await waitGain(0.25);
        await engine.send({ type: 'pluginHostReset', id: 1, rev: 2 });
        await waitGain(0.5);
        await engine.finish();
      });
    });
  }
}

// Ruling 27: an OFF node keeps its host loaded and passes the dry signal with no latency, like a
// built-in effect; turning it ON processes again in the same host.
test('an OFF VST 3 effect stays loaded, passes the dry signal and resumes in the same host', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(4);
    const nodes = enabled => [{ id: 1, plugin: 'latency', channel: '34', enabled }, { id: 2, plugin: 'fault', channel: null, enabled }];
    await engine.configure(nodes(false));
    assert.equal((await engine.until(1, ['ready', 'failed', 'channels'])).state, 'ready');
    assert.equal((await engine.until(2, ['ready', 'failed', 'channels'])).state, 'ready');
    await engine.send({ type: 'pluginHostGetParams', id: 2 });
    const params = () => engine.messages.find(m => m.type === 'pluginHostParams' && m.id === 2);
    await engine.renderUntil(params, { limit: 2000 });
    assert.ok(params().params.some(parameter => parameter.name === 'Level'),
      'The OFF effect still exposes its Level parameter');
    await engine.send({ type: 'pluginHostSetState', id: 2, rev: 1 }, gainState(0.25));
    for (let block = 0; block < 8; ++block) {
      const input = (channel, frame) => signal(channel, block * 128 + frame);
      const result = await engine.render(input);
      for (let channel = 0; channel < 4; ++channel)
        assert.ok(result.channel(channel).every((value, frame) => value === input(channel, frame)),
          `Channel ${channel + 1} of block ${block} is not dry`);
    }
    const hosts = engine.hostIds().sort();
    assert.equal(hosts.length, 1, 'The fault host is running');
    await engine.configure(nodes(true));
    // Every channel gets the same signal: 3-4 are delayed by the latency node, and 1-2 are aligned
    // with them and carry the fault plug-in at the gain set while OFF.
    let block = 8;
    const render = () => {
      const start = block++ * 128;
      return engine.render((channel, frame) => signal(0, start + frame));
    };
    await engine.renderUntil(result => result.channel(2).some(value => value !== 0) &&
      [0, 1].every(c => equalScaled(result.channel(c), result.channel(2), 0.25)), { render, limit: 200 });
    assert.deepEqual(engine.hostIds().sort(), hosts, 'Turning ON must not relaunch a host');
    assert.equal(engine.state(1).state, 'ready');
    assert.equal(engine.state(2).state, 'ready');
    await engine.finish();
  });
});

// H-24: the host starts with the width the node's channel selection routes to it, so a
// stereo-only plug-in on the default pair of a 4 ch session never reports 'channels'.
test('a VST 3 effect on the default pair starts with 2 channels in a 4 ch session', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(4);
    await engine.configure([{ id: 1, plugin: 'fault', channel: null }]);
    assert.equal((await engine.until(1, ['ready', 'failed', 'channels'])).state, 'ready');
    await engine.finish();
  });
});

// The plug-in's latency is compensated like a built-in effect's on the other channel.
test('VST 3 latency aligns with a built-in effect on the other channel and follows a latency change', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'latency', channel: 'L' }, { id: 2, plugin: 'VolumePlugin', channel: 'R' }]);
    const impulseAt = async expected => {
      for (let block = 0; block < 32; ++block) await engine.render();
      const blocks = [await engine.render((channel, frame) => frame === 0 ? 1 : 0)];
      for (let block = 0; block < 3; ++block) blocks.push(await engine.render());
      for (let channel = 0; channel < 2; ++channel) {
        const samples = blocks.flatMap(result => Array.from(result.channel(channel)));
        assert.equal(samples.findIndex(value => value !== 0), expected, `Impulse position of channel ${channel + 1}`);
        assert.equal(samples[expected], 1);
      }
    };
    assert.deepEqual((({ state, latency }) => ({ state, latency }))(await engine.until(1, ['ready', 'failed', 'channels'])),
      { state: 'ready', latency: 64 });
    await impulseAt(64);
    await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, latencyState(128));
    await engine.renderUntil(() => engine.state(1).latency === 128);
    assert.equal(engine.state(1).state, 'ready');
    await impulseAt(128);
    await engine.finish();
  });
});

// Channels 3-4 run the gain plug-in at 0.5, then 1-2 the fault plug-in at 0.25, and 5-6 stay
// dry, all from the same feed. Like a built-in effect, a block the fault host answers several
// periods late is waited for rather than replaced by the dry signal (user ruling 2026-11-29).
test('a late VST 3 block is waited for instead of falling back to the dry signal', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    const frames = 1024, period = 1000 * frames / rate;
    await engine.open(6, frames);
    engine.feed((channel, frame) => signal(0, frame));
    await engine.configure([{ id: 2, plugin: 'gain', channel: '34' }, { id: 1, plugin: 'fault', channel: null }]);
    await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, gainState(0.25));
    const render = () => engine.renderDevice(frames);
    const classify = result => {
      const dry = result.channel(4);
      const mode = (first, scale) => {
        const hosted = [first, first + 1].every(c => equalScaled(result.channel(c), dry, scale));
        const fallback = [first, first + 1].every(c => equalScaled(result.channel(c), dry, 1));
        return hosted ? 'hosted' : fallback ? 'fallback' : 'mismatch';
      };
      return { fault: mode(0, 0.25), gain: mode(2, 0.5) };
    };
    await engine.until(1, ['ready'], { render });
    await engine.until(2, ['ready'], { render });
    await engine.renderUntil(result => {
      const blocks = classify(result);
      return blocks.fault === 'hosted' && blocks.gain === 'hosted';
    }, { render, limit: 200 });
    let slowest = 0;
    for (let block = 0; block < 12; ++block) {
      // Queue the delay for process(). An ended edit can flush it on the main thread first.
      if (block === 2) await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 3, value: 3 * period / 1000, end: false });
      await delay(period);
      const started = performance.now();
      const result = classify(await render());
      slowest = Math.max(slowest, performance.now() - started);
      assert.deepEqual(result, { fault: 'hosted', gain: 'hosted' }, `Output of block ${block}`);
    }
    assert.ok(slowest >= 2 * period, 'The delayed block was waited for');
    assert.equal(engine.state(1).state, 'ready');
    await engine.finish();
  });
});

test('a crashed VST 3 host restarts with its state until crashes repeat', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'fault' }]);
    await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, gainState(0.25));
    await engine.until(1, ['ready']);
    let frame = 0;
    const block = async () => {
      const base = frame;
      const input = (channel, offset) => signal(channel, base + offset);
      const result = await engine.render(input);
      frame += 128;
      return [0, 1].map(channel => {
        const samples = result.channel(channel);
        return samples.every((value, i) => value === Math.fround(input(channel, i) * 0.25)) ? 'hosted'
          : samples.every((value, i) => value === input(channel, i)) ? 'dry' : 'other';
      });
    };
    await engine.renderUntil(modes => modes.every(mode => mode === 'hosted'), { render: block, limit: 200 });
    for (let crash = 1; crash <= 3; ++crash) {
      const [pid] = engine.hostIds().filter(alive);
      // Every recovery is reported again.
      engine.states.delete(1);
      await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 1, value: 1, end: true });
      const expected = crash < 3 ? 'recovered' : 'crashed';
      await engine.renderUntil(() => engine.state(1)?.state === expected, { render: block, limit: 2000 });
      await waitUntilGone(pid);
      // After the 20 ms fade the restored host processes at the saved gain again.
      for (let i = 0; i < 10; ++i) await block();
      assert.deepEqual(await block(), crash < 3 ? ['hosted', 'hosted'] : ['dry', 'dry']);
    }
    assert.equal(engine.hostIds().length, 3);
    await engine.finish();
  });
});

// The renderer resets a node whose host is still loading, after a state it never applied.
test('a VST 3 reset made while the host loads reaches the host, which then keeps its edits', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'fault' }]);
    await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, gainState(0.25));
    await engine.send({ type: 'pluginHostReset', id: 1, rev: 2 });
    await engine.until(1, ['ready']);
    await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 8, value: 0.5, end: true });
    const edit = () => engine.messages.find(m => m.type === 'pluginHostStateBody' && m.reason === 'edit');
    await engine.renderUntil(edit, { render: async () => { await delay(5); return engine.render(); }, limit: 400 });
    // The edit's state is taken at the reset's revision, so the renderer keeps it.
    assert.equal(edit().applied, 2);
    assert.ok(engine.size(edit()) > 0);
    const result = await engine.render(signal);
    for (const channel of [0, 1])
      assert.ok(result.channel(channel).every((value, frame) => value === Math.fround(signal(channel, frame) * 0.5)));
    await engine.finish();
  });
});

// Plan 2.9: the fault plug-in rejects a state whose padding does not match. The load fails and
// the renderer's state is kept: no fetch replaces it, and a retry sends it again.
test('a VST 3 state the plug-in rejects fails the load and keeps the saved state', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'fault' }]);
    const gain = Buffer.alloc(4);
    gain.writeFloatLE(0.25, 0);
    await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, stateBody(Buffer.concat([gain, Buffer.from([0])])));
    const failed = await engine.until(1, ['ready', 'failed']);
    assert.deepEqual([failed.state, failed.reason], ['failed', 'state']);
    await engine.send({ type: 'pluginHostFetchState', id: 1, requestId: 1 });
    const result = await engine.render(signal);
    for (const channel of [0, 1])
      assert.ok(result.channel(channel).every((value, frame) => value === signal(channel, frame)));
    for (let block = 0; block < 20; ++block) await engine.render();
    assert.equal(engine.messages.some(m => m.type === 'pluginHostStateBody'), false);
    engine.states.delete(1);
    await engine.send({ type: 'pluginHostRetry', id: 1 });
    const retried = await engine.until(1, ['ready', 'failed']);
    assert.deepEqual([retried.state, retried.reason], ['failed', 'state']);
    await engine.finish();
  });
});

// With EFFETUNE_TEST_FAULT_SETTLE the fault plug-in crashes on a getState within 300 ms of an edit,
// as some Waves plug-ins do; the host waits kEditSettle for the edit reply and a fetch alike.
test('a VST 3 state is taken only once the last edit has settled', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'fault' }]);
    await engine.until(1, ['ready']);
    const start = performance.now();
    await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 8, value: 0.25, end: true });
    await engine.send({ type: 'pluginHostFetchState', id: 1, requestId: 1 });
    const bodies = () => engine.messages.filter(m => m.type === 'pluginHostStateBody');
    const render = async () => { await delay(5); return engine.render(); };
    await engine.renderUntil(() => bodies().length === 2, { render, limit: 400 });
    assert.ok(performance.now() - start >= 300, 'The states must wait for kEditSettle');
    assert.deepEqual(bodies().map(m => m.reason).sort(), ['edit', 'fetch']);
    assert.equal(engine.state(1).state, 'ready');
    assert.equal(engine.hostIds().length, 1);
    await engine.finish();
  }, { env: { EFFETUNE_TEST_FAULT_SETTLE: '1' } });
});

test('a VST 3 layout change waits for the edited state before reloading', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    const node = { id: 1, plugin: 'fault' };
    await engine.configure([node]);
    await engine.until(1, ['ready']);
    await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 8, value: 0.25, end: true });
    await engine.renderUntil(block => block.channel(0).every(sample => sample === 0.125),
      { render: () => engine.render(() => 0.5) });
    // The stereo-only fixture must reject mono normally, even just after its gain changed.
    await engine.configure([{ ...node, channel: 'L' }]);
    const render = async () => { await delay(5); return engine.render(); };
    await engine.until(1, ['channels'], { render, limit: 400 });
    assert.equal(engine.hostIds().length, 1, 'Reconfiguring must not crash the host');

    await engine.configure([node]);
    await engine.until(1, ['ready'], { render, limit: 400 });
    await engine.send({ type: 'pluginHostFetchState', id: 1, requestId: 17 });
    await engine.renderUntil(() => engine.fetched.has(17), { render, limit: 400 });
    assert.equal(engine.fetched.get(17).readFloatLE(12), 0.25);
    await engine.finish();
  }, { env: { EFFETUNE_TEST_FAULT_SETTLE: '1' } });
});

// The fault editor grows itself to 400 x 300 and edits its gain to 0.5 once attached.
test('a VST 3 editor opens, resizes, records its edit and closes', async context => {
  if (!available(context)) return;
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    context.skip('Editors on Linux need an X display, such as xvfb-run.');
    return;
  }
  await withEngine(async engine => {
    // Share a deadline across editor operations so the failure can report the
    // current phase before the audio engine session's command timeout.
    const deadline = performance.now() + 10_000;
    async function waitForEditor(description, received) {
      while (performance.now() < deadline) {
        await engine.render();
        if (received()) return;
        await delay(5);
      }
      const replies = engine.messages.filter(m => m.id === 1 || m.type === 'commandRejected');
      assert.fail(`${description} did not arrive. Editor events: ${JSON.stringify(engine.editorEvents())}. ` +
        `Host replies: ${JSON.stringify(replies)}`);
    }

    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'fault' }]);
    await engine.until(1, ['ready']);
    await engine.send({ type: 'pluginHostGetParams', id: 1 });
    // Host replies are relayed while the engine renders.
    const params = () => engine.messages.find(m => m.type === 'pluginHostParams' && m.id === 1);
    await waitForEditor('VST 3 editor parameters', params);
    assert.equal(params().editor, true);
    await engine.send({ type: 'pluginHostEditor', id: 1, open: true });
    const edit = () => engine.messages.some(m => m.type === 'pluginHostStateBody' && m.id === 1 && m.reason === 'edit');
    // The edit's state follows kEditSettle (300 ms) after the edit.
    await waitForEditor('VST 3 editor state after the edit', edit);
    assert.deepEqual(engine.editorEvents(), ['attached 320 200', 'size 400 300']);
    // The edit reaches the next block: the node now processes at the edited gain.
    const result = await engine.render(signal);
    for (const channel of [0, 1])
      assert.ok(result.channel(channel).every((value, frame) => value === Math.fround(signal(channel, frame) * 0.5)));
    // A second press brings the open editor forward without opening another.
    await engine.send({ type: 'pluginHostEditor', id: 1, open: true });
    await engine.send({ type: 'pluginHostEditor', id: 1, open: false });
    await waitForEditor('VST 3 editor close notification',
      () => engine.messages.some(m => m.type === 'pluginHostEditorClosed' && m.id === 1));
    assert.deepEqual(engine.editorEvents(), ['attached 320 200', 'size 400 300', 'removed']);
    await engine.finish();
  });
});

// Linux hosts load libX11 at run time. A library path whose libX11.so.6 is not a library stands in
// for a system without X11: the host then offers no editor and opens none.
test('a Linux VST 3 host that cannot load X11 offers no editor', async context => {
  if (process.platform !== 'linux') {
    context.skip('Only Linux hosts load X11 at run time.');
    return;
  }
  if (!available(context)) return;
  const libraries = realpathSync(mkdtempSync(join(tmpdir(), 'effetune-no-x11-')));
  writeFileSync(join(libraries, 'libX11.so.6'), '');
  try {
    await withEngine(async engine => {
      await engine.open(2);
      await engine.configure([{ id: 1, plugin: 'fault' }]);
      await engine.until(1, ['ready']);
      await engine.send({ type: 'pluginHostGetParams', id: 1 });
      const params = () => engine.messages.find(m => m.type === 'pluginHostParams' && m.id === 1);
      await engine.renderUntil(params, { limit: 2000 });
      assert.equal(params().editor, false);
      await engine.send({ type: 'pluginHostEditor', id: 1, open: true });
      await engine.renderUntil(() => engine.messages.some(m => m.type === 'pluginHostEditorClosed' && m.id === 1),
        { limit: 2000 });
      assert.deepEqual(engine.editorEvents(), []);
      await engine.finish();
    }, { env: { LD_LIBRARY_PATH: libraries } });
  } finally {
    rmSync(libraries, { recursive: true, force: true });
  }
});

test('a VST 3 load failure reports why the host failed', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    // The gain module does not have this class.
    const absent = 'EFFE7E01000000000000000000000009';
    const modulePath = join(plugins, 'effetune-test-gain.vst3');
    await engine.send({ type: 'pluginHostModules', modules: [{ cid: absent, format: 'vst3', path: modulePath }] });
    await engine.configure([{ id: 1, cid: absent }]);
    const failed = await engine.until(1, ['failed', 'ready']);
    assert.deepEqual([failed.state, failed.reason], ['failed', 'class']);
    assert.deepEqual([failed.cid, failed.modulePath], [absent, modulePath]);
    await engine.finish();
  });
});

test('a VST 3 node starts when a later scan finds its class', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.send({ type: 'pluginHostModules', modules: [] });
    await engine.configure([{ id: 1, plugin: 'gain' }]);
    assert.equal((await engine.until(1, ['failed', 'ready'])).reason, 'missing');
    await engine.send({ type: 'pluginHostModules', modules: [
      { cid: classes.gain, format: 'vst3', path: join(plugins, 'effetune-test-gain.vst3') }
    ] });
    await engine.until(1, ['ready']);
    const rendered = await engine.render(() => 0.5);
    assert.ok(rendered.channel(0).every(sample => sample === 0.25));
    await engine.finish();
  });
});

test('a committed VST 3 removal drops its state while a skipped node keeps it', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    const node = { id: 1, plugin: 'gain' };
    const assertGain = async gain => {
      await engine.until(1, ['ready']);
      const block = await engine.render(() => 0.5);
      assert.ok(block.channel(0).every(sample => sample === 0.5 * gain));
    };
    await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, gainState(0.25));
    await engine.configure([node]);
    await assertGain(0.25);
    await engine.configure([{ ...node, skip: true }]);
    engine.states.delete(1);
    await engine.configure([node]);
    await assertGain(0.25);
    await engine.configure([]);
    engine.states.delete(1);
    await engine.configure([node]);
    await assertGain(0.5);
    await engine.finish();
  });
});

// The fault plug-in sleeps for an hour inside process; an unanswered audio request kills the host
// after 3 s, which the audio thread judges while it waits. The edit has no end, so a block rather
// than the host's main thread applies it. A host whose main thread stops is given 20 s, too long
// for a test.
test('a VST 3 host that stops responding is killed and restarted', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'fault' }]);
    await engine.until(1, ['ready'], { render: () => engine.renderDevice(128) });
    const [pid] = engine.hostIds();
    await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 3, value: 3600, end: false });
    const render = async () => { await delay(100); return engine.renderDevice(128); };
    await engine.renderUntil(() => engine.state(1).state === 'recovered', { render, limit: 200 });
    await waitUntilGone(pid);
    assert.equal(engine.hostIds().length, 2);
    await engine.finish();
  });
});

test('no VST 3 host outlives the engine, even a hung one', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 1, plugin: 'fault' }, { id: 2, plugin: 'fault' }]);
    await engine.until(1, ['ready']);
    await engine.until(2, ['ready']);
    await engine.send({ type: 'pluginHostSetParam', id: 1, pid: 2, value: 1, end: true });
    await engine.render();
    assert.equal(engine.hostIds().length, 2);
    await engine.finish();
  });
});

test('a VST 3 effect processes the real-time null device input', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    const { session } = engine;
    await engine.next('hello');
    await session.send({ type: 'hello', version: protocolVersion });
    await session.send({ type: 'openSession', sampleRate: rate, outputChannels: 2, inputChannels: 2,
      inputDeviceId: 'null-in' });
    await engine.next('sessionState', m => m.state === 'open');
    await session.send({ type: 'pluginHostModules', modules: [{ cid: classes.gain, format: 'vst3', path: join(plugins, 'effetune-test-gain.vst3') }] });
    const descriptor = encodeDspPipelineDescriptor([{ instanceId: 1, enabled: true, inputBus: 0, outputBus: 0, channel: 'A', sectionGate: true }], 2);
    await session.send({ type: 'configurePipeline', descriptorOffset: 0, descriptorBytes: descriptor.length,
      plugins: [{ id: 1, type: 'Vst3Plugin', cid: classes.gain, kind: 'fx', layoutHash: 0x56535433, paramsOffset: 0, paramsCount: 0 }] },
    Buffer.from(descriptor));
    await engine.next('pipelineApplied');
    await session.send({ type: 'setInputMix', enabled: true });
    await session.send({ type: 'startStream' });
    await engine.next('sessionState', m => m.state === 'running');
    if (engine.state(1)?.state !== 'ready') {
      await engine.next('pluginHostState', m => m.id === 1 && m.state === 'ready');
    }
    await session.send({ type: 'testSetInput', level: 0.5 });
    await engine.next('testInputSet', m => m.accepted);
    await delay(300);
    await session.send({ type: 'testReadOutput' });
    await engine.next('testOutput');
    await delay(300);
    await session.send({ type: 'testReadOutput' });
    const { message } = await engine.next('testOutput');
    assert.ok(message.frames > 0);
    assert.ok(Math.abs(message.peak - 0.25) < 1e-3, `Output peak ${message.peak}`);
    await session.send({ type: 'stopStream' });
    await engine.next('sessionState', m => m.state === 'stopped');
    await engine.finish();
  }, { realtime: true });
});

// Network Output and Live Audio see a VST 3 node like a built-in one: its latency is part of the
// compensated pipeline delay and of each tap, the report follows a latency change, and Send and
// Receive add no delay of their own.
test('Network Output and Live Audio include VST 3 latency and follow a latency change', async context => {
  if (!available(context)) return;
  await withEngine(async engine => {
    await engine.open(2);
    await engine.configure([{ id: 2, plugin: 'NetworkSendPlugin' }, { id: 1, plugin: 'latency' },
      { id: 4, plugin: 'gain' }, { id: 3, plugin: 'NetworkReceivePlugin' }]);
    await engine.until(1, ['ready', 'failed', 'channels']);
    assert.equal((await engine.until(4, ['ready', 'failed', 'channels'])).state, 'ready');
    const latest = type => engine.messages.findLast(message => message.type === type);
    const check = async samples => {
      for (let block = 0; block < 32; ++block) await engine.render();
      const latency = latest('dspLatency'), paths = latest('networkPaths');
      assert.deepEqual({ samples: latency.samples, compensated: latency.compensated }, { samples, compensated: true });
      assert.deepEqual(paths.send, { localSamples: samples, networkSamples: 0 });
      assert.equal(paths.receive, null);
      assert.deepEqual([2, 1, 4, 3].map(id => [latency.taps[id].input, latency.taps[id].output]),
        [[samples, samples], [samples, 0], [0, 0], [0, 0]]);
      const blocks = [await engine.render((channel, frame) => frame === 0 ? 1 : 0)];
      for (let block = 0; block < 3; ++block) blocks.push(await engine.render());
      const output = blocks.flatMap(result => Array.from(result.channel(0)));
      assert.equal(output.findIndex(value => value !== 0), samples);
      assert.equal(output[samples], 0.5);
    };
    await check(64);
    await engine.send({ type: 'pluginHostSetState', id: 1, rev: 1 }, latencyState(128));
    await engine.renderUntil(() => engine.state(1).latency === 128);
    await check(128);
    await engine.finish();
  });
});
