import assert from 'node:assert/strict';
import test from 'node:test';

import { computeChannelAlignment, detectInvertedChannels } from '../../features/measurement/channel-alignment.js';
import { buildMultiChannelPanelClipboardPayload } from '../../features/measurement/ui/peq-clipboard.js';
import {
  maxRequiredChannelCount,
  nextRotationChannel,
  normalizeOutputChannelSelection,
  peqChannelTokenFor,
  resolveCheckboxToggle,
  selectionFromConfig
} from '../../features/measurement/audio-utils/channel-selection.js';
import {
  aggregateLevelWarnings,
  collectCalibrationIrCandidates,
  collectPointIrKeyIds,
  collectStoredIrKeyIds,
  getAnalysisCapabilities,
  listAnalysisRecords,
  mergeChannelRedoResult,
  recalculateAverages,
  resolveDisplayedChannelCurves,
  resolveDisplayedResponse,
  resolveCalibrationIrCandidate,
  resolveIrRecordKey,
  resolveIrRecordTarget,
  resolveAnalysisRecord,
  resolveSweepBand,
  resolveOutputSweepBands,
  resolveResponseSweepBand,
  visibleChannelCurves
} from '../../features/measurement/measurement-model.js';

test('analysis selects an explicit single record and preserves the last valid choice for averages', () => {
  const measurement = { outputChannel: 'multi', outputChannels: ['left', 'right'], points: [
    { pointId: 0, channels: [
      { channel: 'left', irId: 1, ir: { stored: true } },
      { channel: 'right', irId: 2, ir: { stored: true } }
    ] },
    { pointId: 3, channels: [
      { channel: 'left', irId: 4, ir: { stored: true } }, { channel: 'right' }
    ] }
  ] };
  const records = listAnalysisRecords(measurement);
  assert.deepEqual(records.map(record => record.irKey), [1, 2, 4]);
  assert.deepEqual(resolveAnalysisRecord(measurement), records[0]);
  assert.deepEqual(resolveAnalysisRecord(measurement, 'all', 'all', records[2]), records[2]);
  assert.deepEqual(resolveAnalysisRecord(measurement, 0, 'right', records[2]), records[1]);
  assert.equal(resolveAnalysisRecord(measurement, 1, 'right', records[2]), null);
  const combined = { outputChannel: 'all', points: [{ pointId: 0, ir: { stored: true } }] };
  assert.equal(listAnalysisRecords(combined)[0].combinedOutput, true);
  assert.equal(listAnalysisRecords({ ...combined, acquisitionMethod: 'wav' })[0].combinedOutput, false);
});

test('analysis capabilities depend on samples and valid harmonic evidence, not acquisition labels', () => {
  assert.deepEqual(getAnalysisCapabilities(null, [[100, 0]]), {
    frequency: true, impulse: false, distortion: false, waterfall: false
  });
  const record = { data: Float32Array.from([0, 1, 0]), sampleRate: 48000, onsetIndex: 1,
    acquisitionMethod: 'ess' };
  assert.deepEqual(getAnalysisCapabilities(record), {
    frequency: true, impulse: true, distortion: false, waterfall: true
  });
  assert.equal(getAnalysisCapabilities({ ...record, onsetIndex: 3 }).impulse, false);
  assert.equal(getAnalysisCapabilities({ ...record, data: Float32Array.of(NaN) }).impulse, false);
});

test('sweep bands preserve channel settings, clamp actual sample rate and resolve all outputs', () => {
  const config = { sweepBand: {
    mode: 'perChannel', common: { minFreq: 20, maxFreq: 20000 },
    perChannel: [
      { channel: 'left', minFreq: 30, maxFreq: 400 },
      { channel: '2', minFreq: 2000, maxFreq: 18000 }
    ]
  } };
  const original = structuredClone(config);
  assert.deepEqual(resolveSweepBand(config, 'left', 32000, 65536),
    { minFreq: 30, maxFreq: 400, bandLimited: true });
  assert.deepEqual(resolveSweepBand(config, '2', 32000, 65536),
    { minFreq: 2000, maxFreq: 15999, bandLimited: true });
  assert.deepEqual(resolveSweepBand(config, 'right', 32000, 65536),
    { minFreq: 20, maxFreq: 15999, bandLimited: true });
  assert.deepEqual(resolveSweepBand(config, 'all', 32000, 65536),
    { minFreq: 20, maxFreq: 15999, bandLimited: true });
  assert.equal(resolveOutputSweepBands(config, 32000, 65536).length, 16);
  assert.deepEqual(config, original);
  config.sweepBand.mode = 'common';
  assert.equal(resolveSweepBand(config, 'left', 48000, 1024).maxFreq, 20000);
  config.sweepBand.mode = 'off';
  assert.deepEqual(resolveSweepBand(config, 'left', 48000, 1024),
    { minFreq: 46.875, maxFreq: 23953.125, bandLimited: false });
});

test('per-channel averages align measured frequencies instead of combining different bands by index', () => {
  const measurement = {
    outputChannels: ['left', '2'],
    points: [{ channels: [
      { channel: 'left', frequencyResponse: [[100, 0], [400, 4]] },
      { channel: '2', frequencyResponse: [[200, 10], [400, 10], [800, 10]] }
    ] }]
  };
  recalculateAverages(measurement);
  assert.deepEqual(measurement.averageFrequencyResponse,
    [[100, 0], [200, 6], [400, 7], [800, 10]]);
  assert.deepEqual(resolveDisplayedResponse(measurement, 0, 'all').frequencyResponse,
    measurement.averageFrequencyResponse);
});

test('result sweep bands use only measured channels for the average and preserve single-channel limits', () => {
  const measurement = {
    outputChannel: 'multi', outputChannels: ['left', '2'], outputChannelCount: 4,
    sampleRate: 32000, sweepLength: 65536,
    sweepBand: {
      mode: 'perChannel', common: { minFreq: 20, maxFreq: 20000 },
      perChannel: [
        { channel: 'left', minFreq: 40, maxFreq: 400 },
        { channel: '2', minFreq: 1500, maxFreq: 1800 }
      ]
    }
  };
  assert.deepEqual(resolveResponseSweepBand(measurement),
    { minFreq: 40, maxFreq: 1800, bandLimited: true });
  assert.deepEqual(resolveResponseSweepBand(measurement, '2'),
    { minFreq: 1500, maxFreq: 1800, bandLimited: true });
  assert.deepEqual(resolveResponseSweepBand({ ...measurement, outputChannel: '2', outputChannels: ['2'] }),
    { minFreq: 1500, maxFreq: 1800, bandLimited: true });
  assert.deepEqual(resolveResponseSweepBand({ ...measurement, outputChannel: 'all', outputChannels: ['all'] }),
    { minFreq: 20, maxFreq: 15999, bandLimited: true });
  assert.deepEqual(resolveResponseSweepBand({ sampleRate: 48000, sweepMinFreq: 80, sweepMaxFreq: 800 }),
    { minFreq: 80, maxFreq: 800, bandLimited: true });
  assert.deepEqual(resolveResponseSweepBand({ ...measurement, sweepLength: 1024, sweepBand: { mode: 'off' } }),
    { minFreq: 31.25, maxFreq: 15968.75, bandLimited: false });
});

test('simultaneous stereo sweep bounds ignore settings for disconnected output channels', () => {
  const config = { outputChannelCount: 2, sweepBand: {
    mode: 'perChannel', common: { minFreq: 20, maxFreq: 20000 }, perChannel: [
      { channel: 'left', minFreq: 40, maxFreq: 200 },
      { channel: 'right', minFreq: 200, maxFreq: 400 }
    ]
  } };
  assert.deepEqual(resolveSweepBand(config, 'all', 48000, 131072),
    { minFreq: 40, maxFreq: 400, bandLimited: true });
  assert.deepEqual(resolveOutputSweepBands(config, 48000, 131072).map(band => band.channel),
    ['left', 'right']);
});

test('output selections normalize legacy, mixed, empty, and checkbox states', () => {
  assert.deepEqual(normalizeOutputChannelSelection('both'), ['all']);
  assert.deepEqual(normalizeOutputChannelSelection(['all', '4', 'left', '2']), ['left', '2', '4']);
  assert.deepEqual(normalizeOutputChannelSelection([]), ['all']);
  assert.throws(() => normalizeOutputChannelSelection('multi'));
  assert.deepEqual(selectionFromConfig({ outputChannel: 'multi', outputChannels: ['4', 'left'] }), ['left', '4']);
  assert.deepEqual(resolveCheckboxToggle(['left', '2'], 'all', true), ['all']);
  assert.deepEqual(resolveCheckboxToggle(['all'], 'right', true), ['right']);
  assert.deepEqual(resolveCheckboxToggle(['right'], 'right', false), ['all']);
  assert.deepEqual(resolveCheckboxToggle(['4'], 'left', true), ['left', '4']);
});

test('channel routing helpers preserve canonical order and mappings', () => {
  assert.equal(maxRequiredChannelCount(['left', 'right']), 2);
  assert.equal(maxRequiredChannelCount(['left', '2']), 4);
  assert.equal(maxRequiredChannelCount(['4', '7']), 8);
  assert.equal(maxRequiredChannelCount(['12', '15']), 16);
  assert.equal(nextRotationChannel(['left', '2', '4'], '2'), '4');
  assert.equal(nextRotationChannel(['left', '2', '4'], '4'), 'left');
  assert.equal(nextRotationChannel(['left', '2'], '7'), 'left');
  assert.deepEqual(['left', 'right', ...Array.from({ length: 14 }, (_, index) => String(index + 2))]
    .map(peqChannelTokenFor), ['L', 'R', ...Array.from({ length: 14 }, (_, index) => String(index + 3))]);
  assert.throws(() => peqChannelTokenFor('all'));
});

function multichannelMeasurement() {
  return {
    outputChannel: 'multi',
    outputChannels: ['left', '2'],
    points: [
      {
        pointId: 0,
        name: 'Front',
        channels: [
          { channel: 'left', frequencyResponse: [[100, 1], [1000, 3]], maxSignalLevel: -40,
            irId: 1, ir: { stored: true } },
          { channel: '2', frequencyResponse: [[100, 5], [1000, 7]], maxSignalLevel: -0.5,
            irId: 2, ir: { stored: true } }
        ]
      },
      {
        pointId: 3,
        channels: [
          { channel: 'left', frequencyResponse: [[100, 3], [1000, 5]], maxSignalLevel: -20 },
          { channel: '2', frequencyResponse: [[100, 7], [1000, 9]], maxSignalLevel: -10 }
        ]
      }
    ]
  };
}

test('averages and displayed responses preserve point and channel axes', () => {
  const measurement = multichannelMeasurement();
  recalculateAverages(measurement);
  assert.deepEqual(measurement.channelResponses, [
    { channel: 'left', averageFrequencyResponse: [[100, 2], [1000, 4]], maxSignalLevel: -30 },
    { channel: '2', averageFrequencyResponse: [[100, 6], [1000, 8]], maxSignalLevel: -5.25 }
  ]);
  assert.deepEqual(measurement.averageFrequencyResponse, [[100, 4], [1000, 6]]);
  assert.deepEqual(resolveDisplayedResponse(measurement, 'all', '2'), {
    frequencyResponse: [[100, 6], [1000, 8]], maxSignalLevel: -5.25
  });
  assert.deepEqual(resolveDisplayedResponse(measurement, 0, 'all'), {
    frequencyResponse: [[100, 3], [1000, 5]], maxSignalLevel: -20.25
  });
  const curves = resolveDisplayedChannelCurves(measurement, 0);
  assert.deepEqual(curves.map(curve => curve.channel), ['left', '2']);
  assert.deepEqual(visibleChannelCurves(curves, '2').map(curve => curve.channel), ['2']);
  assert.deepEqual(aggregateLevelWarnings(curves), { low: ['left'], high: ['2'] });
});

test('panel alignment averages relative arrivals across complete points and preserves unmeasured slots', () => {
  const measurement = recalculateAverages(multichannelMeasurement());
  const [front, back] = measurement.points;
  // Ch 1 arrives 288 samples earlier at the front and 97 samples later at the back.
  front.channels[0].ir = { sampleRate: 48000, trimStartSamples: -240, onsetIndex: 480 };
  front.channels[1].ir = { sampleRate: 48000, trimStartSamples: 0, onsetIndex: 528 };
  back.channels[0].ir = { sampleRate: 48000, trimStartSamples: 24097, onsetIndex: 480 };
  back.channels[1].ir = { sampleRate: 48000, trimStartSamples: 24000, onsetIndex: 480 };
  back.channels.reverse();
  measurement.points.push({ channels: [front.channels[0], { channel: '2' }] });
  const alignment = computeChannelAlignment(measurement);
  assert.equal(alignment.delayAvailable, true);
  assert.deepEqual(alignment.clamped, { volume: false, delay: false });
  assert.deepEqual(JSON.parse(buildMultiChannelPanelClipboardPayload(alignment)), [
    { nm: 'MultiChannel Panel', en: true, ch: 'A', v: [0, 0, -4], d: [1.99, 0, 0] }
  ]);
});

function storedImpulse(pointId, onsetIndex, gain) {
  const data = new Float32Array(512);
  data[onsetIndex] = gain;
  data[onsetIndex + 1] = gain / 2;
  data[onsetIndex + 160] = 10; // A stronger late reflection must not decide polarity.
  return { pointId, sampleRate: 48000, onsetIndex, data };
}

function broadbandResponse(db = 0) {
  return [[80, db], [500, db], [1000, db], [3000, db]];
}

test('panel polarity uses signed onset-aligned IRs and requires agreement across points', () => {
  const measurement = recalculateAverages(multichannelMeasurement());
  measurement.channelResponses[0].averageFrequencyResponse = broadbandResponse();
  measurement.channelResponses[1].averageFrequencyResponse = broadbandResponse(4);
  const [front, back] = measurement.points;
  const records = [storedImpulse(2, 200, -0.2), storedImpulse(1, 0, 1)];
  measurement.points = [front];
  const inverted = detectInvertedChannels(measurement, records);
  assert.deepEqual(inverted, ['2']);
  assert.deepEqual(JSON.parse(buildMultiChannelPanelClipboardPayload(computeChannelAlignment(measurement), inverted)), [
    { nm: 'MultiChannel Panel', en: true, ch: 'A', v: [0, 0, -4], p: [false, false, true] }
  ]);

  measurement.points.push(back);
  Object.assign(back.channels[0], { irId: 3, ir: { stored: true } });
  Object.assign(back.channels[1], { irId: 4, ir: { stored: true } });
  back.channels.reverse();
  records.push(storedImpulse(3, 70, -0.5));
  assert.deepEqual(detectInvertedChannels(measurement, records), []);
  records.push(storedImpulse(4, 11, 1));
  assert.deepEqual(detectInvertedChannels(measurement, records), ['2']);
  back.channels[0].recordingGaps = 'interrupted';
  assert.deepEqual(detectInvertedChannels(measurement, records), []);
  back.channels[0].recordingGaps = 'corrected';
  assert.deepEqual(detectInvertedChannels(measurement, records), ['2']);
  records[3] = storedImpulse(4, 11, -1);
  assert.deepEqual(detectInvertedChannels(measurement, records), []);
  records[3] = storedImpulse(4, 11, 1);
  records[3].data[30] = 5;
  assert.deepEqual(detectInvertedChannels(measurement, records), []);
});

test('ESS polarity uses the direct arrival even when a stronger echo sets the stored time reference', () => {
  const outputChannels = ['left', 'right'];
  const records = [100, 260].map((onsetIndex, pointId) => {
    const data = new Float32Array(512);
    data[100] = 0.2;
    if (pointId === 1) data[260] = -0.24;
    return { pointId, data, sampleRate: 48000, onsetIndex, acquisitionMethod: 'ess' };
  });
  const channels = records.map(({ pointId, sampleRate, onsetIndex }) => ({
    channel: outputChannels[pointId], irId: pointId, frequencyResponse: broadbandResponse(),
    ir: { stored: true, sampleRate, onsetIndex, trimStartSamples: 0 }
  }));
  const measurement = recalculateAverages({ outputChannels, points: [{ channels }] });
  assert.deepEqual(detectInvertedChannels(measurement, records), []);
  records[1].data = records[1].data.map(sample => -sample);
  assert.deepEqual(detectInvertedChannels(measurement, records), ['right']);
  assert.equal(computeChannelAlignment(measurement).channels[0].delayMs, 3.33);
});

test('panel polarity skips restricted sweeps, low-pass and narrow responses, and silent IRs', () => {
  const measurement = {
    outputChannels: ['left', 'right', '2', '3', '4', '5'],
    sweepBand: { mode: 'perChannel', perChannel: [{ channel: 'left', minFreq: 20, maxFreq: 120 }] },
    points: [{ channels: [] }]
  };
  const lowPass = [[80, 0], [500, -17.2], [1000, -28.3], [2000, -40.1], [4000, -52]];
  const narrow = [[80, -45], [500, -40], [1000, -30], [3000, 0]];
  const records = measurement.outputChannels.map((channel, i) => {
    measurement.points[0].channels.push({ channel, irId: i, ir: { stored: true },
      frequencyResponse: i === 1 ? lowPass : i === 2 ? narrow : broadbandResponse() });
    return storedImpulse(i, 8, [-1, -1, -1, 0, 1, -1][i]);
  });
  recalculateAverages(measurement);
  assert.deepEqual(detectInvertedChannels(measurement, records), ['5']);
});

test('an interrupted recording cannot serve as the polarity reference even with a saved IR', () => {
  const outputChannels = ['left', 'right', '2'];
  const channels = outputChannels.map((channel, irId) => ({
    channel, irId, ir: { stored: true }, frequencyResponse: broadbandResponse()
  }));
  channels[0].recordingGaps = 'interrupted';
  const measurement = recalculateAverages({ outputChannels, points: [{ channels }] });
  const records = [-1, 1, -1].map((gain, id) => storedImpulse(id, 8, gain));
  assert.deepEqual(detectInvertedChannels(measurement, records), ['2']);
});

test('panel levels use power over 80–16000 Hz for full range and the whole restricted subwoofer sweep', () => {
  const measurement = {
    outputChannels: ['left', 'right'],
    sweepBand: { mode: 'perChannel', perChannel: [{ channel: 'right', minFreq: 20, maxFreq: 120 }] },
    channelResponses: [
      { channel: 'left', averageFrequencyResponse: [[20, 30], [80, 0], [16000, 0], [20000, 30]] },
      { channel: 'right', averageFrequencyResponse: [[20, 0], [60, 0], [80, -10], [120, -10]] }
    ],
    points: [{ channels: [{ channel: 'left' }, { channel: 'right' }] }]
  };
  const alignment = computeChannelAlignment(measurement);
  assert.equal(alignment.delayAvailable, false);
  // The subwoofer's mean power is 0.55, or -2.6 dB.
  assert.deepEqual(JSON.parse(buildMultiChannelPanelClipboardPayload(alignment)), [
    { nm: 'MultiChannel Panel', en: true, v: [-2.6, 0] }
  ]);
});

test('panel alignment requires a shared timing reference and limits delay and attenuation', () => {
  const measurement = recalculateAverages(multichannelMeasurement());
  const [left, third] = measurement.points[0].channels;
  left.ir = { sampleRate: 48000, trimStartSamples: 0, onsetIndex: 0 };
  third.ir = { sampleRate: 48000, trimStartSamples: null, onsetIndex: 1500 };
  assert.equal(computeChannelAlignment(measurement).delayAvailable, false);
  third.ir.trimStartSamples = 0;
  measurement.channelResponses[0].averageFrequencyResponse = [[100, 30]];
  const alignment = computeChannelAlignment(measurement);
  assert.deepEqual(alignment.clamped, { volume: true, delay: true });
  assert.deepEqual(alignment.channels, [
    { channel: 'left', index: 0, volumeDb: -20, delayMs: 30 },
    { channel: '2', index: 2, volumeDb: 0, delayMs: 0 }
  ]);
});

test('IR key helpers distinguish stored export keys from deletion keys and round trip targets', () => {
  const measurement = multichannelMeasurement();
  measurement.points[0].channels[1].ir.stored = false;
  assert.deepEqual(collectStoredIrKeyIds(measurement.points[0]), [1]);
  assert.deepEqual(collectPointIrKeyIds(measurement.points[0]), [1, 2]);
  assert.deepEqual(resolveIrRecordKey(measurement, 'all', 'left'), {
    pointIndex: 0, channel: 'left', irKey: 1
  });
  assert.deepEqual(resolveIrRecordTarget(measurement, 1), { pointIndex: 0, channel: 'left' });
  assert.equal(resolveIrRecordTarget(measurement, 99), null);
});

test('calibration IR helpers preserve logical points while resolving channel IR keys', () => {
  const measurement = multichannelMeasurement();
  assert.deepEqual(collectCalibrationIrCandidates(measurement), [
    { pointIndex: 0, pointId: 0, channel: 'left', irKey: 1 },
    { pointIndex: 0, pointId: 0, channel: '2', irKey: 2 }
  ]);
  assert.deepEqual(resolveCalibrationIrCandidate(measurement, 0, '2'), {
    pointIndex: 0, pointId: 0, channel: '2', irKey: 2
  });
  assert.equal(resolveCalibrationIrCandidate(measurement, 0), null);
});

test('channel redo replaces only the selected channel and keeps IR IDs stable', () => {
  const measurement = multichannelMeasurement();
  const oldPoint = measurement.points[0];
  let allocations = 0;
  const result = mergeChannelRedoResult(oldPoint, [{ pointId: 1 }, { pointId: 2 }], 'left', {
    frequencyResponse: [[100, 9]],
    maxSignalLevel: -12,
    irValid: true,
    impulseResponse: new Float32Array([1, 0]),
    sampleRate: 48000,
    onsetIndex: 0,
    trimStartSamples: 512,
    outputTimeReference: 'audio-context',
    acquisitionMethod: 'ess',
    harmonicAnalysis: { quality: { valid: false, reasons: ['clipping'] } }
  }, () => { allocations += 1; return 99; });
  assert.equal(allocations, 0);
  assert.equal(result.point.channels[0].irId, 1);
  assert.equal(result.point.channels[1], oldPoint.channels[1]);
  assert.deepEqual(result.records.map(record => record.pointId).sort(), [1, 2]);
  assert.equal(result.records.find(record => record.pointId === 1).trimStartSamples, 512);
  assert.equal(result.records.find(record => record.pointId === 1).outputTimeReference, 'audio-context');
  assert.equal(result.records.find(record => record.pointId === 1).acquisitionMethod, 'ess');
  assert.deepEqual(result.records.find(record => record.pointId === 1).harmonicAnalysis,
    { quality: { valid: false, reasons: ['clipping'] } });
});

test('flat averages use defensive point-count semantics', () => {
  const measurement = { points: [
    { frequencyResponse: [[100, 1], [1000, 3]], maxSignalLevel: -10 },
    { frequencyResponse: [], maxSignalLevel: undefined },
    { frequencyResponse: [[100, 5], [1000, 7]], maxSignalLevel: -20 }
  ] };
  recalculateAverages(measurement);
  assert.deepEqual(measurement.averageFrequencyResponse, [[100, 3], [1000, 5]]);
  assert.equal(measurement.maxSignalLevel, -15);
  recalculateAverages({ points: [] });
});
