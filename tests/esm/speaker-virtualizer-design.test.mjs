import assert from 'node:assert/strict';
import test from 'node:test';
import { HRIR_DATA } from '../../js/speaker-virtualizer/hrir-data.generated.js';
import { fdFor, SPEAKER_VIRTUALIZER_SAMPLE_RATES } from '../../js/speaker-virtualizer/config.js';
import {
  decodeSpeakerVirtualizerHead, designSpeakerVirtualizer, findHrirOnset
} from '../../js/speaker-virtualizer/design-core.js';
import { IR_ASSET_TOPOLOGY } from '../../js/ir-library/ir-asset-payload.js';
import FFT from '../../js/utils/measurement-dsp/fft.js';
import { smoothFrequencyResponse } from '../../js/utils/measurement-dsp/smoothing.js';
import { trueStereoAssetChannels } from '../helpers/fir-plugin-test-utils.mjs';

const fft = new FFT(4096);
const direct = { hs: 100, tc: 0, rm: 0 };
const octave = 2 ** (1 / 6);

function design(options) {
  return designSpeakerVirtualizer({ ...direct, ...options }, HRIR_DATA);
}

function interauralDelays(paths) {
  const samples = paths.map(findHrirOnset);
  return [samples[1] - samples[0], samples[2] - samples[3]];
}

function powerInBand({ real, imag }, centerHz) {
  const first = Math.ceil(centerHz / octave * fft.size / 48000);
  const last = Math.floor(centerHz * octave * fft.size / 48000);
  let power = 0;
  for (let bin = first; bin <= last; bin += 1) power += real[bin] ** 2 + imag[bin] ** 2;
  return power;
}

test('all measured heads keep their interaural delay and one-third-octave level differences', () => {
  for (const { id } of HRIR_DATA.heads) {
    const decoded = decodeSpeakerVirtualizerHead(HRIR_DATA, id);
    for (const angle of [20, 40, 60]) {
      const raw = decoded.get(angle);
      const virtual = trueStereoAssetChannels(design({ hd: id, sa: angle }).payload);
      const rawDelay = interauralDelays(raw);
      const outputDelay = interauralDelays(virtual);
      const rawSpectra = raw.map(path => fft.realTransform(path));
      const outputSpectra = virtual.map(path => fft.realTransform(path));
      for (const [speaker, near, far] of [[0, 0, 1], [1, 3, 2]]) {
        assert.ok(Math.abs(rawDelay[speaker] - outputDelay[speaker]) < 0.8, `${id} ${angle}° ITD`);
        assert.ok(outputDelay[speaker] > 0, `${id} ${angle}° contralateral path must arrive later`);
        for (let frequency = 315; frequency <= 20000; frequency *= octave ** 2) {
          const ratio = spectra => powerInBand(spectra[near], frequency) / powerInBand(spectra[far], frequency);
          assert.ok(Math.abs(10 * Math.log10(ratio(rawSpectra) / ratio(outputSpectra))) < 0.02,
            `${id} ${angle}° ILD at ${frequency.toFixed(0)} Hz`);
        }
      }
    }
  }
});

test('a left or right input reaches the corresponding near ear first with more high-frequency energy', () => {
  const channels = trueStereoAssetChannels(design({ sa: 40 }).payload);
  for (const [near, far] of [[0, 1], [3, 2]]) {
    assert.ok(findHrirOnset(channels[near]) < findHrirOnset(channels[far]));
    const nearPower = powerInBand(fft.realTransform(channels[near]), 8000);
    const farPower = powerInBand(fft.realTransform(channels[far]), 8000);
    assert.ok(nearPower > 2 * farPower);
  }
});

test('head size scales interaural timing only', () => {
  const reference = interauralDelays(decodeSpeakerVirtualizerHead(HRIR_DATA, 'ku100').get(60));
  for (const hs of [80, 100, 120]) {
    const channels = trueStereoAssetChannels(design({ sa: 60, hs }).payload);
    const delays = interauralDelays(channels);
    for (let ear = 0; ear < 2; ear += 1) {
      assert.ok(Math.abs(delays[ear] - reference[ear] * hs / 100) < 0.8, `${hs}% head size`);
    }
    assert.equal(Math.round(findHrirOnset(channels[0])), fdFor(48000));
    assert.equal(Math.round(findHrirOnset(channels[3])), fdFor(48000));
  }
});

function centerPower(channels, sampleRate) {
  const ears = [[0, 2], [1, 3]].map(([left, right]) => fft.realTransform(
    channels[left].map((sample, index) => sample + channels[right][index])
  ));
  return Array.from(ears[0].real.subarray(1), (_, index) => {
    const bin = index + 1;
    const power = ears.reduce((sum, { real, imag }) => sum + real[bin] ** 2 + imag[bin] ** 2, 0) / 2;
    return [bin * sampleRate / fft.size, power];
  });
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function toneDeviation(channels) {
  const response = centerPower(channels, 48000);
  const sigma = 1 / (6 * Math.sqrt(2 * Math.log(2)));
  const levels = smoothFrequencyResponse(response, sigma)
    .filter(([frequency]) => frequency >= 400 && frequency <= 12000)
    .map(([, power]) => 10 * Math.log10(power));
  const center = mean(levels);
  return Math.sqrt(mean(levels.map(value => (value - center) ** 2)));
}

test('tone correction flattens the smoothed center response', () => {
  for (const hd of ['ku100', 'kemar', 's1', 's18']) {
    const [uncorrected, halfway, corrected] = [0, 50, 100].map(tc =>
      toneDeviation(trueStereoAssetChannels(design({ hd, tc }).payload)));
    assert.ok(halfway < 0.7 * uncorrected, hd);
    assert.ok(corrected < 0.7 && corrected < 0.35 * uncorrected, hd);
  }
});

function stereoLevelDb(channels, sampleRate, strength = 1) {
  const analysis = new FFT(Math.max(channels[0].length, 32768));
  // A 3:1 mid/side power ratio gives a stereo correlation of 0.5.
  const responses = [1, -1].map(sign => [0, 1].map(ear => {
    const response = channels[ear].map((sample, i) => strength * (sample + sign * channels[ear + 2][i]));
    response[fdFor(sampleRate)] += (ear ? sign : 1) * (1 - strength);
    return analysis.realTransform(response);
  }));
  let input = 0;
  let output = 0;
  for (let i = 1; i <= analysis.size / 2; i++) {
    const hz = i * sampleRate / analysis.size;
    if (hz < 40 || hz > 16000) continue;
    const [mid, side] = responses.map(ears => ears.reduce((sum, { real, imag }) =>
      sum + real[i] ** 2 + imag[i] ** 2, 0) / 2);
    output += (0.75 * mid + 0.25 * side) / hz;
    input += 1 / hz;
  }
  return 10 * Math.log10(output / input);
}

test('stereo pink noise stays near bypass level across virtual speaker settings', () => {
  for (const options of [{}, { tc: 0 }, { tc: 100 }, { hd: 'kemar' }, { sa: 60 }, { rm: 100 }]) {
    const channels = trueStereoAssetChannels(designSpeakerVirtualizer(options, HRIR_DATA).payload);
    assert.ok(Math.abs(stereoLevelDb(channels, 48000)) < 0.1, JSON.stringify(options));
    assert.ok(Math.abs(stereoLevelDb(channels, 48000, 0.5)) < 0.6, JSON.stringify(options));
  }
});

test('all rates preserve direct-sound alignment, interaural time, stereo level and quiet edges', () => {
  const baseline = interauralDelays(trueStereoAssetChannels(design().payload));
  for (const sampleRate of SPEAKER_VIRTUALIZER_SAMPLE_RATES) {
    const { payload, taps } = design({ sampleRate });
    const header = new DataView(payload);
    assert.equal(header.getUint32(4, true), 4);
    assert.equal(header.getUint32(8, true), taps);
    assert.equal(header.getUint32(12, true), sampleRate);
    assert.equal(header.getUint32(16, true), IR_ASSET_TOPOLOGY.trueStereo);
    const channels = trueStereoAssetChannels(payload);
    const delays = interauralDelays(channels);
    for (const [ear, ipsilateral] of [[0, 0], [1, 3]]) {
      assert.equal(Math.round(findHrirOnset(channels[ipsilateral])), fdFor(sampleRate));
      assert.ok(Math.abs(delays[ear] * 48000 / sampleRate - baseline[ear]) < 0.8, `ITD at ${sampleRate} Hz`);
    }
    for (const channel of channels) {
      assert.ok(Math.abs(channel[0]) < 5e-6 && Math.abs(channel.at(-1)) < 5e-6);
    }
    assert.ok(Math.abs(stereoLevelDb(channels, sampleRate)) < 0.15, `level at ${sampleRate} Hz`);
  }
});

test('the room tail follows the decay time and the longest design is deterministic', () => {
  assert.equal(design({ rm: 0, rd: 500 }).taps, 1024);
  for (const rd of [100, 250, 500]) {
    const channels = trueStereoAssetChannels(design({ rm: 100, rd }).payload);
    const at = fraction => 1200 + Math.round(rd * 48 * fraction);
    const levelBetween = (first, last) => 10 * Math.log10(mean(channels.map(channel =>
      mean(channel.subarray(at(first), at(last)).map(value => value ** 2))
    )));
    const drop = levelBetween(0.3, 0.4) - levelBetween(0.8, 0.9);
    const estimatedDecay = 30 * rd / drop;
    assert.ok(Math.abs(estimatedDecay / rd - 1) < 0.05, `${rd} ms decay`);
  }
  const options = { sampleRate: 192000, tc: 100, rm: 100, rd: 500 };
  const longest = design(options);
  assert.equal(longest.taps, 131072);
  assert.deepEqual(longest.payload, design(options).payload);
  for (const channel of trueStereoAssetChannels(longest.payload)) {
    assert.ok(channel.every(value => Number.isFinite(value) && Math.abs(value) < 2));
  }
});
