import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { HRIR_DATA } from '../../js/speaker-virtualizer/hrir-data.generated.js';
import { MULTICHANNEL_HRIR_DATA } from '../../js/speaker-virtualizer/hrir-multichannel-data.generated.js';
import { SPEAKER_VIRTUALIZER_LAYOUTS, layoutSpeakerDirection } from '../../js/speaker-virtualizer/layouts.js';
import { fdFor, SPEAKER_VIRTUALIZER_SAMPLE_RATES } from '../../js/speaker-virtualizer/config.js';
import {
  decodeSpeakerVirtualizerHead, designSpeakerVirtualizer, findHrirOnset
} from '../../js/speaker-virtualizer/design-core.js';
import { IR_ASSET_TOPOLOGY, packSpeakerVirtualizerAsset, speakerVirtualizerAssetFrames } from '../../js/ir-library/ir-asset-payload.js';
import FFT from '../../js/utils/measurement-dsp/fft.js';
import { smoothFrequencyResponse } from '../../js/utils/measurement-dsp/smoothing.js';
import { trueStereoAssetChannels } from '../helpers/fir-plugin-test-utils.mjs';

test('the original stereo designs remain byte-identical', () => {
  const baselines = [
    [{}, '72a313a1bf2e4c05ee9c7d0083aba1b4d054607dde94ab36d7d60c04a82be708'],
    [{ hd: 's18', sa: 60, hs: 112, tc: 39, rm: 75, rd: 340 }, '8caf76b80e2d9ac765a137664cd5104eb66139f6b6a9127980aacebb5f85055c'],
    [{ sampleRate: 44100, rm: 100 }, 'e2361af45eaf8250a9af72851501c4f6be231ff66d1cd655e9ec11ca4063e620'],
    [{ sampleRate: 96000, sa: 40, rm: 0 }, '027fe4ccdb852917dc1cea3d7fe522dd450437da87b14d937f2ff3f0464b9271'],
    [{ sampleRate: 192000, rm: 100, tc: 100, rd: 500 }, '5093624f5264f2442de6fb30e2096328c546c0b5b69cfd99c5ad805711428c03']
  ];
  for (const [options, expected] of baselines) {
    const { payload } = designSpeakerVirtualizer({ ...options, ly: '2.0' }, HRIR_DATA);
    assert.equal(createHash('sha256').update(new Uint8Array(payload)).digest('hex'), expected);
  }
});

function matrixChannels(payload) {
  const header = new DataView(payload);
  const count = header.getUint32(4, true);
  const taps = header.getUint32(8, true);
  const pathCount = header.getUint32(20, true);
  return {
    paths: Array.from({ length: pathCount }, (_, i) => Array.from({ length: 3 }, (_, field) =>
      header.getUint32(32 + i * 12 + field * 4, true))),
    channels: Array.from({ length: count }, (_, i) => new Float32Array(payload, 32 + pathCount * 12 + i * taps * 4, taps))
  };
}

const designMulti = options => designSpeakerVirtualizer(options, HRIR_DATA, MULTICHANNEL_HRIR_DATA);

test('every layout routes its speakers to both ears and preserves the original front pair at Room 0', () => {
  assert.equal(MULTICHANNEL_HRIR_DATA.directions.length, 31);
  assert.equal(MULTICHANNEL_HRIR_DATA.heads.length, HRIR_DATA.heads.length);
  for (const sampleRate of SPEAKER_VIRTUALIZER_SAMPLE_RATES) {
    const stereo = trueStereoAssetChannels(designSpeakerVirtualizer({ sampleRate }, HRIR_DATA).payload);
    for (const [ly, layout] of Object.entries(SPEAKER_VIRTUALIZER_LAYOUTS).slice(1)) {
      const design = designMulti({ ly, sampleRate });
      const { channels, paths } = matrixChannels(design.payload);
      const inputs = layout.map((speaker, index) => speaker === 'LFE' ? -1 : index).filter(index => index !== -1);
      const speakers = inputs.length;
      assert.deepEqual(paths, inputs.flatMap((input, index) => [[input, 0, index], [input, 1, index + speakers]]), ly);
      assert.equal(channels.length, speakers * 2);
      assert.equal(design.tailPayload, null);
      assert.deepEqual([channels[0], channels[speakers], channels[1], channels[speakers + 1]], stereo, `${ly} ${sampleRate}`);
      assert.ok(channels.every(channel => channel.every(Number.isFinite)));
      const centerGain = [channels[2], channels[speakers + 2]].reduce((sum, channel) =>
        sum + Math.abs(channel.reduce((dc, value) => dc + value, 0)), 0) / 2;
      assert.ok(Math.abs(design.lfeGain - centerGain) < 1e-6);
    }
  }
});

test('surround, rear and height angles independently change their corresponding measured directions', () => {
  const options = { ly: '7.1.6', rm: 0 };
  const { channels: baseline } = matrixChannels(designMulti(options).payload);
  for (const [key, value, prefix] of [['su', 120, 's'], ['ra', 150, 'b'], ['ha', 60, 't']]) {
    const { channels } = matrixChannels(designMulti({ ...options, [key]: value }).payload);
    const speakers = SPEAKER_VIRTUALIZER_LAYOUTS[options.ly].filter(speaker => speaker !== 'LFE');
    for (const [index, speaker] of speakers.entries()) {
      const affected = speaker.slice(1).startsWith(prefix);
      for (const channelIndex of [index, index + speakers.length]) {
        if (affected) assert.notDeepEqual(channels[channelIndex], baseline[channelIndex], speaker);
        else assert.deepEqual(channels[channelIndex], baseline[channelIndex], speaker);
      }
    }
  }
});

test('multichannel horizontal and elevated responses retain their measured interaural cues', () => {
  const ly = '9.1.6';
  const speakers = SPEAKER_VIRTUALIZER_LAYOUTS[ly].filter(speaker => speaker !== 'LFE');
  for (const hd of ['ku100', 's18']) {
    const front = decodeSpeakerVirtualizerHead(HRIR_DATA, hd);
    const head = MULTICHANNEL_HRIR_DATA.heads.find(entry => entry.id === hd);
    const raw = Buffer.from(head.samples, 'base64');
    const measured = (angle, height) => {
      if (height === 0 && front.has(Math.abs(angle))) {
        return front.get(Math.abs(angle)).slice(angle >= 0 ? 0 : 2, angle >= 0 ? 2 : 4);
      }
      const direction = MULTICHANNEL_HRIR_DATA.directions.findIndex(([azimuth, elevation]) => azimuth === angle && elevation === height);
      assert.ok(direction >= 0);
      return [0, 1].map(ear => Float64Array.from({ length: 256 }, (_, tap) =>
        raw.readInt16LE(((direction * 2 + ear) * 256 + tap) * 2) * head.scale));
    };
    for (const [su, ra, ha] of [[90, 120, 30], [100, 135, 45], [110, 150, 60], [120, 135, 45]]) {
      const config = { ly, hd, sa: 30, su, ra, ha, hs: 100, tc: 0, rm: 0 };
      const { channels } = matrixChannels(designMulti(config).payload);
      for (const [index, speaker] of speakers.entries()) {
        const rawResponse = measured(...layoutSpeakerDirection(speaker, config));
        const designed = [channels[index], channels[index + speakers.length]];
        const delay = pair => findHrirOnset(pair[1]) - findHrirOnset(pair[0]);
        assert.ok(Math.abs(delay(designed) - (speaker === 'C' ? 0 : delay(rawResponse))) < 0.8, `${hd} ${speaker}`);
        const rawSpectra = rawResponse.map(response => fft.realTransform(response));
        const designedSpectra = designed.map(response => fft.realTransform(response));
        for (let frequency = 315; frequency <= 20000; frequency *= octave ** 2) {
          const ratio = spectra => powerInBand(spectra[0], frequency) / powerInBand(spectra[1], frequency);
          assert.ok(Math.abs(10 * Math.log10(ratio(rawSpectra) / ratio(designedSpectra))) < 0.02, `${hd} ${speaker} ${frequency.toFixed(0)} Hz`);
        }
      }
    }
  }
});

test('the shared late reverberation preserves stereo decay and interaural correlation', () => {
  const options = { rm: 100, rd: 500, sampleRate: 96000 };
  const stereo = trueStereoAssetChannels(designSpeakerVirtualizer(options, HRIR_DATA).payload);
  const multi = designMulti({ ...options, ly: '9.1.6' });
  assert.equal(multi.taps, 4096);
  const tail = trueStereoAssetChannels(multi.tailPayload);
  assert.equal(multi.tailTaps, stereo[0].length);
  assert.equal(speakerVirtualizerAssetFrames(packSpeakerVirtualizerAsset(multi.payload, multi.tailPayload)), multi.tailTaps);
  assert.equal(speakerVirtualizerAssetFrames(packSpeakerVirtualizerAsset(multi.payload)), multi.taps);
  assert.equal(speakerVirtualizerAssetFrames(designSpeakerVirtualizer(options, HRIR_DATA).payload), multi.tailTaps);
  // At late times the same diffuse-tail envelopes and ear relationships are used.
  for (const [index, channel] of tail.entries()) {
    const middle = 12000;
    const scale = channel[middle] / stereo[index][middle];
    for (let i = middle; i < 40000; i += 53) {
      assert.ok(Math.abs(channel[i] - stereo[index][i] * scale) < 2e-7);
    }
  }
});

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
