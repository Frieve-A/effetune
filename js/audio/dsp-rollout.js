export const SHIPPED_ENABLED_TYPES = Object.freeze([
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

function readSearch(locationOrSearch) {
    if (typeof locationOrSearch === 'string') {
        const question = locationOrSearch.indexOf('?');
        return question >= 0 ? locationOrSearch.slice(question) : locationOrSearch;
    }
    return typeof locationOrSearch?.search === 'string' ? locationOrSearch.search : '';
}

export function getDspRuntimeFlags(locationOrSearch = globalThis.location) {
    const params = new URLSearchParams(readSearch(locationOrSearch));
    return {
        forceOff: String(params.get('dsp') || '').toLowerCase() === 'off'
    };
}

// "Use WebAssembly audio processing" applies only to the Standard driver; the
// dialog locks it for native drivers, so a stored `false` must not apply there.
export function isWasmDspPreferenceOff(preference) {
    return preference?.useWasmDsp === false && (preference.audioDriver ?? 'standard') === 'standard';
}

export function isWasmDspEnabled(preference = true, locationOrSearch = globalThis.location) {
    const off = typeof preference === 'object' && preference !== null
        ? isWasmDspPreferenceOff(preference)
        : preference === false;
    return !off && !getDspRuntimeFlags(locationOrSearch).forceOff;
}

export function filterEnabledDspTypes({
    meta,
    paramPackers,
    preference = true,
    location = globalThis.location,
    shippedTypes = SHIPPED_ENABLED_TYPES
} = {}) {
    if (!isWasmDspEnabled(preference, location)) return [];
    if (!Array.isArray(meta?.kernels) || !(paramPackers instanceof Map)) return [];

    const shipped = new Set(shippedTypes || []);
    const enabled = [];
    const seen = new Set();
    for (const kernel of meta.kernels) {
        if (!kernel || typeof kernel.name !== 'string' || seen.has(kernel.name) || !shipped.has(kernel.name)) {
            continue;
        }
        const packer = paramPackers.get(kernel.name);
        if (!packer || typeof packer.pack !== 'function' || (packer.hash >>> 0) !== (kernel.hash >>> 0)) {
            continue;
        }
        seen.add(kernel.name);
        enabled.push(kernel.name);
    }
    return enabled;
}

export function getDspRolloutConfig(options = {}) {
    const flags = getDspRuntimeFlags(options.location);
    return {
        ...flags,
        enabledTypes: filterEnabledDspTypes(options)
    };
}
