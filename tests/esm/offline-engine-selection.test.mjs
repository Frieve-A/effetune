import assert from 'node:assert/strict';
import test from 'node:test';
import { OfflineProcessor } from '../../js/audio/offline-processor.js';
import { collectEngineJob, ENGINE_BLOCK_FRAMES, OfflineEngine, predictPluginHostSkipped, relayEngine, selectOfflineEngine }
  from '../../js/native/offline-engine.js';
import { pipelineRenderFailureKey, renderThroughPipeline } from '../../features/measurement/measurement-controller/pipeline-render.js';

class Vst3Plugin {
  static unavailable = null;
  static hostUnavailableReason() { return Vst3Plugin.unavailable; }
  constructor({ enabled = true, reason = null } = {}) {
    Object.assign(this, { enabled, reason });
  }
  staticUnavailableReason() { return this.reason; }
}

class SoundFontPlayerPlugin {
  constructor() { Object.assign(this, { id: 2, enabled: true, name: 'SoundFont Player' }); }
  getWasmAssets() { return new Map([[0, {}]]); }
}

function offlineTarget(handleCommand) {
  const target = new EventTarget();
  const starts = [];
  const stops = [];
  const ports = Array.from({ length: 3 }, () => Object.assign(new EventTarget(), {
    closed: false,
    start() {},
    close() { this.closed = true; }
  }));
  const deliver = data => ports[0].dispatchEvent(new MessageEvent('message', { data }));
  ports[0].postMessage = message => handleCommand(message, deliver);
  target.electronAPI = { pluginHostV1: {
    async offlineStart(slot) {
      starts.push(slot);
      target.dispatchEvent(Object.assign(new Event('message'), {
        source: target, data: { type: 'effetune-plugin-host-offline-ports', slot }, ports
      }));
      return { ok: true };
    },
    async offlineStop(slot) { stops.push(slot); }
  } };
  return { target, starts, stops, ports };
}

test('an offline session flushes stereo latency past the last input block and closes after a file job',
  { timeout: 2000 }, async t => {
    const format = { sampleRate: 48000, channelCount: 2 };
    const latency = 2;
    const previous = [new Float32Array(latency), new Float32Array(latency)];
    const input = previous.map((_, channel) => Float32Array.from({ length: ENGINE_BLOCK_FRAMES - 1 },
      (_, frame) => Math.fround((channel ? -1 : 1) * (frame + 1) / ENGINE_BLOCK_FRAMES)));
    let blocks = 0;
    const { target, starts, stops, ports } = offlineTarget((message, deliver) => {
      if (message.type === 'openSession') {
        assert.deepEqual(message, { type: 'openSession', sampleRate: 48000, outputChannels: 2,
          inputChannels: 0, periodFrames: ENGINE_BLOCK_FRAMES });
        deliver({ type: 'sessionState', state: 'open' });
      } else if (message.type === 'resetProcessingState') {
        deliver({ type: 'processingStateReset', requestId: message.requestId + 1, ok: false });
        deliver({ type: 'processingStateReset', requestId: message.requestId, ok: true });
      } else if (message.type === 'requestDspLatency') {
        deliver({ type: 'dspLatencyResponse', requestId: message.requestId + 1, samples: 0 });
        deliver({ type: 'dspLatencyResponse', requestId: message.requestId, samples: latency });
      } else if (message.type === 'renderNull') {
        assert.equal(message.frames, ENGINE_BLOCK_FRAMES);
        const planar = new Float32Array(message.attachment);
        const rendered = new Float32Array(planar.length);
        for (const [channel, delay] of previous.entries()) {
          const offset = channel * ENGINE_BLOCK_FRAMES;
          const samples = planar.subarray(offset, offset + ENGINE_BLOCK_FRAMES);
          if (blocks === 0) assert.equal(samples.at(-1), 0);
          else assert.ok(samples.every(sample => sample === 0));
          rendered.set(delay, offset);
          rendered.set(samples.subarray(0, -latency), offset + latency);
          delay.set(samples.subarray(-latency));
        }
        blocks++;
        deliver({ type: 'nullOutput', frames: message.frames, attachment: rendered.buffer });
      } else {
        assert.fail(`Unexpected command ${message.type}`);
      }
    });
    const engine = await OfflineEngine.open('file', format, target);
    t.after(() => engine.close());
    assert.deepEqual(starts, ['file']);
    assert.deepEqual(ports.map(port => port.closed), [false, true, true]);
    assert.equal(engine.matches(format), true);
    assert.equal(engine.matches({ ...format, channelCount: 1 }), false);
    const output = await engine.run(async session => {
      await session.reset();
      return session.renderAligned(input);
    }, { resident: false });
    assert.equal(blocks, 2);
    assert.deepEqual(output, input);
    await engine.queue;
    assert.equal(engine.matches(format), false);
    assert.equal(ports[0].closed, true);
    assert.deepEqual(stops, ['file']);
  });

test('a native offline session rejected by the engine closes every port and stops the requested slot',
  { timeout: 2000 }, async () => {
    const { target, ports, stops } = offlineTarget((message, deliver) => {
      assert.equal(message.type, 'openSession');
      deliver({ type: 'sessionState', state: 'failed', reason: 'unsupported format' });
    });
    await assert.rejects(OfflineEngine.open('analysis', { sampleRate: 48000, channelCount: 2 }, target),
      { code: 'plugin-host-failed', cause: new Error('Offline session failed: unsupported format') });
    assert.ok(ports.every(port => port.closed));
    assert.deepEqual(stops, ['analysis']);
  });

test('losing the native offline engine rejects both the active render and the queued job',
  { timeout: 2000 }, async t => {
    t.mock.method(console, 'warn', () => {});
    const { target, ports, stops } = offlineTarget((message, deliver) => {
      if (message.type === 'openSession') deliver({ type: 'sessionState', state: 'open' });
      else {
        assert.equal(message.type, 'renderNull');
        deliver({ type: 'engineFailure', reason: 'stopped' });
      }
    });
    const engine = await OfflineEngine.open('analysis', { sampleRate: 48000, channelCount: 2 }, target);
    t.after(() => engine.close());
    const active = engine.run(session => session.render(Float32Array.of(0, 0), 1));
    const queued = engine.run(() => assert.fail('A queued job ran after the engine stopped'));
    await Promise.all([active, queued].map(result => assert.rejects(result, { code: 'plugin-host-failed' })));
    await engine.queue;
    assert.deepEqual(stops, ['analysis']);
    assert.equal(ports[0].closed, true);
  });

test('an offline streamed score waits for sample pages and preparation before starting',
  { timeout: 2000 }, async t => {
    const commands = [];
    let pendingScore = false;
    const { target, ports } = offlineTarget((message, deliver) => {
      commands.push(message.type);
      if (message.type === 'openSession') deliver({ type: 'sessionState', state: 'open' });
      else if (message.type === 'configurePipeline') deliver({ type: 'pipelineApplied', revision: message.revision });
      else if (message.type === 'setPluginAsset') {
        deliver({ type: 'sfzStreamReady', pluginId: 2, generation: 3 });
        deliver({ type: 'sfzStreamStop', pluginId: 2, generation: 2 });
      } else if (message.type === 'sfzPollPages') {
        deliver({ type: 'sfzStreamRequests', requestId: message.requestId,
          ok: true, requests: commands.includes('sfzPublishPage') ? [] : [{ pageIndex: 4 }] });
      } else if (message.type === 'sfzPublishPage') {
        assert.equal(message.page.pageIndex, 4);
        assert.deepEqual(new Float32Array(message.attachment), Float32Array.of(0.25));
        deliver({ type: 'sfzStreamPagesPublished', requestId: message.requestId, ok: true });
      } else if (message.type === 'renderNull') {
        deliver({ type: 'assetState', pluginId: 2, slot: 0, state: 3 });
        if (pendingScore) deliver({ type: 'midiPrepared', generation: 1 });
        deliver({ type: 'nullOutput', frames: message.frames, attachment: message.attachment });
      } else if (message.type === 'midiTransport') {
        assert.equal(message.preparing, true);
        assert.equal(message.timeline.eventsCount, 1);
        deliver({ type: 'midiPrepared', generation: 2 });
        pendingScore = true;
      } else if (message.type === 'midiStart') {
        assert.equal(message.generation, 1);
      } else assert.fail(`Unexpected command ${message.type}`);
    });
    const engine = await OfflineEngine.open('file', { sampleRate: 48000, channelCount: 1 }, target);
    t.after(() => engine.close());
    let closed = 0;
    const sampleProviderFactory = ({ publish, onProvider }) => {
      const provider = {
        async requestPages(requests) {
          for (const request of requests) assert.equal(await publish({ ...request, pcm: Float32Array.of(0.25) }), true);
        },
        close() { closed++; }
      };
      onProvider(provider);
      return provider;
    };
    const deliver = data => ports[0].dispatchEvent(new MessageEvent('message', { data }));
    assert.equal(await engine.configure({ plugins: [{ id: 2, type: 'SoundFontPlayerPlugin', enabled: true }],
      assets: [{ pluginId: 2, slot: 0, payload: new ArrayBuffer(8), sampleProviderFactory }] }), false);
    assert.deepEqual(commands, ['openSession', 'configurePipeline', 'setPluginAsset',
      'sfzPollPages', 'sfzPublishPage', 'sfzPollPages', 'renderNull']);
    await engine.midi({ duration: 1, events: [{ seconds: 0, status: 0x90, data1: 60, data2: 100 }] });
    assert.deepEqual(commands.slice(-4), ['midiTransport', 'sfzPollPages', 'renderNull', 'midiStart']);
    assert.equal(closed, 0);
    deliver({ type: 'sfzStreamStop', pluginId: 2, generation: 3 });
    assert.equal(closed, 1);
  });

test('reconfiguring a retained offline IR node waits for a removed impulse to clear', async t => {
  let state = 3;
  const commands = [];
  const { target } = offlineTarget((message, deliver) => {
    commands.push(message.type);
    if (message.type === 'openSession') deliver({ type: 'sessionState', state: 'open' });
    else if (message.type === 'configurePipeline') deliver({ type: 'pipelineApplied', revision: message.revision });
    else if (message.type === 'setPluginAsset') state = 3;
    else if (message.type === 'clearPluginAsset') state = 0;
    else if (message.type === 'renderNull') {
      deliver({ type: 'assetState', pluginId: 2, slot: 0, state });
      deliver({ type: 'nullOutput', frames: message.frames, attachment: message.attachment });
    } else assert.fail(`Unexpected command ${message.type}`);
  });
  const engine = await OfflineEngine.open('analysis', { sampleRate: 48000, channelCount: 2 }, target);
  t.after(() => engine.close());
  const plugins = [{ id: 2, type: 'IRReverbPlugin', enabled: true }];
  const assets = [{ pluginId: 2, slot: 0, payload: new ArrayBuffer(8) }];
  await engine.configure({ plugins, assets });
  commands.length = 0;
  await engine.configure({ plugins, assets: [] });
  assert.deepEqual(commands, ['configurePipeline', 'clearPluginAsset', 'renderNull']);
  commands.length = 0;
  await engine.configure({ plugins, assets });
  assert.deepEqual(commands, ['configurePipeline', 'setPluginAsset', 'renderNull']);
});

test('the offline worker receives its own latency reply and a failed result if a VST changes latency',
  { timeout: 2000 }, async t => {
    t.mock.method(console, 'warn', () => {});
    const { target, ports, stops } = offlineTarget((message, deliver) => {
      if (message.type === 'openSession') deliver({ type: 'sessionState', state: 'open' });
      else if (message.type === 'requestDspLatency') {
        deliver({ type: 'dspLatencyResponse', requestId: message.requestId, samples: 2 });
      } else if (message.type === 'renderNull') {
        deliver({ type: 'pluginHostState', id: 1, state: 'ready', latency: 4 });
        deliver({ type: 'nullOutput', frames: message.frames, attachment: message.attachment });
      } else assert.fail(`Unexpected command ${message.type}`);
    });
    const engine = await OfflineEngine.open('file', { sampleRate: 48000, channelCount: 1 }, target);
    t.after(() => engine.close());
    engine.configured = new Set([1]);
    engine.watching = true;
    engine.watchedLatency.set(1, 2);
    const messages = [];
    const worker = { postMessage: reply => messages.push(reply), close() { this.closed = true; } };
    const disconnect = relayEngine(engine, worker);
    await worker.onmessage({ data: { id: 11, type: 'latency' } });
    await worker.onmessage({ data: { id: 12, type: 'render', frames: 1, attachment: new Float32Array(1).buffer } });
    assert.deepEqual(messages, [{ id: 11, samples: 2 }, { id: 12, type: 'failed' }]);
    assert.equal(ports[0].closed, true);
    assert.deepEqual(stops, ['file']);
    disconnect();
    assert.equal(worker.onmessage, null);
    assert.equal(worker.closed, true);
  });

test('the offline engine runs only enabled VST 3 nodes the native host can load', () => {
  const sampler = new SoundFontPlayerPlugin();
  assert.equal(selectOfflineEngine([new Vst3Plugin()], undefined), false);
  assert.equal(selectOfflineEngine([sampler], Vst3Plugin), false);
  assert.equal(selectOfflineEngine([new Vst3Plugin({ enabled: false })], Vst3Plugin), false);
  assert.equal(selectOfflineEngine([new Vst3Plugin({ reason: 'missing' })], Vst3Plugin), false);
  // Ruling 19: a pipeline with a streamed sampler stays in the offline engine.
  assert.equal(selectOfflineEngine([sampler, new Vst3Plugin()], Vst3Plugin), true);
  Vst3Plugin.unavailable = 'driver';
  try {
    assert.equal(selectOfflineEngine([new Vst3Plugin()], Vst3Plugin), false);
  } finally {
    Vst3Plugin.unavailable = null;
  }
});

test('the native driver reports skipped VST 3 nodes whichever path runs the job', () => {
  // Only unusable nodes: the job runs without the offline engine and still passes them through.
  assert.equal(predictPluginHostSkipped([new Vst3Plugin({ reason: 'missing' })], Vst3Plugin), true);
  assert.equal(predictPluginHostSkipped([new Vst3Plugin(), new Vst3Plugin({ reason: 'loadFailed' })], Vst3Plugin), true);
  assert.equal(predictPluginHostSkipped([new Vst3Plugin()], Vst3Plugin), false);
  assert.equal(predictPluginHostSkipped([new Vst3Plugin({ enabled: false, reason: 'missing' })], Vst3Plugin), false);
  // The Standard driver has its own notice (plan 1.3).
  Vst3Plugin.unavailable = 'standard';
  try {
    assert.equal(predictPluginHostSkipped([new Vst3Plugin({ reason: 'standard' })], Vst3Plugin), false);
  } finally {
    Vst3Plugin.unavailable = null;
  }
});

test('an offline job only starts and watches VST 3 nodes enabled in the pipeline', async () => {
  const sent = [];
  const client = {
    port: new EventTarget(),
    lifetime: new AbortController(),
    send: message => sent.push(message),
    close() {},
    async request(message) {
      sent.push(message);
      if (message.type === 'configurePipeline') {
        assert.deepEqual(message.plugins.map(({ id, skip }) => [id, skip]),
          [[1, false], [2, true], [4, true], [6, false]]);
        engine.receive({ type: 'pluginHostState', id: 1, state: 'ready', latency: 0 });
        engine.receive({ type: 'pluginHostState', id: 6, state: 'ready', latency: 0 });
        // Ignore late reports from hosts that belonged to the previous job.
        engine.receive({ type: 'pluginHostState', id: 2, state: 'crashed' });
        engine.receive({ type: 'pluginHostState', id: 4, state: 'failed' });
        return { revision: message.revision };
      }
      if (message.type === 'pluginHostFetchState') return { id: message.id, requestId: message.requestId };
      if (message.type === 'requestDspLatency') return { samples: 0 };
      if (message.type === 'renderNull') return { attachment: message.attachment };
      assert.fail(`Unexpected request ${message.type}`);
    }
  };
  const engine = new OfflineEngine('analysis', { sampleRate: 48000, channelCount: 2 }, client, { offlineStop() {} });
  const effect = (id, enabled = true) => ({ id, type: 'Vst3Plugin', enabled });
  const section = (id, enabled) => ({ id, type: 'SectionPlugin', enabled });
  const plugins = [effect(1), effect(2, false), section(3, false), effect(4), section(5, true), effect(6)];
  const pluginHostStates = [1, 2, 4, 6].map(id => ({ id, hash: String(id), payload: Uint8Array.of(id) }));
  assert.equal(await engine.configure({ plugins, pluginHostStates }), false, 'intentional bypass is not reported as a skip');
  assert.deepEqual(sent.filter(message => message.type === 'pluginHostSetState').map(message => message.id), [1, 6]);
  assert.deepEqual(sent.filter(message => message.type === 'pluginHostFetchState').map(message => message.id), [1, 6]);
  assert.deepEqual([...engine.watchedLatency.keys()], [1, 6]);
  assert.equal(engine.closed, false);
  engine.close();
});

test('offline probes wait for a retained VST 3 host to finish rerouting', async () => {
  let renders = 0;
  let polls = 0;
  const client = {
    port: new EventTarget(),
    lifetime: new AbortController(),
    close() {},
    async request(message) {
      if (message.type === 'configurePipeline') return { revision: message.revision };
      if (message.type === 'requestDspLatency') {
        if (++polls === 4) engine.receive({ type: 'pluginHostState', id: 1, state: 'ready', latency: 0 });
        return { samples: 0 };
      }
      if (message.type === 'renderNull') {
        if (++renders === 1) engine.receive({ type: 'pluginHostState', id: 1, state: 'loading', latency: 0 });
        else assert.equal(engine.nodes.get(1).state, 'ready');
        return { attachment: message.attachment };
      }
      assert.fail(`Unexpected request ${message.type}`);
    }
  };
  const engine = new OfflineEngine('analysis', { sampleRate: 48000, channelCount: 2 }, client, { offlineStop() {} });
  engine.configured = new Set([1]);
  engine.receive({ type: 'pluginHostState', id: 1, state: 'ready', latency: 0 });
  const plugins = [{ id: 1, type: 'Vst3Plugin', enabled: true, channel: 'L' }];
  assert.equal(await engine.configure({ plugins }), false);
  assert.ok(renders > 1);
  engine.close();
});

test('offline setup bypasses a VST 3 plug-in removed after the pipeline was captured', async t => {
  t.mock.method(console, 'warn', () => {});
  const missing = { type: 'pluginHostState', id: 2, state: 'failed', reason: 'missing', latency: 0 };
  const fetched = [];
  const client = {
    port: new EventTarget(),
    lifetime: new AbortController(),
    send() {},
    close() {},
    async request(message) {
      if (message.type === 'configurePipeline') {
        engine.receive({ type: 'pluginHostState', id: 1, state: 'ready', latency: 0 });
        engine.receive(missing);
        return { revision: message.revision };
      }
      if (message.type === 'pluginHostFetchState') {
        fetched.push(message.id);
        return { id: message.id, requestId: message.requestId };
      }
      if (message.type === 'requestDspLatency') return { samples: 0 };
      if (message.type === 'renderNull') return { attachment: message.attachment };
      assert.fail(`Unexpected request ${message.type}`);
    }
  };
  const engine = new OfflineEngine('analysis', { sampleRate: 48000, channelCount: 2 }, client, { offlineStop() {} });
  const plugins = [1, 2].map(id => ({ id, type: 'Vst3Plugin', enabled: true }));
  const pluginHostStates = [1, 2].map(id => ({ id, hash: String(id), payload: Uint8Array.of(id) }));
  assert.equal(await engine.configure({ plugins, pluginHostStates }), true);
  assert.deepEqual(engine.nodes.get(2), missing);
  assert.deepEqual(fetched, [1]);
  assert.equal(engine.closed, false);
  engine.receive({ type: 'pluginHostState', id: 1, state: 'failed', reason: 'load' });
  assert.throws(() => engine.check(), { code: 'plugin-host-failed' });
});

test('an engine job waits for required slot zero before the first design is available', async () => {
  const format = { sampleRate: 48000, channelCount: 2 };
  const plugin = {
    id: 7, name: 'Speaker Virtualizer', getWasmAssets: () => new Map(),
    executionCapabilities: { requiresWasm: true, supportedChannelModes: ['stereo-pair'] },
    isOfflineDspAssetRequired: ({ sampleRate, outputChannelCount }) =>
      sampleRate === 48000 && outputChannelCount === 2,
    offlineDspAssetErrorMessageKey: 'speakerVirtualizer.error.design'
  };
  const payload = new ArrayBuffer(8);
  let ready = true;
  const audioManager = {
    async waitForEffectiveActiveWasmAssets(effect, slots) {
      assert.equal(effect, plugin);
      assert.deepEqual(slots, [0]);
      return { ready, assets: new Map([[0, { payload }]]) };
    },
    _buildBlindPluginData: () => []
  };
  const collect = () => collectEngineJob([plugin], [plugin], audioManager, { format });
  assert.deepEqual((await collect()).assets, [{ pluginId: plugin.id, slot: 0, payload }]);
  ready = false;
  await assert.rejects(collect(), { userMessageKey: plugin.offlineDspAssetErrorMessageKey });
  plugin.channel = 'L';
  assert.deepEqual((await collect()).assets, []);
});

test('an engine job keeps the page provider of a streamed asset and waits for ready assets', async () => {
  const plugin = new SoundFontPlayerPlugin();
  const sampleProviderFactory = () => null;
  const asset = { payload: new ArrayBuffer(8), sampleCacheSlots: 64, materializeForContext() {}, sampleProviderFactory };
  const audioManager = {
    waitForEffectiveActiveWasmAssets: async () => ({ ready: true, assets: new Map([[0, asset]]) }),
    _buildBlindPluginData: () => [{ id: 2, type: 'SoundFontPlayerPlugin' }],
  };
  const job = await collectEngineJob([plugin], [plugin], audioManager);
  assert.deepEqual(job.assets, [{ pluginId: 2, slot: 0, payload: asset.payload, sampleCacheSlots: 64, sampleProviderFactory }]);
  assert.deepEqual(job.plugins, [{ id: 2, type: 'SoundFontPlayerPlugin' }]);
  audioManager.waitForEffectiveActiveWasmAssets = async () => ({ ready: false });
  await assert.rejects(collectEngineJob([plugin], [plugin], audioManager), /not ready/);
});

test('a pipeline render reports VST 3 failures apart and stops before it starts when cancelled', async () => {
  assert.equal(pipelineRenderFailureKey({ code: 'plugin-host-failed' }), 'error:vst3ProcessingFailed');
  assert.equal(pipelineRenderFailureKey(new Error('other')), 'error:pipelineRenderFailed');
  const controller = new AbortController();
  controller.abort();
  for (const engine of [true, false]) {
    await assert.rejects(renderThroughPipeline({ engine, sampleRate: 48000, channelCount: 2 }, [],
      { signal: controller.signal }), { name: 'AbortError' });
  }
});

test('a successful measurement render reports the VST 3 nodes skipped at setup', async t => {
  const snapshot = { engine: true, sampleRate: 48000, channelCount: 2 };
  const input = [Float32Array.of(0.5), Float32Array.of(0.5)];
  let fail = true;
  let notified = 0;
  const engine = {
    matches: () => true,
    run: job => job(),
    configure: async () => true,
    reset: async () => {},
    async renderAligned() {
      assert.equal(notified, 0);
      if (fail) throw new Error('Render failed');
      return input;
    }
  };
  t.mock.method(OfflineEngine, 'open', async () => engine);
  const onPluginHostSkipped = () => { notified++; };
  await assert.rejects(renderThroughPipeline(snapshot, input, { onPluginHostSkipped }), /Render failed/);
  assert.equal(notified, 0);
  fail = false;
  assert.equal(await renderThroughPipeline(snapshot, input, { onPluginHostSkipped }), input);
  assert.equal(notified, 1);
});


for (const [name, skipInstrument] of [
  ['a skipped Audio Unit effect does not extend a MIDI export', false],
  ['an Audio Unit instrument skipped after routing prevents a silent MIDI export', true]
]) {
  test(name, { timeout: 2000 }, async t => {
    class AuPlugin {
      constructor(id, kd) { Object.assign(this, { id, kd, enabled: true }); }
    }
    const sampleRate = 48000;
    const midiTimeline = { duration: 0.1, events: [] };
    const pipeline = [new AuPlugin(1, 'inst'), new AuPlugin(2, 'fx')];
    const job = { plugins: pipeline.map(({ id, kd, enabled }) => ({
      id, type: 'AuPlugin', enabled, parameters: { cid: '617566784574476E45745473', kd }
    })) };
    let started = false, probed = false;
    const { target, stops, ports } = offlineTarget((message, deliver) => {
      switch (message.type) {
        case 'openSession':
          deliver({ type: 'sessionState', state: 'open' });
          break;
        case 'configurePipeline':
          deliver({ type: 'pluginHostState', id: 1, state: 'ready', latency: 0, tail: 24 });
          deliver({ type: 'pluginHostState', id: 2, state: 'failed', reason: 'missing', latency: 0 });
          deliver({ type: 'pipelineApplied', revision: message.revision });
          break;
        case 'requestDspLatency':
          deliver({ type: 'dspLatencyResponse', requestId: message.requestId, samples: 0 });
          break;
        case 'resetProcessingState':
          deliver({ type: 'processingStateReset', requestId: message.requestId, ok: true });
          break;
        case 'midiTransport':
          deliver({ type: 'midiPrepared', generation: message.generation });
          break;
        case 'midiStart':
          started = true;
          break;
        case 'renderNull':
          if (!probed && skipInstrument) deliver({ type: 'pluginHostState', id: 1, state: 'channels', latency: 0 });
          probed = true;
          deliver({ type: 'nullOutput', frames: message.frames, attachment: message.attachment });
          break;
        default:
          assert.fail('Unexpected command ' + message.type);
      }
    });
    const open = OfflineEngine.open;
    let engine;
    t.mock.method(OfflineEngine, 'open', async (slot, format) => (engine = await open(slot, format, target)));
    t.after(() => engine?.close());
    const processor = new OfflineProcessor({ audioContext: {
      createBuffer(channels, frames) {
        assert.equal(frames, Math.ceil((midiTimeline.duration + 25 / sampleRate) * sampleRate));
        const samples = Array.from({ length: channels }, () => new Float32Array(frames));
        return { length: frames, getChannelData: channel => samples[channel] };
      }
    } }, {});
    const encode = t.mock.method(processor, 'encodeOutput', async buffer => ({ length: buffer.length }));
    const result = processor.processWithEngine(job, {
      audioBuffer: { length: 4800, sampleRate }, midiTimeline, pipeline, outputChannelCount: 2
    });
    if (skipInstrument) {
      await assert.rejects(result, { userMessageKey: 'sfzPlayer.error.offlineInstrument' });
      assert.equal(started, false);
      assert.equal(encode.mock.callCount(), 0);
    } else {
      const output = await result;
      assert.equal(output.pluginHostSkipped, true);
      assert.equal(output.tailLimitReached, false);
      assert.equal(started, true);
      assert.equal(encode.mock.callCount(), 1);
    }
    await engine.queue;
    assert.deepEqual(stops, ['file']);
    assert.ok(ports.every(port => port.closed));
  });
}
