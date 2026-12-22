import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BENCHMARK_DSP_MAX_CHANNELS,
  BENCHMARK_DSP_MODES,
  BENCHMARK_DSP_TELEMETRY_BYTES,
  BENCHMARK_DSP_TELEMETRY_RATE,
  BENCHMARK_IR_REVERB_FRAMES,
  BENCHMARK_IR_REVERB_NOTE,
  BANDWIDTH_EXTENDER_BENCHMARK_CUTOFF_HZ,
  BANDWIDTH_EXTENDER_BENCHMARK_NOTE,
  DspBenchmarkPluginUnavailableError,
  DspBenchmarkUnavailableError,
  configureFirBenchmarkWorkload,
  configureMusicBenchmarkWorkload,
  createMusicBenchmarkInput,
  createBandwidthExtenderBenchmarkInput,
  createFirCrossoverBenchmarkAssets,
  createIrReverbBenchmarkAssets,
  createMonoFirBenchmarkAssets,
  createRoomEqBenchmarkAssets,
  createDspBenchmarkRuntime,
  getBandwidthExtenderBenchmarkWarmupFrames,
  getFirBenchmarkWarmupFrames,
  measureBenchmarkUnderrunRisk
} from '../../features/effetune-benchmark.js';
import { decodeDspPipelineDescriptor } from '../../js/audio/dsp-pipeline-descriptor.js';
import { IR_ASSET_FORMAT_TAG, IR_ASSET_TOPOLOGY } from '../../js/ir-library/ir-asset-payload.js';

const ROOM_EQ_DEFAULT_TAPS = 32768;

class VolumePlugin {
  constructor(calls = []) {
    this.calls = calls;
    this.id = 42;
    this.name = 'Volume';
    this.enabled = false;
  }

  getParameters() {
    this.calls.push(['getParameters']);
    return {
      gain: 2,
      curve: [3, 4],
      inputBus: 0,
      outputBus: 0
    };
  }

  setEnabled(enabled) {
    this.calls.push(['setEnabled', enabled]);
    this.enabled = enabled;
  }

  executeProcessor(context, inputData, parameters, timeSeconds) {
    this.calls.push(['executeProcessor', context, inputData, parameters, timeSeconds]);
    return inputData;
  }
}

class UnknownPlugin extends VolumePlugin {}

test('risk trials align their seed and start after Noise Reduction learning, separating one clock tick from a larger spike', t => {
  class NoiseReductionPlugin {}
  let ticks = 0;
  t.mock.method(performance, 'now', () => ticks++ * 0.1);
  const sessions = [];
  let spikeTicks = 1;
  const runtime = {
    createPluginSession(_plugin, { seed }) {
      const state = { blocks: 0, seed };
      sessions.push(state);
      return {
        prepareAssets() {},
        process() {
          if (state.blocks++ % 256 === 0) ticks += spikeTicks;
        },
        close() {}
      };
    }
  };
  const options = { sampleRate: 96000, blockSize: 128, channelCount: 2, warmupFrames: 128 };
  const measure = () => measureBenchmarkUnderrunRisk(runtime, new NoiseReductionPlugin(), new Float32Array(256), options);
  assert.equal(measure().belowTimerResolution, true);
  spikeTicks = 3;
  assert.equal(measure().belowTimerResolution, false);
  assert.equal(sessions.length, 10);
  assert.ok(sessions.every(s => s.seed === 1 && s.blocks === 1575 + 512));
});

function createWasmHarness({ simd = false } = {}) {
  const calls = [];
  const packedParameters = [];
  const structuredParameters = [];
  const combined = new Float32Array(BENCHMARK_DSP_MAX_CHANNELS * 128);
  const hash = 0x12345678;
  const modulePayload = { name: simd ? 'simd-module' : 'baseline-module' };
  const moduleInfo = {
    module: modulePayload,
    simd,
    meta: {
      abiVersion: 1,
      kernels: [{ name: 'VolumePlugin', hash, byteCapacity: 8 }]
    },
    paramPackers: new Map([[
      'VolumePlugin',
      {
        hash,
        byteCapacity: 8,
        pack(parameters) {
          packedParameters.push(parameters);
          calls.push(['pack', parameters]);
          return Float32Array.of(parameters.gain, parameters.channelCount);
        },
        packBytes(parameters) {
          structuredParameters.push(parameters);
          calls.push(['packBytes', parameters]);
          return Uint8Array.from(parameters.curve);
        }
      }
    ]])
  };

  const binding = {
    live: true,
    createEngine() {
      calls.push(['createEngine']);
      return 1;
    },
    prepare(sampleRate, channelCount, blockSize, telemetryBytes) {
      calls.push(['prepare', sampleRate, channelCount, blockSize, telemetryBytes]);
      return 0;
    },
    setTelemetryRate(rate) {
      calls.push(['setTelemetryRate', rate]);
      return 0;
    },
    createInstance(typeName) {
      calls.push(['createInstance', typeName]);
      return 17;
    },
    instanceSetSeed(instanceId, seed) {
      calls.push(['instanceSetSeed', instanceId, seed]);
      return 0;
    },
    instanceSetTap(instanceId, tapId) {
      calls.push(['instanceSetTap', instanceId, tapId]);
      return 0;
    },
    instanceSetParams(instanceId, packed, packedHash) {
      calls.push(['instanceSetParams', instanceId, [...packed], packedHash]);
      return 0;
    },
    instanceSetParamBytes(instanceId, packed, packedHash) {
      calls.push(['instanceSetParamBytes', instanceId, [...packed], packedHash]);
      return 0;
    },
    instanceSetAsset(instanceId, slot, payload, descriptor, formatTag) {
      calls.push([
        'instanceSetAsset',
        instanceId,
        slot,
        payload.byteLength,
        descriptor.headBlock,
        descriptor.rateDivider,
        descriptor.processingChannels,
        descriptor.footprintBytes,
        formatTag
      ]);
      return 0;
    },
    instanceAssetState(instanceId, slot) {
      calls.push(['instanceAssetState', instanceId, slot]);
      return 3;
    },
    resetInstance(instanceId) {
      calls.push(['resetInstance', instanceId]);
      return 0;
    },
    getArenaViews() {
      calls.push(['getArenaViews']);
      return { combined };
    },
    pipelineConfigure(descriptor) {
      calls.push(['pipelineConfigure', Uint8Array.from(descriptor)]);
      return 0;
    },
    pipelineProcess(channelCount, blockSize, timeSeconds, masterBypass) {
      const sampleCount = channelCount * blockSize;
      calls.push([
        'pipelineProcess',
        channelCount,
        blockSize,
        timeSeconds,
        masterBypass,
        Array.from(combined.subarray(0, sampleCount))
      ]);
      combined[0] = 9;
      return 0;
    },
    destroyInstance(instanceId) {
      calls.push(['destroyInstance', instanceId]);
    },
    telemetryRead(packet) {
      calls.push(['telemetryRead', packet.byteLength]);
      return 0;
    },
    close() {
      calls.push(['close']);
    }
  };

  const dependencies = {
    getDspRolloutConfig(options) {
      calls.push(['getDspRolloutConfig', options]);
      return {
        forceOff: false,
        enabledTypes: options.meta ? ['VolumePlugin'] : []
      };
    },
    async loadDspModule(options) {
      calls.push(['loadDspModule', options]);
      return moduleInfo;
    },
    async instantiateDsp(payload, options) {
      calls.push(['instantiateDsp', payload, options]);
      return binding;
    },
    warning(message) {
      calls.push(['warning', message]);
    }
  };

  return {
    binding,
    calls,
    combined,
    dependencies,
    moduleInfo,
    modulePayload,
    packedParameters,
    structuredParameters
  };
}

async function createWasmRuntime(harness, options = {}) {
  return createDspBenchmarkRuntime({
    mode: BENCHMARK_DSP_MODES.WEBASSEMBLY,
    sampleRate: options.sampleRate ?? 96000,
    blockSize: 128,
    preference: { useWasmDsp: true },
    location: '',
    basePath: '/benchmark',
    dependencies: harness.dependencies
  });
}

test('JavaScript mode measures executeProcessor without initializing WebAssembly', async () => {
  const dependencyCalls = [];
  const dependencies = {
    getDspRolloutConfig() {
      dependencyCalls.push('rollout');
      throw new Error('WebAssembly rollout must not run');
    },
    async loadDspModule() {
      dependencyCalls.push('load');
      throw new Error('WebAssembly loader must not run');
    },
    async instantiateDsp() {
      dependencyCalls.push('instantiate');
      throw new Error('WebAssembly instantiation must not run');
    }
  };
  const calls = [];
  const plugin = new VolumePlugin(calls);
  const runtime = await createDspBenchmarkRuntime({
    mode: BENCHMARK_DSP_MODES.JAVASCRIPT,
    sampleRate: 48000,
    blockSize: 64,
    dependencies
  });

  assert.equal(runtime.label, 'JavaScript');
  assert.equal(runtime.variant, BENCHMARK_DSP_MODES.JAVASCRIPT);
  assert.equal(runtime.usesWasm, false);
  assert.equal(runtime.supportsPlugin(plugin), true);

  const session = runtime.createPluginSession(plugin, { channelCount: 2 });
  const input = Float32Array.of(0.25, -0.5);
  assert.equal(session.process(input, 1.5), input);
  const processCall = calls.find(call => call[0] === 'executeProcessor');
  assert.deepEqual(processCall.slice(1), [
    { sampleRate: 48000, initialized: false },
    input,
    {
      gain: 2,
      curve: [3, 4],
      inputBus: 0,
      outputBus: 0,
      channelCount: 2,
      blockSize: 64,
      sampleRate: 48000
    },
    1.5
  ]);
  assert.deepEqual(dependencyCalls, []);

  session.close();
  assert.throws(() => session.process(input, 2), /session is closed/);
  runtime.close();
});

test('Bandwidth Extender benchmark uses its active WASM workload contract', async () => {
  class WasmOnlyPlugin {}
  WasmOnlyPlugin.executionCapabilities = Object.freeze({ requiresWasm: true });

  const runtime = await createDspBenchmarkRuntime({
    mode: BENCHMARK_DSP_MODES.JAVASCRIPT,
    sampleRate: 48000,
    blockSize: 128
  });
  assert.equal(runtime.supportsPlugin(new WasmOnlyPlugin()), false);
  assert.throws(
    () => runtime.createPluginSession(new WasmOnlyPlugin(), { channelCount: 2 }),
    error => error instanceof DspBenchmarkPluginUnavailableError &&
      /requires WebAssembly DSP/.test(error.message)
  );
  assert.equal(BANDWIDTH_EXTENDER_BENCHMARK_CUTOFF_HZ, 16000);
  assert.match(BANDWIDTH_EXTENDER_BENCHMARK_NOTE, /Manual 16 kHz cutoff/);
  assert.equal(getBandwidthExtenderBenchmarkWarmupFrames(48000), 4096);
  assert.equal(getBandwidthExtenderBenchmarkWarmupFrames(96000), 8192);
  assert.equal(getBandwidthExtenderBenchmarkWarmupFrames(192000), 16384);

  const options = { sampleRate: 48000, duration: 0.01, channelCount: 2, blockSize: 128 };
  const first = createBandwidthExtenderBenchmarkInput(options);
  const second = createBandwidthExtenderBenchmarkInput(options);
  assert.deepEqual(first, second);
  assert.equal(first.length, 512 * 2);
  assert.equal(first.every(Number.isFinite), true);
  assert.ok(first.some(sample => sample !== 0));
  runtime.close();
});

test('music benchmarks activate pitch and rhythm processing with a block-aligned stereo riff', () => {
  for (const [name, key, value] of [
    ['Harmonic EQ', 'g1', 3], ['F0 Saturation', 'mx', 50], ['Mode Swap', 'im', 'Major'],
    ['Just Intonation', 'md', 'Major'], ['Pitch Correction', 'sc', 'Auto'], ['Swing', 'am4', 12.5]
  ]) {
    const plugin = { name, setParameters(params) { Object.assign(this, params); } };
    const workload = configureMusicBenchmarkWorkload(plugin);
    assert.equal(plugin[key], value);
    assert.match(workload.note, /120 BPM/);
  }
  const input = createMusicBenchmarkInput(44100, 128);
  assert.equal(input.length, Math.ceil(88200 / 128) * 256);
  assert.ok(input.every(sample => Math.abs(sample) < 1));
  assert.ok(input.subarray(0, 128).some(sample => sample !== 0));
  assert.notDeepEqual(input.subarray(0, 128), input.subarray(128, 256));
});

test('Room Tuning Reverb uses separate left and right IRs', () => {
  const asset = createIrReverbBenchmarkAssets({ sampleRate: 96000, channelMode: 'indep' }).get(0);
  const view = new DataView(asset.payload);
  assert.equal(view.getUint32(4, true), 2);
  assert.equal(view.getUint32(16, true), IR_ASSET_TOPOLOGY.independent);
  assert.equal(view.getFloat32(32 + BENCHMARK_IR_REVERB_FRAMES * 4, true), 1);
});

test('IR Reverb benchmark assets contain a 256K-sample four-channel true-stereo IR', () => {
  const assets = createIrReverbBenchmarkAssets({
    sampleRate: 96000,
    channelCount: 2,
    latency: '128',
    convolutionRate: 'auto'
  });
  const asset = assets.get(0);
  const view = new DataView(asset.payload);
  const channelBytes = BENCHMARK_IR_REVERB_FRAMES * Float32Array.BYTES_PER_ELEMENT;

  assert.equal(BENCHMARK_IR_REVERB_NOTE.includes('True Stereo'), true);
  assert.equal(BENCHMARK_IR_REVERB_NOTE.includes('256K samples/channel'), true);
  assert.equal(view.getUint32(4, true), 4);
  assert.equal(view.getUint32(8, true), BENCHMARK_IR_REVERB_FRAMES);
  assert.equal(view.getUint32(12, true), 48000);
  assert.equal(view.getUint32(16, true), IR_ASSET_TOPOLOGY.trueStereo);
  assert.equal(view.getFloat32(32, true), 1);
  assert.equal(view.getFloat32(32 + channelBytes, true), 0.25);
  assert.equal(view.getFloat32(32 + 2 * channelBytes, true), 0.25);
  assert.equal(view.getFloat32(32 + 3 * channelBytes, true), 1);
  assert.equal(asset.formatTag, IR_ASSET_FORMAT_TAG);
  assert.equal(asset.headBlock, 128);
  assert.equal(asset.rateDivider, 2);
  assert.equal(asset.processingChannels, 2);
  assert.ok(asset.footprintBytes >= asset.payload.byteLength);
});

test('Room EQ benchmark assets contain a default-length deterministic mono IR', () => {
  const assets = createRoomEqBenchmarkAssets({
    sampleRate: 96000,
    channelCount: 2,
    taps: ROOM_EQ_DEFAULT_TAPS
  });
  const asset = assets.get(0);
  const view = new DataView(asset.payload);

  assert.equal(view.getUint32(4, true), 1);
  assert.equal(view.getUint32(8, true), ROOM_EQ_DEFAULT_TAPS);
  assert.equal(view.getUint32(12, true), 96000);
  assert.equal(view.getUint32(16, true), IR_ASSET_TOPOLOGY.mono);
  assert.equal(view.getFloat32(32, true), 1);
  assert.notEqual(view.getFloat32(36, true), 0);
  assert.notEqual(
    view.getFloat32(
      32 + (ROOM_EQ_DEFAULT_TAPS - 1) * Float32Array.BYTES_PER_ELEMENT,
      true
    ),
    0
  );
  assert.equal(asset.formatTag, IR_ASSET_FORMAT_TAG);
  assert.equal(asset.headBlock, 128);
  assert.equal(asset.rateDivider, 1);
  assert.equal(asset.processingChannels, 2);
  assert.ok(asset.footprintBytes >= asset.payload.byteLength);
});

test('FIR benchmark workloads activate convolution assets and warm every tail stage', () => {
  class FirBenchmarkPlugin {
    constructor(name) {
      this.name = name;
      this.lt = '128';
      this.tp = name.startsWith('Group Delay') ? 16384 : 32768;
      this.bc = 2;
      this.pm = 'min';
      this.f1 = 1000;
      this.s1 = -24;
      for (let band = 0; band < 5; band++) this[`g${band}`] = 0;
      this.d2 = 0;
      this.d8 = 0;
    }

    setParameters() {
      throw new Error('FIR benchmark must not schedule the plugin designer');
    }

    getParameters() {
      return {
        lt: this.lt,
        tp: this.tp,
        bc: this.bc,
        pm: this.pm,
        fd: this.name.startsWith('Group Delay') ? this.tp / 2 : 0
      };
    }
  }

  const cases = [
    {
      name: 'FIR Crossover',
      channels: 4,
      assetChannels: 2,
      topology: IR_ASSET_TOPOLOGY.matrix,
      taps: 32768,
      warmupFrames: 4096,
      activeParameter: ['s1', -96]
    },
    {
      name: '5Band FIR PEQ',
      channels: 2,
      assetChannels: 1,
      topology: IR_ASSET_TOPOLOGY.mono,
      taps: 32768,
      warmupFrames: 4096,
      activeParameter: ['g1', -1]
    },
    {
      name: 'Group Delay EQ',
      channels: 2,
      assetChannels: 1,
      topology: IR_ASSET_TOPOLOGY.mono,
      taps: 16384,
      warmupFrames: 12288,
      activeParameter: ['d8', 1]
    },
    {
      name: 'Group Delay PEQ',
      channels: 2,
      assetChannels: 1,
      topology: IR_ASSET_TOPOLOGY.mono,
      taps: 16384,
      warmupFrames: 12288,
      activeParameter: ['d2', 1]
    }
  ];

  for (const benchmarkCase of cases) {
    const plugin = new FirBenchmarkPlugin(benchmarkCase.name);
    const workload = configureFirBenchmarkWorkload({
      plugin,
      sampleRate: 96000,
      blockSize: 128,
      usesWasm: true
    });
    const asset = workload.assets.get(0);
    const view = new DataView(asset.payload);
    const [parameter, value] = benchmarkCase.activeParameter;

    assert.equal(workload.requiresWasmAssets, true);
    assert.equal(workload.channelCount, benchmarkCase.channels);
    assert.equal(workload.warmupFrames, benchmarkCase.warmupFrames);
    assert.match(workload.note, /FIR/);
    assert.equal(plugin[parameter], value);
    assert.equal(view.getUint32(4, true), benchmarkCase.assetChannels);
    assert.equal(view.getUint32(8, true), benchmarkCase.taps);
    assert.equal(view.getUint32(12, true), 96000);
    assert.equal(view.getUint32(16, true), benchmarkCase.topology);
    assert.equal(asset.processingChannels, benchmarkCase.channels);
    assert.equal(asset.headBlock, 128);
    assert.equal(asset.rateDivider, 1);
    assert.ok(asset.footprintBytes >= asset.payload.byteLength);

    if (benchmarkCase.topology === IR_ASSET_TOPOLOGY.matrix) {
      assert.equal(view.getUint32(20, true), 4);
      assert.equal(asset.pathCount, 4);
      assert.equal(asset.inputCount, 2);
      assert.deepEqual(
        [view.getUint32(32, true), view.getUint32(36, true), view.getUint32(40, true)],
        [0, 0, 0]
      );
      assert.deepEqual(
        [view.getUint32(68, true), view.getUint32(72, true), view.getUint32(76, true)],
        [1, 3, 1]
      );
    } else {
      const directFrame = benchmarkCase.name.startsWith('Group Delay')
        ? benchmarkCase.taps / 2
        : 0;
      assert.equal(view.getFloat32(32 + directFrame * Float32Array.BYTES_PER_ELEMENT, true), 1);
      assert.notEqual(
        view.getFloat32(
          32 + (benchmarkCase.taps - 1) * Float32Array.BYTES_PER_ELEMENT,
          true
        ),
        0
      );
    }
  }

  const javascriptPlugin = new FirBenchmarkPlugin('5Band FIR PEQ');
  const javascriptWorkload = configureFirBenchmarkWorkload({
    plugin: javascriptPlugin,
    sampleRate: 96000,
    usesWasm: false
  });
  assert.equal(javascriptWorkload.requiresWasmAssets, true);
  assert.equal(javascriptWorkload.assets.size, 0);
  assert.equal(javascriptPlugin.g1, 0);
  assert.equal(configureFirBenchmarkWorkload({
    plugin: new FirBenchmarkPlugin('Volume'),
    sampleRate: 96000,
    usesWasm: true
  }), null);

  assert.equal(getFirBenchmarkWarmupFrames({
    taps: 131072,
    processingChannels: 2
  }), 16384);
  assert.throws(() => createFirCrossoverBenchmarkAssets({
    sampleRate: 96000,
    channelCount: 2,
    bandCount: 2
  }), /two output channels per band/);
  assert.throws(() => createMonoFirBenchmarkAssets({
    sampleRate: 96000,
    taps: 16384,
    directFrame: 16384
  }), /direct frame/);
});

test('WebAssembly mode honors the user setting and dsp=off before loading an artifact', async () => {
  let rolloutCalls = 0;
  let loadCalls = 0;
  const dependencies = {
    getDspRolloutConfig() {
      rolloutCalls++;
      return { forceOff: true, enabledTypes: [] };
    },
    async loadDspModule() {
      loadCalls++;
      return null;
    }
  };
  const common = {
    mode: BENCHMARK_DSP_MODES.WEBASSEMBLY,
    sampleRate: 48000,
    blockSize: 128,
    dependencies
  };

  await assert.rejects(
    createDspBenchmarkRuntime({
      ...common,
      preference: { useWasmDsp: false },
      location: ''
    }),
    error => error instanceof DspBenchmarkUnavailableError && /useWasmDsp/.test(error.message)
  );
  assert.equal(rolloutCalls, 0);
  assert.equal(loadCalls, 0);

  await assert.rejects(
    createDspBenchmarkRuntime({
      ...common,
      preference: { useWasmDsp: true },
      location: '?dsp=off'
    }),
    error => error instanceof DspBenchmarkUnavailableError && /dsp=off/.test(error.message)
  );
  assert.equal(rolloutCalls, 1);
  assert.equal(loadCalls, 0);
});

test('WebAssembly runtime labels baseline and SIMD artifacts distinctly', async () => {
  const baselineHarness = createWasmHarness({ simd: false });
  const simdHarness = createWasmHarness({ simd: true });
  const baseline = await createWasmRuntime(baselineHarness);
  const simd = await createWasmRuntime(simdHarness);

  assert.equal(baseline.label, 'WebAssembly (baseline)');
  assert.equal(baseline.variant, 'baseline');
  assert.equal(simd.label, 'WebAssembly (SIMD)');
  assert.equal(simd.variant, 'simd');
  assert.equal(baseline.usesWasm, true);
  assert.equal(simd.usesWasm, true);

  baseline.close();
  simd.close();
});

test('WebAssembly sessions use one pipeline call with packed and structured parameters', async () => {
  const harness = createWasmHarness();
  const pluginCalls = [];
  const plugin = new VolumePlugin(pluginCalls);
  const runtime = await createWasmRuntime(harness);

  assert.equal(runtime.supportsPlugin(plugin), true);
  assert.equal(runtime.supportsPlugin('VolumePlugin'), true);
  assert.deepEqual(
    harness.calls.find(call => call[0] === 'prepare'),
    ['prepare', 96000, BENCHMARK_DSP_MAX_CHANNELS, 128, BENCHMARK_DSP_TELEMETRY_BYTES]
  );
  assert.deepEqual(
    harness.calls.find(call => call[0] === 'setTelemetryRate'),
    ['setTelemetryRate', BENCHMARK_DSP_TELEMETRY_RATE]
  );

  const session = runtime.createPluginSession(plugin, { channelCount: 2, seed: 1 });
  assert.deepEqual(harness.calls.find(call => call[0] === 'instanceSetSeed'), ['instanceSetSeed', 17, 1]);
  const expectedParameters = {
    gain: 2,
    curve: [3, 4],
    inputBus: 0,
    outputBus: 0,
    channelCount: 2,
    blockSize: 128,
    sampleRate: 96000
  };
  assert.deepEqual(harness.packedParameters, [expectedParameters]);
  assert.deepEqual(harness.structuredParameters, [expectedParameters]);
  assert.deepEqual(
    harness.calls.find(call => call[0] === 'instanceSetTap'),
    ['instanceSetTap', 17, 42]
  );
  assert.deepEqual(
    harness.calls.find(call => call[0] === 'instanceSetParams'),
    ['instanceSetParams', 17, [2, 2], 0x12345678]
  );
  assert.deepEqual(
    harness.calls.find(call => call[0] === 'instanceSetParamBytes'),
    ['instanceSetParamBytes', 17, [3, 4], 0x12345678]
  );

  const configureCall = harness.calls.find(call => call[0] === 'pipelineConfigure');
  assert.deepEqual(decodeDspPipelineDescriptor(configureCall[1]).nodes, [{
    instanceId: 17,
    enabled: 1,
    inputBus: 0,
    outputBus: 0,
    channelSpec: -1,
    sectionGate: 1
  }]);

  const input = new Float32Array(2 * 128);
  input[0] = 0.5;
  input[255] = -0.25;
  const output = session.process(input, 0.25);
  assert.equal(output.length, input.length);
  assert.equal(output[0], 9);
  assert.deepEqual(
    harness.calls.filter(call => call[0] === 'pipelineProcess').map(call => call.slice(0, 5)),
    [['pipelineProcess', 2, 128, 0.25, false]]
  );
  const pipelineInput = harness.calls.find(call => call[0] === 'pipelineProcess')[5];
  assert.equal(pipelineInput[0], 0.5);
  assert.equal(pipelineInput[255], -0.25);
  assert.equal(harness.calls.some(call => call[0] === 'instanceProcess'), false);
  assert.equal(pluginCalls.some(call => call[0] === 'executeProcessor'), false);

  session.close();
  session.close();
  assert.equal(harness.calls.filter(call => call[0] === 'destroyInstance').length, 1);
  assert.equal(harness.calls.filter(call => call[0] === 'telemetryRead').length, 1);
  runtime.close();
  runtime.close();
  assert.equal(harness.calls.filter(call => call[0] === 'close').length, 1);
});

test('WebAssembly sessions stage assets and wait for active state before measurement', async () => {
  const harness = createWasmHarness();
  let preparingChecks = 2;
  harness.binding.instanceAssetState = (instanceId, slot) => {
    const state = preparingChecks > 0 ? 2 : 3;
    preparingChecks--;
    harness.calls.push(['instanceAssetState', instanceId, slot, state]);
    return state;
  };
  const plugin = new VolumePlugin();
  const runtime = await createWasmRuntime(harness);
  const payload = new ArrayBuffer(32);
  const assets = new Map([[0, {
    payload,
    formatTag: 1,
    headBlock: 128,
    rateDivider: 1,
    pathCount: 0,
    inputCount: 0,
    processingChannels: 2,
    footprintBytes: payload.byteLength
  }]]);

  const session = runtime.createPluginSession(plugin, { channelCount: 2, assets });
  assert.deepEqual(
    harness.calls.find(call => call[0] === 'instanceSetAsset'),
    ['instanceSetAsset', 17, 0, 32, 128, 1, 2, 32, 1]
  );
  assert.equal(session.prepareAssets(), 2);
  assert.equal(harness.calls.filter(call => call[0] === 'pipelineProcess').length, 2);
  assert.deepEqual(
    harness.calls.filter(call => call[0] === 'resetInstance'),
    [['resetInstance', 17]]
  );

  session.close();
  runtime.close();
});

test('WebAssembly mode rejects noneligible plugins without measuring JavaScript', async () => {
  const harness = createWasmHarness();
  const pluginCalls = [];
  const plugin = new UnknownPlugin(pluginCalls);
  const runtime = await createWasmRuntime(harness);

  assert.equal(runtime.supportsPlugin(plugin), false);
  assert.throws(
    () => runtime.createPluginSession(plugin, { channelCount: 2 }),
    error => error instanceof DspBenchmarkPluginUnavailableError &&
      error.typeName === 'UnknownPlugin'
  );
  assert.equal(harness.calls.some(call => call[0] === 'createInstance'), false);
  assert.equal(pluginCalls.some(call => call[0] === 'executeProcessor'), false);

  runtime.close();
});

test('WebAssembly eligibility rejects unsupported formats before preparing a registered plugin', async () => {
  for (const { sampleRate, channelCount, reason } of [
    { sampleRate: 96000, channelCount: 2, reason: /44\.1 kHz \/ 48 kHz/ },
    { sampleRate: 48000, channelCount: 16, reason: /channel configuration/ }
  ]) {
    const harness = createWasmHarness();
    const pluginCalls = [];
    const plugin = new VolumePlugin(pluginCalls);
    plugin.executionCapabilities = Object.freeze({
      requiresWasm: true,
      supportedSampleRates: Object.freeze([44100, 48000]),
      supportedChannelModes: Object.freeze(['mono', 'single', 'stereo-pair'])
    });
    const runtime = await createWasmRuntime(harness, { sampleRate });
    try {
      assert.equal(runtime.supportsPlugin('VolumePlugin'), true);
      assert.equal(runtime.supportsPlugin(plugin, { channelCount }), false);
      assert.match(runtime.getPluginUnsupportedReason(plugin, { channelCount }), reason);
      assert.throws(
        () => runtime.createPluginSession(plugin, { channelCount }),
        error => error instanceof DspBenchmarkPluginUnavailableError &&
          error.typeName === 'VolumePlugin' && reason.test(error.message)
      );
      assert.deepEqual(pluginCalls, []);
      assert.equal(harness.calls.some(call =>
        ['createInstance', 'pack', 'pipelineConfigure', 'pipelineProcess'].includes(call[0])), false);
    } finally {
      runtime.close();
    }
  }
});

test('WebAssembly sessions route all sixteen channels through one 2048-sample pipeline call', async () => {
  const harness = createWasmHarness();
  const pluginCalls = [];
  const plugin = new VolumePlugin(pluginCalls);
  const runtime = await createWasmRuntime(harness);
  const session = runtime.createPluginSession(plugin, { channelCount: 16 });

  const configureCall = harness.calls.find(call => call[0] === 'pipelineConfigure');
  const descriptor = decodeDspPipelineDescriptor(configureCall[1]);
  assert.equal(descriptor.nodes.length, 1);
  assert.equal(descriptor.nodes[0].channelSpec, -2);

  const input = new Float32Array(16 * 128);
  input[0] = 0.125;
  input[2047] = -0.75;
  session.process(input, 0.5);

  const pipelineCall = harness.calls.find(call => call[0] === 'pipelineProcess');
  assert.deepEqual(pipelineCall.slice(0, 5), ['pipelineProcess', 16, 128, 0.5, false]);
  assert.equal(pipelineCall[5].length, 2048);
  assert.equal(pipelineCall[5][0], 0.125);
  assert.equal(pipelineCall[5][2047], -0.75);
  assert.equal(pluginCalls.some(call => call[0] === 'executeProcessor'), false);

  session.close();
  runtime.close();
});

test('WebAssembly loader failure reports unavailability without instantiating or measuring JavaScript', async () => {
  const dependencyCalls = [];
  const pluginCalls = [];
  const plugin = new VolumePlugin(pluginCalls);
  const dependencies = {
    getDspRolloutConfig() {
      dependencyCalls.push('rollout');
      return { forceOff: false, enabledTypes: [] };
    },
    async loadDspModule() {
      dependencyCalls.push('load');
      return null;
    },
    async instantiateDsp() {
      dependencyCalls.push('instantiate');
      throw new Error('instantiateDsp must not run');
    }
  };

  await assert.rejects(
    createDspBenchmarkRuntime({
      mode: BENCHMARK_DSP_MODES.WEBASSEMBLY,
      sampleRate: 48000,
      blockSize: 128,
      preference: { useWasmDsp: true },
      location: '',
      dependencies
    }),
    error => error instanceof DspBenchmarkUnavailableError &&
      /no JavaScript fallback was measured/.test(error.message)
  );
  assert.deepEqual(dependencyCalls, ['rollout', 'load']);
  assert.equal(pluginCalls.some(call => call[0] === 'executeProcessor'), false);
  assert.equal(plugin.enabled, false);
});

test('WebAssembly setup failure destroys the instance created for the failed session', async () => {
  const harness = createWasmHarness();
  harness.binding.instanceSetParams = (instanceId, packed, packedHash) => {
    harness.calls.push(['instanceSetParams', instanceId, [...packed], packedHash]);
    return -9;
  };
  const plugin = new VolumePlugin();
  const runtime = await createWasmRuntime(harness);

  assert.throws(
    () => runtime.createPluginSession(plugin, { channelCount: 2 }),
    /parameter update failed with status -9/
  );
  assert.deepEqual(
    harness.calls.filter(call => call[0] === 'destroyInstance'),
    [['destroyInstance', 17]]
  );
  assert.equal(harness.calls.some(call => call[0] === 'pipelineConfigure'), false);

  runtime.close();
  assert.equal(harness.calls.filter(call => call[0] === 'close').length, 1);
});

test('WebAssembly process failure leaves instance cleanup to the caller', async () => {
  const harness = createWasmHarness();
  harness.binding.pipelineProcess = (channelCount, blockSize, timeSeconds, masterBypass) => {
    harness.calls.push([
      'pipelineProcess',
      channelCount,
      blockSize,
      timeSeconds,
      masterBypass
    ]);
    return -7;
  };
  const plugin = new VolumePlugin();
  const runtime = await createWasmRuntime(harness);
  const session = runtime.createPluginSession(plugin, { channelCount: 2 });

  assert.throws(
    () => session.process(new Float32Array(2 * 128), 0.75),
    /et_pipeline_process failed with status -7/
  );
  assert.equal(harness.calls.some(call => call[0] === 'destroyInstance'), false);

  session.close();
  assert.deepEqual(
    harness.calls.filter(call => call[0] === 'destroyInstance'),
    [['destroyInstance', 17]]
  );
  runtime.close();
});
