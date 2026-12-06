import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import engineProtocol from '../../electron/audio-engine-protocol.cjs';
import { OfflineProcessor } from '../../js/audio/offline-processor.js';
import { instantiateDspBinding } from '../../js/audio/dsp-engine-binding.js';
import { engineMidiTail, prepareOfflineMidiSession } from '../../js/audio/midi-offline.js';
import { parseSmf } from '../../js/midi/smf-parser.js';
import { OfflineEngine, collectEngineJob } from '../../js/native/offline-engine.js';
import { prepareSoundFontBank } from '../../js/sf2/asset.js';
import { openSf2Source } from '../../js/sf2/source.js';
import { sfzSampleCacheFootprint } from '../../js/sfz/asset.js';
import { samplePlayerPreparationData } from '../../js/sfz/effect-cost.js';
import { renderThroughPipeline } from '../../features/measurement/measurement-controller/pipeline-render.js';
import { builtExecutableDirectory, executableNames, protocolVersion, requireExecutableEnv } from '../../tools/audio-engine-session.mjs';
import { createChordSmf, createMultisampleSf2 } from '../helpers/sf2-fixture.mjs';
import { createSampleWorkerPool } from '../helpers/sf2-runtime-fixture.mjs';
import { auRun, findBuiltFixture } from '../helpers/native-plugin-fixtures.mjs';

const { kinds, encodeFrame, frameReader } = engineProtocol;
const rate = 48000;
const classes = {
  gain: 'EFFE7E01000000000000000000000001',
  latency: 'EFFE7E02000000000000000000000001',
  fault: 'EFFE7E04000000000000000000000001',
};
const executable = join(builtExecutableDirectory(), executableNames(process.platform, process.arch).baseline);

// The test plug-ins are built with the C++ tests of any configuration.
const vst3Fixture = findBuiltFixture('vst3-test-plugins/effetune-test-fault.vst3');
const plugins = vst3Fixture && join(vst3Fixture, '..');

function available(context, shared = false) {
  if (auRun && !shared) { context.skip('Uses VST 3 fixture state or failure parameters.'); return false; }
  if (existsSync(executable) && (auRun || plugins)) return true;
  assert.notEqual(process.env[requireExecutableEnv], '1', 'Build the native audio engine and its tests first');
  context.skip('Build the native audio engine and its tests first.');
  return false;
}

function stateBody(component) {
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x33565445, 0);
  header.writeUInt32LE(component.length, 4);
  return new Uint8Array(Buffer.concat([header, component]));
}
const gainState = gain => { const b = Buffer.alloc(4); b.writeFloatLE(gain, 0); return stateBody(b); };
const latencyState = latency => { const b = Buffer.alloc(4); b.writeInt32LE(latency, 0); return stateBody(b); };

class FakePort extends EventTarget {
  constructor(post = () => {}) {
    super();
    this.post = post;
    this.closed = false;
  }
  start() {}
  close() { this.closed = true; }
  // A closed MessagePort drops messages in both directions.
  postMessage(message) { if (!this.closed) this.post(message); }
  deliver(data) { if (!this.closed) this.dispatchEvent(Object.assign(new Event('message'), { data })); }
}

// The renderer side of the main process's offline engines (electron/plugin-host-ipc.cjs and
// audio-engine-host.cjs): offlineStart spawns `--backend null` in kOffline and posts the ports.
function offlineWindow(env = {}) {
  const target = new EventTarget();
  const engines = new Map();
  const sent = new Map();
  async function stop(slot) {
    const running = engines.get(slot);
    if (!running) return { ok: true };
    engines.delete(slot);
    running.port.deliver({ type: 'engineFailure', reason: 'stopped' });
    running.child.stdin.end();
    const result = await running.closed;
    assert.equal(result.code, 0, running.diagnostics());
    return { ok: true };
  }
  async function start(slot) {
    await stop(slot);
    const child = spawn(executable, ['--backend', 'null'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, EFFETUNE_AUDIO_ENGINE_OFFLINE: '1', ...env } });
    let diagnostics = '';
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-8192); });
    const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    const read = frameReader(child.stdout);
    assert.equal((await read())?.message.type, 'hello');
    const write = (message, attachment) => child.stdin.write(encodeFrame(kinds.control, message, attachment));
    write({ type: 'hello', version: protocolVersion });
    const modules = auRun ? Object.values(auRun.classes).map(cid => ({ cid, format: 'au' }))
      : Object.entries(classes).map(([name, cid]) => ({ cid, format: 'vst3', path: join(plugins, `effetune-test-${name}.vst3`) }));
    write({ type: 'pluginHostModules', modules });
    const port = new FakePort(({ attachment, ...message }) => {
      sent.set(message.type, (sent.get(message.type) ?? 0) + 1);
      write(message, attachment && new Uint8Array(attachment));
    });
    const running = { child, port, closed, diagnostics: () => diagnostics };
    engines.set(slot, running);
    void (async () => {
      try {
        for (let frame = await read(); frame; frame = await read()) {
          if (frame.kind !== kinds.control) continue;
          const { message, attachment } = frame;
          if (attachment.length) message.attachment = attachment.buffer.slice(attachment.byteOffset,
            attachment.byteOffset + attachment.byteLength);
          port.deliver(message);
        }
      } catch { /* The engine stopped mid-frame. */ }
      if (engines.get(slot) === running) port.deliver({ type: 'engineFailure', reason: 'stopped' });
    })();
    queueMicrotask(() => target.dispatchEvent(Object.assign(new Event('message'), { source: target,
      data: { type: 'effetune-plugin-host-offline-ports', slot }, ports: [port, new FakePort(), new FakePort()] })));
    return { ok: true };
  }
  target.electronAPI = { pluginHostV1: { offlineStart: start, offlineStop: stop } };
  target.sent = type => sent.get(type) ?? 0;
  target.dispose = async () => { for (const slot of [...engines.keys()]) await stop(slot); };
  return target;
}

// The renderer's VST 3 plug-in class, with stored state bodies.
class TestHostedPlugin {
  static hostUnavailableReason() { return null; }
  static async refreshStateBodies() {}
  constructor(id, cid, state) {
    Object.assign(this, { id, cid, state, enabled: true, name: auRun ? 'Audio Unit' : 'VST 3' });
  }
  getStateBytes() { return this.state; }
  data() { return { id: this.id, type: this.constructor.name, enabled: true, parameters: { cid: this.cid, kd: 'fx' } }; }
}

class Vst3Plugin extends TestHostedPlugin {}
class AuPlugin extends TestHostedPlugin {}
const FixturePlugin = auRun ? AuPlugin : Vst3Plugin;

async function withWindow(env, action) {
  const target = offlineWindow(env);
  target.HostedPlugin = TestHostedPlugin;
  const previous = globalThis.window;
  globalThis.window = target;
  try {
    return await action(target);
  } finally {
    await target.dispose();
    globalThis.window = previous;
  }
}

const format = { sampleRate: rate, channelCount: 2 };
const signal = (channel, frame) => Math.fround(Math.sin((frame + 1) * 0.037 * (channel + 1)) * 0.5);
const input = frames => [0, 1].map(channel => Float32Array.from({ length: frames }, (_, frame) => signal(channel, frame)));
const job = nodes => ({ plugins: nodes.map(plugin => plugin.data()), masterBypass: false, assets: [],
  pluginHostStates: nodes.filter(plugin => plugin.getStateBytes())
    .map(plugin => ({ id: plugin.id, hash: String(plugin.id), payload: plugin.getStateBytes() })) });

if (auRun) {
  test('pipeline measurement processes an Audio Unit in the offline engine', { timeout: 60000 }, async context => {
    if (!available(context, true)) return;
    await withWindow({}, async () => {
      const source = input(5000);
      const snapshot = { engine: true, ...format, ...job([new FixturePlugin(1, auRun.classes.gain)]) };
      const output = await renderThroughPipeline(snapshot, source);
      for (const [channel, samples] of output.entries()) {
        assert.ok(samples.every(Number.isFinite), `Channel ${channel + 1} contains non-finite samples`);
        if (!auRun.external)
          assert.ok(samples.every((value, i) => value === Math.fround(source[channel][i] * 0.5)));
      }
    });
  });

  if (!auRun.external) {
    test('an Audio Unit render failure terminates offline processing', { timeout: 60000 }, async context => {
      if (!available(context, true)) return;
      await withWindow({ EFFETUNE_TEST_FAULT_PROCESS: '1' }, async () => {
        const engine = await OfflineEngine.open('file', format);
        const rendered = engine.run(async () => {
          await engine.configure(job([new FixturePlugin(1, auRun.classes.fault)]));
          return engine.render(new Float32Array(4096 * 2).fill(0.5), 4096);
        });
        await assert.rejects(rendered, { code: 'plugin-host-failed' });
        assert.equal(engine.closed, true);
      });
    });
  }
}

test('the offline engine renders VST 3 effects aligned with their reported latency', { timeout: 60000 }, async context => {
  if (!available(context)) return;
  await withWindow({}, async () => {
    const engine = await OfflineEngine.open('analysis', format);
    const nodes = [new FixturePlugin(1, classes.gain, gainState(0.25)), new FixturePlugin(2, classes.latency, latencyState(100))];
    assert.equal(await engine.configure(job(nodes)), false);
    await engine.reset();
    assert.equal(await engine.latency(), 100);
    assert.equal(engine.tail(1), 0);
    const source = input(10000);
    const output = await engine.renderAligned(source);
    for (const [channel, samples] of output.entries())
      assert.ok(samples.every((value, i) => value === Math.fround(source[channel][i] * 0.25)), `Channel ${channel + 1} differs`);
    const cancel = new AbortController();
    cancel.abort();
    await assert.rejects(engine.run(() => engine.renderAligned(source, cancel.signal)), { name: 'AbortError' });
    assert.equal(engine.closed, false);
    engine.close();
  });
});

test('a VST 3 plug-in that fails ends the offline job without a result (H-23)', { timeout: 60000 }, async context => {
  if (!available(context)) return;
  const fault = () => [new FixturePlugin(1, classes.fault, gainState(1))];
  await withWindow({ EFFETUNE_TEST_FAULT_LOAD: 'crash' }, async () => {
    const engine = await OfflineEngine.open('file', format);
    await assert.rejects(engine.run(() => engine.configure(job(fault()))), { code: 'plugin-host-failed' });
    assert.equal(engine.closed, true);
  });
  await withWindow({}, async () => {
    const engine = await OfflineEngine.open('file', format);
    const rendered = engine.run(async () => {
      await engine.configure(job(fault()));
      const block = new Float32Array(4096 * 2);
      await engine.render(block, 4096);
      engine.client.send({ type: 'pluginHostSetParam', id: 1, pid: 1, value: 1, end: true });
      for (let attempt = 0; attempt < 1000; ++attempt) await engine.render(block, 4096);
    });
    await assert.rejects(rendered, { code: 'plugin-host-failed' });
    assert.equal(engine.closed, true);
  });
});

test('an error returned by a VST 3 processor rejects that offline block', { timeout: 60000 }, async context => {
  if (!available(context)) return;
  await withWindow({ EFFETUNE_TEST_FAULT_PROCESS: '1' }, async () => {
    const engine = await OfflineEngine.open('file', format);
    const rendered = engine.run(async () => {
      await engine.configure(job([new FixturePlugin(1, classes.fault, gainState(1))]));
      const block = new Float32Array(4096 * 2);
      block.fill(0.5);
      return engine.render(block, 4096);
    });
    await assert.rejects(rendered, { code: 'plugin-host-failed' });
    assert.equal(engine.closed, true);
  });
});

test('measurement renders through the resident analysis engine and stops when cancelled', { timeout: 60000 }, async context => {
  if (!available(context)) return;
  await withWindow({}, async target => {
    const snapshot = { engine: true, ...format, ...job([new FixturePlugin(1, classes.gain, gainState(0.5))]) };
    const source = input(4096 * 200);
    const cancel = new AbortController();
    const rendering = renderThroughPipeline(snapshot, source, { signal: cancel.signal });
    while (target.sent('renderNull') < 4) await new Promise(resolve => setTimeout(resolve, 1));
    cancel.abort();
    await assert.rejects(rendering, { name: 'AbortError' });
    const cancelled = target.sent('renderNull');
    const short = input(5000);
    const output = await renderThroughPipeline(snapshot, short);
    assert.ok(target.sent('renderNull') - cancelled < 10, 'The cancelled render must stop at its next block');
    for (const [channel, samples] of output.entries())
      assert.ok(samples.every((value, i) => value === Math.fround(short[channel][i] * 0.5)), `Channel ${channel + 1} differs`);
  });
});

test('file processing renders a streamed SoundFont through a VST 3 effect in the offline engine', { timeout: 120000 }, async context => {
  if (!available(context)) return;
  const keys = Array.from({ length: 12 }, (_, i) => 48 + i);
  const bytes = createMultisampleSf2(keys, 98304);
  const source = await openSf2Source({ size: bytes.length, revision: 'chords', readRange: async (offset, length) =>
    new Uint8Array(bytes.subarray(offset, offset + length)) });
  const song = parseSmf(createChordSmf(keys));
  const workers = createSampleWorkerPool();
  try {
    const binding = await instantiateDspBinding(readFileSync(new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url)));
    const estimate = (payload, preparation, formatTag) => {
      const { control, payloadBytes } = samplePlayerPreparationData(payload);
      return binding.estimateSfzEffectPreparation(control, preparation, formatTag, payloadBytes);
    };
    const preparationContext = { sampleRate: rate, processingChannels: 2, maxFrames: 128, minimumPhysicalBpm: 0, playerKind: 1 };
    const { descriptor } = await prepareSoundFontBank({ id: 'a'.repeat(24), source, maxBytes: 32 * 1024 * 1024,
      preparationContext, estimateEffectBytes: estimate }, { workerFactory: workers.workerFactory, persistentCache: null });
    const budget = descriptor.nativeNonCacheBytes + descriptor.payload.byteLength + sfzSampleCacheFootprint(keys.length, 64, 1);
    const limited = await descriptor.materializeForContext(preparationContext, budget, estimate);
    assert.equal(limited.sampleCacheSlots, 64);
    assert.equal(typeof limited.sampleProviderFactory, 'function');

    const render = asset => withWindow({}, async () => {
      class SoundFontPlayerPlugin {
        constructor() { Object.assign(this, { id: 7, enabled: true, name: 'SoundFont Player', sf: 'chords.sf2' }); }
        getWasmAssets() { return new Map([[0, asset]]); }
        getParameters() { return { mco: 0 }; }
      }
      const pipeline = [new SoundFontPlayerPlugin(), new FixturePlugin(8, classes.gain, gainState(0.25))];
      const audioManager = {
        waitForEffectiveActiveWasmAssets: async plugin => ({ ready: true, assets: plugin.getWasmAssets() }),
        _buildBlindPluginData: () => [{ id: 7, type: 'SoundFontPlayerPlugin', enabled: true,
          parameters: { pl: 64, pm: -1, sf: 'chords.sf2' } }, pipeline[1].data()],
      };
      const engineJob = await collectEngineJob(pipeline, pipeline, audioManager);
      assert.equal(typeof engineJob.assets[0].sampleProviderFactory, 'function');
      const processor = {
        isCancelled: false,
        getSectionAwareActivePlugins: plugins => plugins.filter(plugin => plugin.enabled),
        ensureOfflineInstrument: OfflineProcessor.prototype.ensureOfflineInstrument,
        contextManager: { audioContext: { createBuffer: (channels, length, sampleRate) => {
          const data = Array.from({ length: channels }, () => new Float32Array(length));
          return { numberOfChannels: channels, length, sampleRate, getChannelData: channel => data[channel] };
        } } },
        encodeOutput: async buffer => ({ buffer }),
      };
      return OfflineProcessor.prototype.processWithEngine.call(processor, engineJob, { midiTimeline: song,
        audioBuffer: { numberOfChannels: 2, length: Math.ceil(song.duration * rate), sampleRate: rate },
        pipeline, outputChannelCount: 2, outputSettings: null });
    });
    const streamed = await render(limited);
    const reference = await render(descriptor);
    assert.equal(streamed.pluginHostSkipped, false);
    assert.equal(streamed.tailLimitReached, reference.tailLimitReached);
    assert.ok(streamed.buffer.length > song.duration * rate);
    assert.equal(streamed.buffer.length, reference.buffer.length);
    for (let channel = 0; channel < 2; ++channel) {
      const actual = streamed.buffer.getChannelData(channel), expected = reference.buffer.getChannelData(channel);
      assert.ok(actual.subarray(0, rate * 1.5).every(value => value === 0), 'The authored rest must stay silent');
      assert.ok(actual.subarray(rate * 1.5, rate * song.duration).some(value => value !== 0), 'The chords must sound');
      assert.ok(actual.every((value, i) => value === expected[i]), `Channel ${channel + 1} differs from the resident bank`);
    }
    // The engine path takes a SoundFont's tail by the WebAssembly path's rule (ruling 20).
    class SoundFontPlayerPlugin {
      constructor(asset) { Object.assign(this, { id: 7, enabled: true, asset }); }
      getWasmAssets() { return new Map([[0, this.asset]]); }
      getParameters() { return { mco: 0 }; }
    }
    for (const asset of [limited, descriptor]) {
      const plugin = new SoundFontPlayerPlugin(asset);
      const entry = { typeName: 'SoundFontPlayerPlugin', instanceId: 1, offlineAssetsReady: true,
        offlineState: { assets: plugin.getWasmAssets(), parameters: plugin.getParameters() } };
      const wasm = prepareOfflineMidiSession({ binding: { instanceLatency: () => 0 }, entries: new Map([[plugin, entry]]) },
        song, [plugin], rate);
      assert.deepEqual(engineMidiTail(song, [plugin], null, 0, rate),
        { tailLimitReached: wasm.tailLimitReached, tailSeconds: wasm.tailSeconds });
    }
  } finally {
    await workers.close();
  }
});
