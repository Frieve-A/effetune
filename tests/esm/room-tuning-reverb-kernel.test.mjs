import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { instantiateDsp } from '../../js/audio/dsp-wasm-loader.js';
import { OfflineProcessor } from '../../js/audio/offline-processor.js';
import { attachPluginExecutionCapabilities } from '../../js/audio/plugin-execution-capabilities.js';
import { emitPreparedIr } from '../../js/ir-library/ir-preparation.js';
import { loadRoomIr, prepareRoomIrKernel, ROOM_IR_PROCESSING, saveRoomIr } from '../../js/ir-library/room-tuning-ir.js';
import { collectEngineJob } from '../../js/native/offline-engine.js';
import { buildPipelineProcessingSnapshot } from '../../js/pipeline-analyzer/pipeline-snapshot.js';
import FFT from '../../js/utils/measurement-dsp/fft.js';
import { loadFirPlugin } from '../helpers/fir-plugin-test-utils.mjs';
import { withGlobals } from '../helpers/global-test-utils.mjs';

const type = 'RoomTuningReverbPlugin';
const packer = DSP_PARAM_PACKERS.get(type);
const bytes = Uint8Array.from(await readFile(new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url))).buffer;
const moduleInfo = {
  bytes, simd: true, paramPackers: DSP_PARAM_PACKERS,
  meta: JSON.parse(await readFile(new URL('../../plugins/dsp/effetune-dsp.meta.json', import.meta.url), 'utf8'))
};
// At 44.1 kHz the first tap lands on a sample and the second nearly halfway between two.
const taps = [480, 486];
const pcm = {
  sampleRate: 48000,
  channels: taps.map((tap, index) => {
    const impulse = new Float32Array(2048);
    impulse[tap] = index ? 0.4 : 0.8;
    return impulse;
  })
};

test('room IR storage preserves the 48 kHz stereo original and rejects other formats on load', async () => {
  const files = new Map();
  const irLibraryService = {
    async importFiles([file]) {
      const irId = String(files.size + 1);
      files.set(irId, file);
      return { imported: [{ irId }] };
    },
    async resolveDecodedPcm(id, rate, { decode, resample, roomTuningOriginal }) {
      assert.equal(rate, 48000);
      assert.equal(roomTuningOriginal, true);
      const original = await decode(await files.get(id).arrayBuffer());
      const result = await resample(original, rate);
      assert.equal(result, original);
      return result;
    }
  };
  class OfflineAudioContext {
    constructor(channels, length, rate) {
      assert.deepEqual([channels, rate], [2, 48000]);
    }
    async decodeAudioData(wav) {
      // Read the interleaved float32 frames written by AudioEncoder.
      assert.equal(new DataView(wav).getUint16(20, true), 3);
      const frames = new Float32Array(wav, 44);
      return { getChannelData: channel => frames.filter((_, i) => i % 2 === channel) };
    }
  }
  await withGlobals({ window: { irLibraryService, audioContext: { sampleRate: 44100 } }, OfflineAudioContext }, async () => {
    assert.deepEqual(await loadRoomIr(await saveRoomIr(pcm)), pcm);
    for (const invalid of [{ ...pcm, sampleRate: 44100 }, { ...pcm, channels: [pcm.channels[0]] }]) {
      await assert.rejects(loadRoomIr(await saveRoomIr(invalid)), /Incorrect room impulse response format/);
    }
  });
});

function renderImpulses(process) {
  return [0, 1].map(channel => {
    const out = new Float32Array(4096);
    const input = new Float32Array(256);
    input[channel * 128] = 1;
    for (let offset = 0; offset < out.length; offset += 128) {
      const block = process(input, offset + channel * out.length);
      const other = (1 - channel) * 128;
      assert.ok(block.subarray(other, other + 128).every(v => Math.abs(v) < 1e-6));
      out.set(block.subarray(channel * 128, channel * 128 + 128), offset);
      input.fill(0);
    }
    return out;
  });
}

async function renderKernel(sampleRate, descriptor, params) {
  const engine = await instantiateDsp(bytes);
  try {
    assert.notEqual(engine.createEngine(), 0);
    assert.equal(engine.prepare(sampleRate, 2, 128, 0), 0);
    const id = engine.createInstance(type);
    assert.notEqual(id, 0);
    assert.equal(packer.hash, DSP_PARAM_PACKERS.get('IRReverbPlugin').hash);
    assert.equal(engine.instanceSetParams(id, params, packer.hash), 0);
    assert.equal(engine.instanceSetAsset(id, 0, descriptor.payload, descriptor, descriptor.formatTag), 0);
    const block = engine.getArenaViews().scratch.allChannels.subarray(0, 256);
    const pointer = engine.pointerForArenaView(block);
    const process = offset => assert.equal(engine.instanceProcess(id, pointer, 2, 128, offset / sampleRate), 0);
    for (let i = 0; i < 128 && (engine.instanceAssetState(id, 0) & 255) === 2; i++) {
      block.fill(0);
      process(i * 128);
    }
    assert.equal(engine.instanceAssetState(id, 0) & 255, 3);
    assert.equal(engine.resetInstance(id), 0);
    return renderImpulses((input, offset) => {
      block.set(input);
      process(offset);
      return block;
    });
  } finally {
    engine.close();
  }
}

for (const sampleRate of [44100, 48000, 96000]) {
  test(`Room Tuning Reverb SIMD defaults at ${sampleRate} Hz align Dry and retain stereo Wet gain`, async t => {
    const Plugin = await loadFirPlugin('reverb/room_tuning_reverb', type);
    const plugin = new Plugin();
    t.after(() => plugin.cleanup());
    const { descriptor } = await prepareRoomIrKernel(pcm, { sampleRate }, { emit: emitPreparedIr });
    const params = packer.pack(plugin.getParameters());
    assert.deepEqual(params, packer.pack(ROOM_IR_PROCESSING));
    const output = await renderKernel(sampleRate, descriptor, params);
    const latency = sampleRate === 96000 ? 382 : 128;
    for (const [channel, out] of output.entries()) {
      assert.equal(out.indexOf(Math.max(...out)), latency);
      assert.equal(out[latency], 1);
      out[latency] = 0;
      if (sampleRate === pcm.sampleRate) {
        const original = pcm.channels[channel];
        assert.ok(out.every((sample, i) => Math.abs(sample - (original[i - latency] ?? 0)) < 0.0002),
          `Channel ${channel} Wet output must reproduce the original impulse response`);
      }
      const tap = taps[channel];
      assert.equal(out.indexOf(Math.max(...out)), latency + Math.round(tap * sampleRate / pcm.sampleRate));
      const { real, imag } = new FFT(out.length).realTransform(out);
      for (const frequency of [125, 1000, 8000, 16000]) {
        const bin = Math.round(frequency * out.length / sampleRate);
        const gain = Math.hypot(real[bin], imag[bin]);
        assert.ok(Math.abs(gain - pcm.channels[channel][tap]) < 0.001, `${frequency} Hz gain ${gain}`);
      }
    }
  });
}

// Keep the worker protocol, IR preparation and SIMD payload intact in Node.
class EmitWorker extends EventTarget {
  postMessage({ id, operation, request }) {
    assert.equal(operation, 'emit');
    this.dispatchEvent(new MessageEvent('message', { data: { id, result: emitPreparedIr(request) } }));
  }
  terminate() {}
}

test('ordinary, native and iOS exports render the original IR at the job rate and fail on a missing original', async t => {
  const ir = 'a'.repeat(24);
  const format = { sampleRate: 96000, channelCount: 2 };
  const controls = { dw: -8, dl: -12, de: true, pd: 2 };
  const reads = [];
  let original = pcm;
  const window = {
    audioContext: { sampleRate: 44100 },
    dspParamPackers: DSP_PARAM_PACKERS,
    irLibraryService: { resolveDecodedPcm(id, rate) { reads.push([id, rate]); return original; } }
  };
  const Plugin = await loadFirPlugin('reverb/room_tuning_reverb', type, { window, Map });
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin.id = 1;
  plugin.audioHostActive = false;
  plugin.setParameters({ ir, ...controls });
  const pipeline = [plugin];
  const audioManager = {
    _buildBlindPluginData: () => [plugin.getWorkletPluginData()],
    getOfflineDspModuleInfo: () => moduleInfo,
    getEnabledDspTypes: () => [type],
    waitForEffectiveActiveWasmAssets: () => assert.fail('export must read the original IR')
  };
  const workletSync = {
    preparePluginData: p => attachPluginExecutionCapabilities(p, p.getWorkletPluginData())
  };
  const processor = new OfflineProcessor({}, {}, { getModuleInfo: () => moduleInfo, warning() {} });
  const { sampleRate, channelCount: outputChannelCount } = format;
  const ordinary = async () => {
    const session = await processor.createOfflineDspSession(pipeline, sampleRate, outputChannelCount);
    assert.ok(session);
    try {
      return renderImpulses((inputBlock, offset) => processor.tryProcessOfflineDspPipeline({
        session, pipeline, inputBlock, sampleRate, outputChannelCount, blockSize: 128, offset
      }));
    } finally {
      processor.destroyOfflineDspSession(session);
    }
  };
  const native = () => collectEngineJob(pipeline, pipeline, audioManager, { format });
  const ios = async () => (await buildPipelineProcessingSnapshot({
    audioManager, workletSync, pipeline, format, prepareOriginalAssets: true
  })).snapshot;
  await withGlobals({ window, Worker: EmitWorker }, async () => {
    const { descriptor } = await prepareRoomIrKernel(pcm, { sampleRate }, { emit: emitPreparedIr });
    const reference = await renderKernel(sampleRate, descriptor, packer.pack({ ...ROOM_IR_PROCESSING, ...controls }));
    const outputs = [await ordinary()];
    for (const job of [await native(), await ios()]) {
      assert.equal(job.assets.length, 1);
      assert.equal(job.assets[0].slot, 0);
      assert.equal(job.assets[0].pluginId, plugin.id);
      outputs.push(await renderKernel(sampleRate, job.assets[0], job.plugins[0].wasmParams));
    }
    for (const output of outputs) {
      for (const [channel, samples] of output.entries()) {
        assert.ok(samples.every((v, i) => Math.abs(v - reference[channel][i]) < 0.0002));
      }
    }
    assert.deepEqual(reads, Array.from({ length: 3 }, () => [ir, 48000]));
    assert.equal(plugin.getWasmAssets().size, 0);
    original = null;
    for (const render of [ordinary, native, ios]) {
      await assert.rejects(render(), { userMessageKey: 'roomTuningReverb.error.offline' });
    }
    const readCount = reads.length;
    plugin.channel = 'L';
    assert.deepEqual((await native()).assets, []);
    const bypassed = await ios();
    assert.deepEqual(bypassed.assets, []);
    assert.deepEqual(bypassed.expectedWasmBypassPluginIds, [plugin.id]);
    assert.equal(reads.length, readCount);
  });
});
