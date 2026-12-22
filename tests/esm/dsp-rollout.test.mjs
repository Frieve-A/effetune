import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';

import {
  SHIPPED_ENABLED_TYPES,
  filterEnabledDspTypes,
  getDspRolloutConfig,
  getDspRuntimeFlags,
  isWasmDspEnabled
} from '../../js/audio/dsp-rollout.js';

test('runtime flags parse the support query control', () => {
  assert.deepEqual(getDspRuntimeFlags('?dsp=off'), { forceOff: true });
  assert.deepEqual(getDspRuntimeFlags({ search: '?dsp=on' }), { forceOff: false });
  assert.deepEqual(getDspRuntimeFlags('https://example.test/app?dsp=OFF'), { forceOff: true });
  assert.deepEqual(getDspRuntimeFlags(null), { forceOff: false });
});

test('user preference and support URL independently disable WASM DSP', () => {
  assert.equal(isWasmDspEnabled(true, ''), true);
  assert.equal(isWasmDspEnabled({ useWasmDsp: true }, ''), true);
  assert.equal(isWasmDspEnabled(false, ''), false);
  assert.equal(isWasmDspEnabled({ useWasmDsp: false }, ''), false);
  assert.equal(isWasmDspEnabled({ useWasmDsp: false, audioDriver: 'standard' }, ''), false);
  // Native drivers lock the setting, so a stored `false` must not apply.
  assert.equal(isWasmDspEnabled({ useWasmDsp: false, audioDriver: 'wasapi' }, ''), true);
  assert.equal(isWasmDspEnabled(true, '?dsp=off'), false);
});

test('rollout enables only shipped kernels with matching generated layouts', () => {
  const pack = () => new Float32Array(0);
  const meta = {
    kernels: [
      { name: 'VolumePlugin', hash: 10 },
      { name: 'MutePlugin', hash: 20 },
      { name: 'UnknownPlugin', hash: 30 },
      { name: 'VolumePlugin', hash: 10 },
      null
    ]
  };
  const paramPackers = new Map([
    ['VolumePlugin', { pack, hash: 10 }],
    ['MutePlugin', { pack, hash: 21 }],
    ['UnknownPlugin', { pack: null, hash: 30 }]
  ]);
  assert.deepEqual(filterEnabledDspTypes({
    meta,
    paramPackers,
    shippedTypes: ['VolumePlugin', 'MutePlugin', 'UnknownPlugin'],
    location: ''
  }), ['VolumePlugin']);
  assert.deepEqual(filterEnabledDspTypes({
    meta,
    paramPackers,
    shippedTypes: ['VolumePlugin'],
    location: '?dsp=off'
  }), []);
  assert.deepEqual(filterEnabledDspTypes({ meta: null, paramPackers }), []);
  assert.deepEqual(filterEnabledDspTypes({ meta, paramPackers: null }), []);
  assert.deepEqual(SHIPPED_ENABLED_TYPES, [
    'AnalogMeterPlugin',
    'ChromaSpiralPlugin',
    'LevelMeterPlugin',
    'NoteSpectrogramPlugin',
    'OscilloscopePlugin',
    'PitchMeterPlugin',
    'RhythmAnalyzerPlugin',
    'SpectrogramPlugin',
    'SpectrumAnalyzerPlugin',
    'StereoMeterPlugin',
    'TuningMeterPlugin',
    'BassManagementPlugin',
    'ChannelDividerPlugin',
    'DCOffsetPlugin',
    'FIRCrossoverPlugin',
    'MatrixPlugin',
    'MultiChannelPanelPlugin',
    'MutePlugin',
    'PolarityInversionPlugin',
    'StereoBalancePlugin',
    'VolumePlugin',
    'DelayPlugin',
    'TimeAlignmentPlugin',
    'AttackTonalBalancePlugin',
    'AutoLevelerPlugin',
    'BrickwallLimiterPlugin',
    'CompressorPlugin',
    'ExpanderPlugin',
    'GatePlugin',
    'MultibandCompressorPlugin',
    'MultibandExpanderPlugin',
    'MultibandTransientPlugin',
    'PowerAmpSagPlugin',
    'TransientShaperPlugin',
    'BandPassFilterPlugin',
    'CombFilterPlugin',
    'EarphoneCableSimPlugin',
    'FifteenBandGEQPlugin',
    'FifteenBandPEQPlugin',
    'FiveBandDynamicEQ',
    'FiveBandFIRPEQPlugin',
    'FiveBandPEQPlugin',
    'GroupDelayEqPlugin',
    'GroupDelayPEQPlugin',
    'HarmonicEQPlugin',
    'HeadphoneEQPlugin',
    'HiPassFilterPlugin',
    'LoPassFilterPlugin',
    'LoudnessEqualizerPlugin',
    'NarrowRangePlugin',
    'RoomEqPlugin',
    'TiltEQPlugin',
    'TonalBalanceEQPlugin',
    'ToneControlPlugin',
    'AMRadioSimulatorPlugin',
    'BitCrusherPlugin',
    'BluetoothSBCSimulatorPlugin',
    'CassetteArtifactsPlugin',
    'DigitalErrorEmulatorPlugin',
    'DSD64IMDSimulatorPlugin',
    'FMRadioSimulatorPlugin',
    'G726ADPCMSimulatorPlugin',
    'GSMFullRateSimulatorPlugin',
    'HumGeneratorPlugin',
    'MDSimulatorPlugin',
    'MP3CodecSimulatorPlugin',
    'NoiseBlenderPlugin',
    'SimpleJitterPlugin',
    'SWRadioSimulatorPlugin',
    'TapeArtifactsPlugin',
    'TVAudioSimulatorPlugin',
    'VinylArtifactsPlugin',
    'VinylSimulatorPlugin',
    'AutoFilterPlugin',
    'AutoPanPlugin',
    'ChorusPlugin',
    'DopplerDistortionPlugin',
    'FrequencyShifterPlugin',
    'JustIntonationPlugin',
    'ModeSwapPlugin',
    'PhaserPlugin',
    'PitchCorrectionPlugin',
    'PitchShifterPlugin',
    'PitchShifterHQPlugin',
    'RotarySpeakerPlugin',
    'SwingPlugin',
    'TremoloPlugin',
    'WowFlutterPlugin',
    'OscillatorPlugin',
    'SFZNotePlayerPlugin',
    'SoundFontPlayerPlugin',
    'SpeakerDistortionCorrectionPlugin',
    'AdaptivePredictionEffectPlugin',
    'HornResonatorPlugin',
    'HornResonatorPlusPlugin',
    'ModalResonatorPlugin',
    'ClickRemoverPlugin',
    'ClipRestorerPlugin',
    'HumRemoverPlugin',
    'NoiseReductionPlugin',
    'DattorroPlateReverbPlugin',
    'FDNReverbPlugin',
    'IRReverbPlugin',
    'RoomTuningReverbPlugin',
    'RSReverbPlugin',
    'BandwidthExtenderPlugin',
    'BassExtenderPlugin',
    'DynamicSaturationPlugin',
    'ExciterPlugin',
    'F0SaturationPlugin',
    'HardClippingPlugin',
    'HarmonicDistortionPlugin',
    'MultibandSaturationPlugin',
    'SaturationPlugin',
    'SubSynthPlugin',
    'TubeSimulatorPlugin',
    'CrossfeedFilterPlugin',
    'CrosstalkCancellationPlugin',
    'MSMatrixPlugin',
    'MultibandBalancePlugin',
    'PhaseSelectEqPlugin',
    'SpatialMapperPlugin',
    'SpeakerVirtualizerPlugin',
    'StereoBlendPlugin'
  ]);
  assert.equal(Object.isFrozen(SHIPPED_ENABLED_TYPES), true);
});

test('rollout config keeps runtime flags beside its enabled type list', () => {
  const pack = () => Float32Array.of(1);
  const config = getDspRolloutConfig({
    meta: { kernels: [{ name: 'VolumePlugin', hash: 4 }] },
    paramPackers: new Map([['VolumePlugin', { pack, hash: 4 }]]),
    shippedTypes: ['VolumePlugin'],
    location: ''
  });
  assert.deepEqual(config, {
    forceOff: false,
    enabledTypes: ['VolumePlugin']
  });
});

test('every shipped rollout entry exists in the committed artifact with a matching packer', () => {
  const meta = JSON.parse(fs.readFileSync(
    new URL('../../plugins/dsp/effetune-dsp.meta.json', import.meta.url),
    'utf8'
  ));
  assert.deepEqual(filterEnabledDspTypes({
    meta,
    paramPackers: DSP_PARAM_PACKERS,
    location: ''
  }), SHIPPED_ENABLED_TYPES);
});


test('SFZ Player is eligible under the default production rollout with shipped metadata and generated parameters', () => {
  const meta = JSON.parse(fs.readFileSync(new URL('../../plugins/dsp/effetune-dsp.meta.json', import.meta.url), 'utf8'));
  const config = getDspRolloutConfig({ meta, paramPackers: DSP_PARAM_PACKERS, preference: { useWasmDsp: true }, location: '' });
  assert.equal(config.forceOff, false);
  assert.ok(config.enabledTypes.includes('SoundFontPlayerPlugin'));
});
