import { createAcceptanceCostWorkerPool, materializeAcceptanceAsset } from '../helpers/sfz-native-acceptance.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { before, after } from 'node:test';
import { OfflineProcessor } from '../../js/audio/offline-processor.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { instantiateDsp } from '../../js/audio/dsp-wasm-loader.js';
import { instantiateDspBinding } from '../../js/audio/dsp-engine-binding.js';
import { parseSfz } from '../../js/sfz/parser.js';
import { packSfzAsset } from '../../js/sfz/asset.js';
import { prepareSfzSamples } from '../../js/sfz/service.js';
import { SFZ_DEFAULT_MAX_BYTES } from '../../js/sfz/limits.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { parseTelemetryPacket } from '../../js/audio/telemetry-hub.js';

const costWorkers = createAcceptanceCostWorkerPool();
let previousWorker;
before(() => {
  previousWorker = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { configurable: true, writable: true, value: costWorkers.Worker });
});
after(async () => {
  try { await costWorkers.close(); } finally {
    if (previousWorker) Object.defineProperty(globalThis, 'Worker', previousWorker);
    else delete globalThis.Worker;
  }
});

const SAMPLE_RATE = 48000;
const BLOCK_SIZE = 128;
const TOTAL_FRAMES = SAMPLE_RATE * 2;
const PARAMETERS = { enabled: true, th: 0.5, vf: -30, vc: 3, mn: 28, mx: 91,
  pl: 32, dm: 0, wm: 100, og: 0, channel: 'A', inputBus: 0, outputBus: 0 };

class SFZNotePlayerPlugin {
  static executionCapabilities = Object.freeze({ requiresWasm: true });
  constructor(asset, parameters = PARAMETERS) {
    this.id = 7201;
    this.enabled = true;
    this.inputBus = 0;
    this.outputBus = 0;
    this.channel = 'A';
    this.asset = asset;
    this.parameters = parameters;
    this.offlineDspAssetRequired = true;
    this.offlineDspAssetErrorMessageKey = 'sfzNotePlayer.error.prepare';
  }
  getParameters() { return this.parameters; }
  getWasmAssets() { return new Map([[0, this.asset]]); }
}

test('SFZ Event releases old notes when its boundary stream changes and accepts later starts', async t => {
  const parsed = await parseSfz({ selectedPath: 'stream.sfz',
    readText: async () => '<region> sample=tone.wav key=69 loop_mode=loop_continuous amp_veltrack=0',
    hasSample: () => true, onDiagnostic: null });
  const asset = packSfzAsset(parsed.regions, new Map([['tone.wav',
    { channels: [new Float32Array(4800).fill(.25)], sampleRate: SAMPLE_RATE }]]));
  for (const variant of ['baseline', 'simd']) {
    const filename = variant === 'simd' ? 'effetune-dsp.simd.wasm' : 'effetune-dsp.wasm';
    const module = await WebAssembly.compile(fs.readFileSync(
      new URL(`../../plugins/dsp/${filename}`, import.meta.url)));
    const control = await instantiateDspBinding(module);
    const binding = await instantiateDspBinding(module);
    binding.createEngine();
    assert.equal(binding.prepare(SAMPLE_RATE, 2, BLOCK_SIZE, 262144), 0);
    try {
      for (const change of ['enable sharing', 'disable sharing', 'reset shared analyzer']) {
        await t.test(`${variant}: ${change}`, async () => {
          const source = binding.createInstance('NoteSpectrogramPlugin');
          const player = binding.createInstance('SFZNotePlayerPlugin');
          const analyzerPacker = DSP_PARAM_PACKERS.get('NoteSpectrogramPlugin');
          const playerPacker = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
          const setAnalyzer = enabled => assert.equal(binding.instanceSetParams(source,
            analyzerPacker.pack({ ...PARAMETERS, te: enabled }), analyzerPacker.hash), 0);
          try {
            assert.equal(binding.instanceSetAnalysisSource(player, source), 0);
            setAnalyzer(change !== 'enable sharing');
            assert.equal(binding.instanceSetParams(player,
              playerPacker.pack({ ...PARAMETERS, dt: 'Event', nh: 0 }), playerPacker.hash), 0);
            const preparedAsset = await materializeAcceptanceAsset(control, asset, { playerKind: 'SFZNotePlayerPlugin' });
            assert.equal(binding.instanceSetAsset(player, 0, preparedAsset.payload,
              { ...preparedAsset, frames: preparedAsset.samples, topology: 0 }), 0);
            const { combined, offsets } = binding.getArenaViews();
            for (let step = 0; step < 100 && (binding.instanceAssetState(player, 0) & 0xff) !== 3; step++) {
              combined.fill(0);
              assert.equal(binding.instanceProcess(player, offsets.combined, 2, BLOCK_SIZE,
                step * BLOCK_SIZE / SAMPLE_RATE), 0);
            }
            assert.equal(binding.instanceAssetState(player, 0) & 0xff, 3);
            assert.equal(binding.resetInstance(source), 0);
            assert.equal(binding.resetInstance(player), 0);
            let changed = false, firstPeak = 0, gapPeak = 0, secondPeak = 0, tailPeak = 0;
            for (let offset = 0; offset < SAMPLE_RATE * 2.6; offset += BLOCK_SIZE) {
              const time = offset / SAMPLE_RATE;
              if (!changed && time >= .55) {
                if (change === 'reset shared analyzer') assert.equal(binding.resetInstance(source), 0);
                else setAnalyzer(change === 'enable sharing');
                changed = true;
              }
              for (let frame = 0; frame < BLOCK_SIZE; frame++) {
                const at = (offset + frame) / SAMPLE_RATE;
                const elapsed = at < 1.4 ? at - .1 : at - 1.4;
                const sounding = (at >= .1 && at < .9) || (at >= 1.4 && at < 1.9);
                const gain = sounding ? Math.min(1, elapsed / .005) : 0;
                const value = .25 * gain * Math.sin(2 * Math.PI * 440 * elapsed);
                combined[frame] = combined[BLOCK_SIZE + frame] = value;
              }
              assert.equal(binding.instanceProcess(source, offsets.combined, 2, BLOCK_SIZE, time), 0);
              assert.equal(binding.instanceProcess(player, offsets.combined, 2, BLOCK_SIZE, time), 0);
              for (let frame = 0; frame < BLOCK_SIZE; frame++) {
                const at = (offset + frame) / SAMPLE_RATE, value = Math.abs(combined[frame]);
                if (at >= .45 && at < .55) firstPeak = Math.max(firstPeak, value);
                if (at >= 1.3 && at < 1.4) gapPeak = Math.max(gapPeak, value);
                if (at >= 1.8 && at < 1.9) secondPeak = Math.max(secondPeak, value);
                if (at >= 2.5) tailPeak = Math.max(tailPeak, value);
              }
            }
            assert.ok(firstPeak > .2, 'the original stream must start a voice');
            assert.ok(gapPeak < 1e-6, 'the old stream must not leave a looping voice');
            assert.ok(secondPeak > .2, 'a later start from the new stream must play');
            assert.ok(tailPeak < 1e-6, 'the new stream must release its own voice');
          } finally {
            binding.destroyInstance(player);
            binding.destroyInstance(source);
          }
        });
      }
    } finally {
      binding.destroyEngine(); control.destroyEngine();
    }
  }
});

test('SFZ parameter packing preserves note controls and supplies defaults for older presets', () => {
  const { pack } = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
  assert.deepEqual(Array.from(pack()), [0.75, -60, -10, 28, 91, 32, 20, 100, 0, 0, 1, 1, 1, 0, 40, 50, 0, -1, 100, 0, -1]);
  assert.deepEqual(Array.from(pack(PARAMETERS).slice(14, 17)), [40, 50, 0]);
  assert.deepEqual(Array.from(pack({ ...PARAMETERS, rd: 96, nh: 100 }).slice(14, 17)), [96, 100, 0]);
  assert.deepEqual(Array.from(pack({ ...PARAMETERS, rd: 6, nh: 37, ss: 1 }).slice(14, 17)), [6, 37, 1]);
  assert.equal(pack({ ss: -6 })[16], -6);
  assert.equal(pack({ ss: 6 })[16], 6);
  assert.deepEqual(Array.from(pack({ pm: 60, pv: 64 }).slice(17)), [60, 64, 0, -1]);
  assert.equal(pack(PARAMETERS)[19], 0);
  assert.equal(pack({ dt: 'Event' })[19], 1);
});

test('SFZ manual preview plays without input, holds its velocity and releases when the key changes or stops', async t => {
  const parsed = await parseSfz({ selectedPath: 'preview.sfz', onDiagnostic: null,
    readText: async () => '<region> sample=tone.wav lokey=61 hikey=62 pitch_keycenter=60 pitch_keytrack=0 loop_mode=loop_continuous amp_veltrack=100',
    hasSample: () => true });
  const asset = packSfzAsset(parsed.regions, new Map([['tone.wav',
    { channels: [new Float32Array(1024).fill(.25)], sampleRate: SAMPLE_RATE }]]));
  for (const variant of ['baseline', 'simd']) {
    await t.test(variant, async () => {
      const filename = variant === 'simd' ? 'effetune-dsp.simd.wasm' : 'effetune-dsp.wasm';
      const module = await WebAssembly.compile(fs.readFileSync(
        new URL(`../../plugins/dsp/${filename}`, import.meta.url)));
      const control = await instantiateDspBinding(module);
      const binding = await instantiateDspBinding(module);
      binding.createEngine();
      assert.equal(binding.prepare(SAMPLE_RATE, 2, BLOCK_SIZE, 262144), 0);
      try {
        const id = binding.createInstance('SFZNotePlayerPlugin');
        const packer = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
        const params = { ...PARAMETERS, mn: 60, mx: 61, os: 1, ss: 1,
          lo: false, md: false, hi: false, vf: 0, vc: 1, pm: -1, pv: 100 };
        const update = changes => {
          Object.assign(params, changes);
          assert.equal(binding.instanceSetParams(id, packer.pack(params), packer.hash), 0);
        };
        update({});
        const preparedAsset = await materializeAcceptanceAsset(control, asset, { playerKind: 'SFZNotePlayerPlugin' });
        assert.equal(binding.instanceSetAsset(id, 0, preparedAsset.payload,
          { ...preparedAsset, frames: preparedAsset.samples, topology: 0 }), 0);
        const { combined, offsets } = binding.getArenaViews();
        let time = 0;
        const process = () => {
          combined.fill(0);
          assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE, time), 0);
          time += BLOCK_SIZE / SAMPLE_RATE;
          return combined.subarray(0, BLOCK_SIZE * 2);
        };
        for (let step = 0; step < 100 && (binding.instanceAssetState(id, 0) & 0xff) !== 3; step++) process();
        assert.equal(binding.instanceAssetState(id, 0) & 0xff, 3);
        assert.equal(binding.resetInstance(id), 0);
        update({ pm: 60, pv: 64 });
        assert.ok(Math.abs(process()[BLOCK_SIZE - 1] - .25 * (64 / 127) ** 2) < 1e-6,
          'Preview uses the displayed note, Sample Shift and explicit velocity without note detection');
        update({ pv: 127 });
        for (let step = 0; step < 8; step++) {
          assert.ok(Math.abs(process()[0] - .25 * (64 / 127) ** 2) < 1e-6,
            'The same key must keep its voice and original velocity');
        }
        update({ pm: 61, pv: 100 });
        assert.ok(Math.abs(process()[BLOCK_SIZE - 1] - .25 * (100 / 127) ** 2) < 1e-6,
          'Switching keys must stop the old note and start the next one at its entry velocity');
        update({ pm: -1 });
        process();
        assert.ok(process().every(value => value === 0), 'Releasing the pointer must stop playback');
      } finally { binding.destroyEngine(); control.destroyEngine(); }
    });
  }
});

test('built-in SFZ sine cycles play the detected pitch through the WASM sample pipeline', async () => {
  const parsed = await parseSfz({ selectedPath: 'synth.sfz', onDiagnostic: null,
    readText: async () => '<region> sample=*sine key=69 amp_veltrack=0' });
  const { descriptor } = await prepareSfzSamples(parsed, () => assert.fail('No sample file is needed'),
    undefined, SFZ_DEFAULT_MAX_BYTES);
  const module = await WebAssembly.compile(fs.readFileSync(
    new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url)));
  const control = await instantiateDspBinding(module);
  const binding = await instantiateDspBinding(module);
  binding.createEngine();
  assert.equal(binding.prepare(SAMPLE_RATE, 2, BLOCK_SIZE, 262144), 0);
  try {
    const id = binding.createInstance('SFZNotePlayerPlugin');
    assert.equal(binding.instanceSetTap(id, 7201), 0);
    assert.equal(binding.setTelemetryRate(60), 0);
    const packer = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
    assert.equal(binding.instanceSetParams(id, packer.pack(PARAMETERS), packer.hash), 0);
    const preparedAsset = await materializeAcceptanceAsset(control, descriptor, { playerKind: 'SFZNotePlayerPlugin' });
    assert.equal(binding.instanceSetAsset(id, 0, preparedAsset.payload,
      { ...preparedAsset, frames: preparedAsset.samples, topology: 0 }), 0);
    const { combined, offsets } = binding.getArenaViews();
    for (let step = 0; step < 100 && (binding.instanceAssetState(id, 0) & 0xff) !== 3; step++) {
      combined.fill(0);
      assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE, step * BLOCK_SIZE / SAMPLE_RATE), 0);
    }
    assert.equal(binding.instanceAssetState(id, 0) & 0xff, 3);
    assert.equal(binding.resetInstance(id), 0);
    let sine = 0, cosine = 0, measured = 0;
    for (let offset = 0; offset < SAMPLE_RATE; offset += BLOCK_SIZE) {
      for (let frame = 0; frame < BLOCK_SIZE; frame++) {
        const time = (offset + frame) / SAMPLE_RATE;
        combined[frame] = combined[BLOCK_SIZE + frame] = .25 * Math.sin(2 * Math.PI * 440 * time);
      }
      assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE, offset / SAMPLE_RATE), 0);
      for (let frame = 0; frame < BLOCK_SIZE; frame++) {
        assert.ok(Number.isFinite(combined[frame]));
        if (offset < SAMPLE_RATE * .4) continue;
        const phase = 2 * Math.PI * 440 * (offset + frame) / SAMPLE_RATE;
        sine += combined[frame] * Math.sin(phase);
        cosine += combined[frame] * Math.cos(phase);
        measured++;
      }
    }
    assert.ok(Math.hypot(sine, cosine) / measured > .005, 'Generated samples must play the detected A4 pitch');
    const packet = new Uint8Array(262144);
    const bytes = binding.telemetryRead(packet);
    let latest;
    assert.equal(parseTelemetryPacket(packet, bytes, frame => {
      if (frame.frameType === 30 && frame.tapId === 7201) latest = frame;
    }).ok, true);
    assert.ok(latest, 'The running SFZ must emit its actual sample voices');
    assert.equal(latest.formatVersion, 1);
    assert.equal(latest.payload.byteLength, 1028);
    assert.ok(latest.payload.getUint16(0, true) > 0);
    assert.equal(latest.payload.getUint16(2, true), 32);
    assert.ok(latest.payload.getUint16(4 + 69 * 8, true) > 0);
    assert.ok(latest.payload.getFloat32(8 + 69 * 8, true) > 0);
  } finally { binding.destroyEngine(); control.destroyEngine(); }
});

test('SFZ sample shifts select neighboring keys while preserving pitch in baseline and SIMD WASM', async t => {
  const frequency = 440 * 2 ** ((60 - 69) / 12);
  for (const variant of ['baseline', 'simd']) {
    await t.test(variant, async () => {
      const filename = variant === 'simd' ? 'effetune-dsp.simd.wasm' : 'effetune-dsp.wasm';
      const module = await WebAssembly.compile(fs.readFileSync(
        new URL(`../../plugins/dsp/${filename}`, import.meta.url)));
      const control = await instantiateDspBinding(module);
      const binding = await instantiateDspBinding(module);
      binding.createEngine();
      assert.equal(binding.prepare(SAMPLE_RATE, 2, BLOCK_SIZE, 262144), 0);
      try {
        const id = binding.createInstance('SFZNotePlayerPlugin');
        const packer = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
        for (const shift of [-6, -1, 0, 1, 6]) {
          const parsed = await parseSfz({ selectedPath: 'shift.sfz', onDiagnostic: null,
            readText: async () => `<region> sample=tone.wav key=${60 + shift} amp_veltrack=0`,
            hasSample: () => true });
          const sampleFrequency = frequency * 2 ** (shift / 12);
          const sample = Float32Array.from({ length: SAMPLE_RATE }, (_, frame) =>
            .25 * Math.sin(2 * Math.PI * sampleFrequency * frame / SAMPLE_RATE));
          const asset = packSfzAsset(parsed.regions, new Map([['tone.wav',
            { channels: [sample], sampleRate: SAMPLE_RATE }]]));
          assert.equal(binding.instanceSetParams(id,
            packer.pack({ ...PARAMETERS, mn: 60, mx: 60, ss: shift, rd: 96 }), packer.hash), 0);
          const preparedAsset = await materializeAcceptanceAsset(control, asset, { playerKind: 'SFZNotePlayerPlugin' });
          assert.equal(binding.instanceSetAsset(id, 0, preparedAsset.payload,
            { ...preparedAsset, frames: preparedAsset.samples, topology: 0 }), 0);
          const { combined, offsets } = binding.getArenaViews();
          for (let block = 0; block < 100 && (binding.instanceAssetState(id, 0) & 0xff) !== 3; block++) {
            combined.fill(0);
            assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE,
              block * BLOCK_SIZE / SAMPLE_RATE), 0);
          }
          assert.equal(binding.instanceAssetState(id, 0) & 0xff, 3);
          assert.equal(binding.resetInstance(id), 0);
          let sine = 0, cosine = 0, measured = 0;
          for (let offset = 0; offset < SAMPLE_RATE * .7; offset += BLOCK_SIZE) {
            for (let frame = 0; frame < BLOCK_SIZE; frame++) {
              const time = (offset + frame) / SAMPLE_RATE;
              combined[frame] = combined[BLOCK_SIZE + frame] = .25 * Math.sin(2 * Math.PI * frequency * time);
            }
            assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE,
              offset / SAMPLE_RATE), 0);
            for (let frame = 0; frame < BLOCK_SIZE; frame++) {
              assert.ok(Number.isFinite(combined[frame]));
              const time = (offset + frame) / SAMPLE_RATE;
              if (time < .35) continue;
              sine += combined[frame] * Math.sin(2 * Math.PI * frequency * time);
              cosine += combined[frame] * Math.cos(2 * Math.PI * frequency * time);
              measured++;
            }
          }
          const amplitude = 2 * Math.hypot(sine, cosine) / measured;
          assert.ok(Math.abs(amplitude - .25) < .005,
            `Sample Shift ${shift}: select MIDI ${60 + shift} and play it at C4 pitch`);
        }
      } finally { binding.destroyEngine(); control.destroyEngine(); }
    });
  }
});

test('synthetic SFZ bank produces detected notes through the offline WASM pipeline', async () => {
  const parsed = await parseSfz({ selectedPath: 'piano.sfz',
    readText: async () => '<region> sample=tone.wav key=69 loop_mode=loop_continuous ampeg_release=.02',
    hasSample: () => true, onDiagnostic: null });
  const samples = Float32Array.from({ length: 4800 }, (_, frame) =>
    Math.sin(2 * Math.PI * 500 * frame / SAMPLE_RATE) * 0.4);
  const asset = packSfzAsset(parsed.regions, new Map([['tone.wav',
    { channels: [samples], sampleRate: SAMPLE_RATE }]]));
  const bytes = fs.readFileSync(new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url));
  const meta = JSON.parse(fs.readFileSync(
    new URL('../../plugins/dsp/effetune-dsp.meta.json', import.meta.url), 'utf8'));
  const warnings = [];
  const processor = new OfflineProcessor({}, {}, {
    async getModuleInfo() { return { bytes, meta, paramPackers: DSP_PARAM_PACKERS }; },
    getDspRolloutConfig() { return { forceOff: false, enabledTypes: ['SFZNotePlayerPlugin'] }; },
    instantiateDsp,
    warning(message) { warnings.push(message); }
  });
  await withGlobals({ window: {
    audioPreferences: { useWasmDsp: true, outputChannels: 2 },
    location: { pathname: '/effetune.html', search: '' }
  } }, async () => {
    const endings = [];
    for (const hold of [0, 40, 100]) {
      const plugin = new SFZNotePlayerPlugin(asset, { ...PARAMETERS, nh: hold });
      const session = await processor.createOfflineDspSession([plugin], SAMPLE_RATE, 2);
      assert.ok(session, warnings.join('; '));
      try {
        const entry = session.entries.get(plugin);
        assert.equal(entry.disabled, false);
        assert.equal(session.binding.instanceAssetState(entry.instanceId, 0) & 0xff, 3);
        let outputPower = 0;
        let sampleSine = 0;
        let sampleCosine = 0;
        let measuredFrames = 0;
        let firstOutputFrame = -1;
        let lastOutputFrame = -1;
        for (let offset = 0; offset < TOTAL_FRAMES; offset += BLOCK_SIZE) {
          const inputBlock = new Float32Array(BLOCK_SIZE * 2);
          for (let frame = 0; frame < BLOCK_SIZE; frame++) {
            let value = 0;
            for (let harmonic = 1; harmonic <= 8; harmonic++) {
              const time = (offset + frame) / SAMPLE_RATE;
              if (time >= 0.1 && time < 1.5) {
                value += Math.sin(2 * Math.PI * 440 * harmonic * time + 0.37 * harmonic * harmonic) * 0.1 / harmonic;
              }
            }
            inputBlock[frame] = value;
            inputBlock[BLOCK_SIZE + frame] = value;
          }
          const result = processor.tryProcessOfflineDspPipeline({ session, pipeline: [plugin],
            inputBlock, sampleRate: SAMPLE_RATE, outputChannelCount: 2, blockSize: BLOCK_SIZE, offset });
          assert.ok(result, 'SFZ must use the native offline pipeline');
          for (const value of result) {
            assert.ok(Number.isFinite(value));
            outputPower += value * value;
          }
          for (let frame = 0; frame < BLOCK_SIZE; frame++) {
            if (firstOutputFrame < 0 && result[frame] !== 0) firstOutputFrame = offset + frame;
            if (result[frame] !== 0) lastOutputFrame = offset + frame;
            const time = (offset + frame) / SAMPLE_RATE;
            if (time >= 0.5 && time < 1) {
              sampleSine += result[frame] * Math.sin(2 * Math.PI * 500 * time);
              sampleCosine += result[frame] * Math.cos(2 * Math.PI * 500 * time);
              measuredFrames++;
            }
          }
        }
        assert.ok(outputPower > 1, 'Detected notes must play the imported synthetic sample');
        // Native Classic playback of this harmonic attack first becomes audible at frame 9186.
        assert.equal(firstOutputFrame, 9186,
          'The detected attack must use its refined onset time and half-hop playback schedule');
        assert.ok(Math.hypot(sampleSine, sampleCosine) / measuredFrames > 0.005,
          'The output must contain the bank’s 500 Hz sample rather than the input’s 440 Hz pitch');
        endings.push(lastOutputFrame);
      } finally { processor.destroyOfflineDspSession(session); }
    }
    // The two analysis hops used to confirm this release already bridge 40 ms of the gap.
    assert.equal(endings[1], endings[0], 'The release confirmation must count toward Note Hold');
    assert.equal(endings[2] - endings[0], SAMPLE_RATE * 60 / 1000,
      'A 100 ms hold must add exactly the remaining 60 ms after confirmation');
  });
});

test('boundary notes share Note Spectrogram analysis and select the matching SFZ key', async t => {
  for (const [variant, detection] of [['baseline', 'Classic'], ['simd', 'Classic'],
    ['baseline', 'Event'], ['simd', 'Event']]) {
    await t.test(`${variant} ${detection}`, async () => {
      const filename = variant === 'simd' ? 'effetune-dsp.simd.wasm' : 'effetune-dsp.wasm';
      const module = await WebAssembly.compile(fs.readFileSync(
        new URL(`../../plugins/dsp/${filename}`, import.meta.url)));
      const control = await instantiateDspBinding(module);
      const binding = await instantiateDspBinding(module);
      binding.createEngine();
      assert.equal(binding.prepare(SAMPLE_RATE, 2, BLOCK_SIZE, 262144), 0);
      try {
        const source = binding.createInstance('NoteSpectrogramPlugin');
        const linked = binding.createInstance('SFZNotePlayerPlugin');
        const own = binding.createInstance('SFZNotePlayerPlugin');
        assert.ok(source && linked && own);
        assert.equal(binding.instanceSetAnalysisSource(linked, source), 0);
        assert.equal(binding.instanceSetTap(source, 1), 0);
        assert.equal(binding.setTelemetryRate(50), 0);
        for (const [id, type] of [[source, 'NoteSpectrogramPlugin'],
          [linked, 'SFZNotePlayerPlugin'], [own, 'SFZNotePlayerPlugin']]) {
          const packer = DSP_PARAM_PACKERS.get(type);
          assert.equal(binding.instanceSetParams(id,
            packer.pack({ ...PARAMETERS, mn: 21, mx: 108, rd: 96, dt: detection,
              te: detection === 'Event' }), packer.hash), 0);
          const { combined, offsets } = binding.getArenaViews();
          combined.fill(0);
          assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE, 0), 0);
        }
        assert.equal(binding.instanceLatency(source), 0,
          'Note Spectrogram must pass audio through without delaying it');
        const analysisLatency = SAMPLE_RATE * (detection === 'Event' ? .19 : .08);
        for (const id of [linked, own]) {
          assert.equal(binding.instanceLatency(id), analysisLatency + SAMPLE_RATE * .01,
            'SFZ playback latency must include half a hop beyond the shared analysis latency');
        }
        const sample = Float32Array.from({ length: 4800 }, (_, frame) =>
          .4 * Math.sin(2 * Math.PI * 500 * frame / SAMPLE_RATE));
        const telemetry = new Uint8Array(262144);
        // Each bank contains only this key, so hearing its sample also verifies key selection.
        for (const midi of [21, 27, 28, 84, 85, 91, 108]) {
          const parsed = await parseSfz({ selectedPath: 'boundary.sfz',
            readText: async () => `<region> sample=tone.wav key=${midi} loop_mode=loop_continuous amp_veltrack=0`,
            hasSample: () => true, onDiagnostic: null });
          const asset = packSfzAsset(parsed.regions, new Map([['tone.wav',
            { channels: [sample], sampleRate: SAMPLE_RATE }]]));
          for (const id of [linked, own]) {
            const preparedAsset = await materializeAcceptanceAsset(control, asset, { playerKind: 'SFZNotePlayerPlugin' });
            assert.equal(binding.instanceSetAsset(id, 0, preparedAsset.payload,
              { ...preparedAsset, frames: preparedAsset.samples, topology: 0 }), 0);
          }
          const { combined, offsets } = binding.getArenaViews();
          for (const id of [linked, own]) {
            for (let step = 0; step < 100 && (binding.instanceAssetState(id, 0) & 0xff) !== 3; step++) {
              combined.fill(0);
              assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE,
                step * BLOCK_SIZE / SAMPLE_RATE), 0);
            }
            assert.equal(binding.instanceAssetState(id, 0) & 0xff, 3);
          }
          for (const id of [source, linked, own]) assert.equal(binding.resetInstance(id), 0);
          binding.telemetryRead(telemetry);
          const frequency = 440 * 2 ** ((midi - 69) / 12);
          let maxConfidence = 0, sampleSine = 0, sampleCosine = 0, measured = 0;
          for (let offset = 0; offset < SAMPLE_RATE * .6; offset += BLOCK_SIZE) {
            for (let frame = 0; frame < BLOCK_SIZE; frame++) {
              const elapsed = (offset + frame) / SAMPLE_RATE - .1;
              // A harmonic note tests the playback key across the full detected range.
              const gain = elapsed <= 0 ? 0 : elapsed < .005 ? elapsed / .005 : 1;
              let value = 0;
              for (let harmonic = 1; harmonic <= 8; harmonic++) {
                value += Math.sin(2 * Math.PI * frequency * harmonic * elapsed + .37 * harmonic * harmonic) / harmonic;
              }
              value *= .1 * gain;
              combined[frame] = combined[BLOCK_SIZE + frame] = value;
            }
            const input = combined.slice(0, BLOCK_SIZE * 2);
            const time = offset / SAMPLE_RATE;
            assert.equal(binding.instanceProcess(source, offsets.combined, 2, BLOCK_SIZE, time), 0);
            assert.equal(binding.instanceProcess(linked, offsets.combined, 2, BLOCK_SIZE, time), 0);
            const output = combined.slice(0, BLOCK_SIZE * 2);
            combined.set(input);
            assert.equal(binding.instanceProcess(own, offsets.combined, 2, BLOCK_SIZE, time), 0);
            assert.deepEqual(output, combined.subarray(0, BLOCK_SIZE * 2),
              `MIDI ${midi}: shared and independent analysis must produce identical playback`);
            for (let frame = 0; frame < BLOCK_SIZE; frame++) {
              const time = (offset + frame) / SAMPLE_RATE;
              if (time >= .3) {
                sampleSine += output[frame] * Math.sin(2 * Math.PI * 500 * time);
                sampleCosine += output[frame] * Math.cos(2 * Math.PI * 500 * time);
                measured++;
              }
            }
            const bytes = binding.telemetryRead(telemetry);
            const view = new DataView(telemetry.buffer, 0, bytes);
            for (let at = 0; at < bytes;) {
              const length = view.getUint16(at + 12, true);
              if (view.getUint16(at, true) === 24) {
                // The 2-hop revised plane is the confidence used for synthesis.
                const confidenceOffset = at + 16 + 32 + 3 * 440 * 4 + 4;
                for (let division = 0; division < 5; division++) {
                  const confidence = view.getFloat32(
                    confidenceOffset + ((midi - 21) * 5 + division) * 4, true);
                  if (confidence > maxConfidence) maxConfidence = confidence;
                }
              }
              at += (16 + length + 3) & ~3;
            }
          }
          assert.ok(maxConfidence >= PARAMETERS.th, `MIDI ${midi}: the analysis must detect the note`);
          assert.ok(Math.hypot(sampleSine, sampleCosine) / measured > .1,
            `MIDI ${midi}: playback must contain the SFZ's 500 Hz sample`);
        }
      } finally { binding.destroyEngine(); control.destroyEngine(); }
    });
  }
});

test('SFZ octave shifts suppress folded tones in baseline and SIMD WASM', async t => {
  for (const variant of ['baseline', 'simd']) {
    await t.test(variant, async () => {
      const filename = variant === 'simd' ? 'effetune-dsp.simd.wasm' : 'effetune-dsp.wasm';
      const module = await WebAssembly.compile(fs.readFileSync(
        new URL(`../../plugins/dsp/${filename}`, import.meta.url)));
      const control = await instantiateDspBinding(module);
      const binding = await instantiateDspBinding(module);
      binding.createEngine();
      assert.equal(binding.prepare(SAMPLE_RATE, 2, BLOCK_SIZE, 262144), 0);
      try {
        const id = binding.createInstance('SFZNotePlayerPlugin');
        assert.ok(id);
        const parsed = await parseSfz({ selectedPath: 'band-limit.sfz',
          readText: async () => '<region> sample=tone.wav pitch_keycenter=69 loop_mode=loop_continuous amp_veltrack=0',
          hasSample: () => true, onDiagnostic: null });
        for (const octave of [1, 2]) {
          const step = 2 ** octave;
          const sample = Float32Array.from({ length: 4800 }, (_, frame) => {
            const phase = 2 * Math.PI * frame / (SAMPLE_RATE * step);
            return .25 * (Math.sin(3000 * phase) + Math.sin(25000 * phase) + Math.sin(42000 * phase));
          });
          const asset = packSfzAsset(parsed.regions, new Map([['tone.wav',
            { channels: [sample], sampleRate: SAMPLE_RATE }]]));
          const packer = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
          assert.equal(binding.instanceSetParams(id,
            packer.pack({ ...PARAMETERS, mn: 69, mx: 69, os: octave, rd: 96 }), packer.hash), 0);
          const preparedAsset = await materializeAcceptanceAsset(control, asset, { playerKind: 'SFZNotePlayerPlugin' });
          assert.equal(binding.instanceSetAsset(id, 0, preparedAsset.payload,
            { ...preparedAsset, frames: preparedAsset.samples, topology: 0 }), 0);
          const { combined, offsets } = binding.getArenaViews();
          for (let block = 0; block < 100 && (binding.instanceAssetState(id, 0) & 0xff) !== 3; block++) {
            combined.fill(0);
            assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE,
              block * BLOCK_SIZE / SAMPLE_RATE), 0);
          }
          assert.equal(binding.instanceAssetState(id, 0) & 0xff, 3);
          assert.equal(binding.resetInstance(id), 0);
          const frequencies = [3000, 6000, 23000];
          const sine = [0, 0, 0], cosine = [0, 0, 0];
          let measured = 0;
          for (let offset = 0; offset < SAMPLE_RATE; offset += BLOCK_SIZE) {
            for (let frame = 0; frame < BLOCK_SIZE; frame++) {
              const time = (offset + frame) / SAMPLE_RATE;
              let value = 0;
              for (let harmonic = 1; harmonic <= 8; harmonic++) {
                value += .1 / harmonic * Math.sin(2 * Math.PI * 440 * harmonic * time + .37 * harmonic * harmonic);
              }
              combined[frame] = combined[BLOCK_SIZE + frame] = value;
            }
            assert.equal(binding.instanceProcess(id, offsets.combined, 2, BLOCK_SIZE,
              offset / SAMPLE_RATE), 0);
            for (let frame = 0; frame < BLOCK_SIZE; frame++) {
              const time = (offset + frame) / SAMPLE_RATE;
              if (time < .5 || time >= 1) continue;
              assert.ok(Number.isFinite(combined[frame]));
              for (let tone = 0; tone < frequencies.length; tone++) {
                const phase = 2 * Math.PI * frequencies[tone] * time;
                sine[tone] += combined[frame] * Math.sin(phase);
                cosine[tone] += combined[frame] * Math.cos(phase);
              }
              measured++;
            }
          }
          const amplitudes = sine.map((value, tone) => 2 * Math.hypot(value, cosine[tone]) / measured);
          assert.ok(Math.abs(amplitudes[0] - .25) < .002, `Octave ${octave}: retain the 3 kHz tone`);
          for (const amplitude of amplitudes.slice(1)) {
            assert.ok(amplitude < .00025, `Octave ${octave}: suppress folded tones by at least 60 dB`);
          }
        }
      } finally { binding.destroyEngine(); control.destroyEngine(); }
    });
  }
});
