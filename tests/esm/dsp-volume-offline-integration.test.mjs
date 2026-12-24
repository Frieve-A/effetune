import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { OfflineProcessor } from '../../js/audio/offline-processor.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { DENORMAL_NOISE_AMPLITUDE } from '../../dsp/bindings/js/src/denormal-noise.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

const META_URL = new URL('../../plugins/dsp/effetune-dsp.meta.json', import.meta.url);

class VolumePlugin {
  constructor(volumeDb) {
    this.id = 17;
    this.enabled = true;
    this.volumeDb = volumeDb;
    this.jsProcessCalls = 0;
  }

  getParameters() {
    return { vl: this.volumeDb, channel: null, inputBus: 0, outputBus: 0 };
  }

  executeProcessor(context, audio) {
    this.jsProcessCalls++;
    const gain = Math.pow(10, this.volumeDb / 20);
    for (let index = 0; index < audio.length; index++) {
      audio[index] *= gain;
    }
    return audio;
  }
}

function createAudioBuffer(channels, sampleRate = 48000) {
  const channelData = channels.map(values => Float32Array.from(values));
  return {
    numberOfChannels: channelData.length,
    length: channelData[0].length,
    sampleRate,
    getChannelData(channel) {
      return channelData[channel];
    }
  };
}

function createOfflineContext() {
  let source = null;
  return {
    destination: {},
    createBuffer(channelCount, length, sampleRate) {
      return createAudioBuffer(
        Array.from({ length: channelCount }, () => new Float32Array(length)),
        sampleRate
      );
    },
    createBufferSource() {
      source = {
        buffer: null,
        connect() {},
        disconnect() {},
        start() {}
      };
      return source;
    },
    async startRendering() {
      return source.buffer;
    }
  };
}

function createProcessor(input, dspDependencies) {
  const contextManager = {
    audioContext: {
      async decodeAudioData() {
        return input;
      }
    },
    createOfflineContext() {
      return createOfflineContext();
    }
  };
  const audioEncoder = {
    encodeWAV(buffer) {
      return buffer;
    }
  };
  return new OfflineProcessor(contextManager, audioEncoder, dspDependencies);
}

async function render({ artifact, enabled, inputChannels, volumeDb }) {
  const input = createAudioBuffer(inputChannels);
  const plugin = new VolumePlugin(volumeDb);
  const meta = JSON.parse(fs.readFileSync(META_URL, 'utf8'));
  const bytes = fs.readFileSync(new URL(`../../plugins/dsp/${artifact}`, import.meta.url));
  const warnings = [];
  const processor = createProcessor(input, {
    async getModuleInfo() {
      return {
        bytes,
        meta,
        paramPackers: DSP_PARAM_PACKERS,
        simd: artifact === 'effetune-dsp.simd.wasm'
      };
    },
    warning(message) {
      warnings.push(message);
    }
  });
  const file = { async arrayBuffer() { return new ArrayBuffer(1); } };

  const output = await withGlobals({
    window: {
      audioPreferences: { useWasmDsp: enabled, outputChannels: 2 },
      location: { pathname: '/effetune.html', search: '' }
    }
  }, () => processor.processAudioFile(file, [plugin]));

  return {
    channels: Array.from({ length: output.numberOfChannels }, (_, channel) =>
      Float32Array.from(output.getChannelData(channel))
    ),
    jsProcessCalls: plugin.jsProcessCalls,
    warnings
  };
}

for (const artifact of ['effetune-dsp.wasm', 'effetune-dsp.simd.wasm']) {
  test(`offline Volume export through ${artifact} matches the JS fallback`, async () => {
    const left = Array.from({ length: 257 }, (_, index) =>
      Math.sin(index * 0.071) * (index % 11 === 0 ? 1 : 0.37)
    );
    const right = Array.from({ length: 257 }, (_, index) =>
      Math.cos(index * 0.053) * (index % 7 === 0 ? -0.8 : 0.21)
    );
    const inputChannels = [left, right];

    const wasm = await render({ artifact, enabled: true, inputChannels, volumeDb: -7.25 });
    const js = await render({ artifact, enabled: false, inputChannels, volumeDb: -7.25 });

    assert.equal(wasm.jsProcessCalls, 0, 'WASM-enabled export must use descriptor execution');
    assert.ok(js.jsProcessCalls > 0, 'WASM-off export must exercise the JS reference');
    assert.deepEqual(wasm.warnings, []);
    assert.equal(wasm.channels.length, js.channels.length);
    for (let channel = 0; channel < wasm.channels.length; channel++) {
      for (let frame = 0; frame < wasm.channels[channel].length; frame++) {
        assert.ok(
          Math.abs(wasm.channels[channel][frame] - js.channels[channel][frame]) <=
            DENORMAL_NOISE_AMPLITUDE,
          'WASM output may differ only by the inaudible denormal carrier'
        );
      }
    }
  });
}

test('96 kHz Mode Swap export recovers the delayed tail when the input includes silence', async () => {
  const meta = JSON.parse(fs.readFileSync(META_URL, 'utf8'));
  const bytes = fs.readFileSync(new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url));
  class ModeSwapPlugin {
    static executionCapabilities = { requiresWasm: true, supportedSampleRates: [96000],
      supportedChannelModes: ['mono', 'stereo-pair'] };
    id = 17;
    enabled = true;
    getParameters() { return { im: 'Auto', ky: 'C', channel: null, inputBus: 0, outputBus: 0 }; }
    executeProcessor() { assert.fail('Export must use the Mode Swap WASM kernel'); }
  }
  const trackLength = 4800;
  const padding = 24000;
  const endMarker = 0.75;
  const render = async (trailingSilence) => {
    const input = new Float32Array(trackLength + trailingSilence);
    input[trackLength - 1] = endMarker;
    const warnings = [];
    const processor = createProcessor(createAudioBuffer([input, input], 96000), {
      async getModuleInfo() { return { bytes, meta, paramPackers: DSP_PARAM_PACKERS, simd: true }; },
      warning(message) { warnings.push(message); }
    });
    const file = { async arrayBuffer() { return new ArrayBuffer(1); } };
    const output = await withGlobals({ window: {
      audioPreferences: { useWasmDsp: true, outputChannels: 2 },
      location: { pathname: '/effetune.html', search: '' }
    } }, () => processor.processAudioFile(file, [new ModeSwapPlugin()]));
    assert.deepEqual(warnings, []);
    assert.equal(output.length, input.length);
    return output.getChannelData(0);
  };
  assert.equal((await render(0)).indexOf(endMarker), -1);
  const recovered = (await render(padding)).indexOf(endMarker);
  assert.equal(recovered, trackLength - 1 + 22654);
});

test('per-plugin export keeps Pitch Correction in WASM after its voice storage grows memory', async () => {
  const meta = JSON.parse(fs.readFileSync(META_URL, 'utf8'));
  const bytes = fs.readFileSync(new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url));
  // A user JavaScript effect has no WASM kernel, which forces the per-plugin path.
  class UserEffectPlugin {
    id = 5;
    enabled = true;
    getParameters() { return { channel: null, inputBus: 0, outputBus: 0 }; }
    executeProcessor(context, audio) { return audio; }
  }
  class PitchCorrectionPlugin {
    id = 9;
    enabled = true;
    getParameters() {
      return { am: 100, sp: 0, sc: 'Chromatic', ky: 'C', rf: 440, mv: 32, mw: 7,
        channel: null, inputBus: 0, outputBus: 0 };
    }
    executeProcessor() { assert.fail('Export must use the Pitch Correction WASM kernel'); }
  }
  const input = new Float32Array(1024).fill(0.25);
  const warnings = [];
  const processor = createProcessor(createAudioBuffer([input, input]), {
    async getModuleInfo() { return { bytes, meta, paramPackers: DSP_PARAM_PACKERS, simd: true }; },
    warning(message) { warnings.push(message); }
  });
  const file = { async arrayBuffer() { return new ArrayBuffer(1); } };
  await withGlobals({ window: {
    audioPreferences: { useWasmDsp: true, outputChannels: 2 },
    location: { pathname: '/effetune.html', search: '' }
  } }, () => processor.processAudioFile(file, [new UserEffectPlugin(), new PitchCorrectionPlugin()]));
  assert.deepEqual(warnings, []);
});
