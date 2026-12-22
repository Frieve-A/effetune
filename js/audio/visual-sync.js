import '../../plugins/multires-spectrum.js';
export const SpectrumTapContract = globalThis.SpectrumTapContract;

// Deterministic capture age and staged-analysis completion bounds, in context frames.
export const VISUAL_SYNC_MAX_OUTPUT_DELAY_SECONDS = 0.5;
// Entries held per stream; the total grows with the number of synced streams.
export const VISUAL_SYNC_QUEUE_LIMIT = 256;
export const isVisualSyncEnabled = config => config?.visualSync === true;

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const bounded = (value, fallback, low, high) => clamp(Number.isFinite(value) ? value : fallback, low, high);
const zero = () => 0;
let noteWindowRate = 0;
let noteWindowFrames = 0;
const noteWindowAge = rate => {
    if (rate === noteWindowRate) return noteWindowFrames;
    const size = Math.round(rate * 16384 / 48000);
    const fall = Math.round(rate * 0.02);
    const rise = size - fall;
    let energy = 0;
    let age = 0;
    // The energy centroid anchors the asymmetric long window without label-timing assumptions.
    for (let i = 0; i < size; i++) {
        const weight = i < rise
            ? 0.5 * (1 - Math.cos(Math.PI * (i + 0.5) / rise))
            : 0.5 * (1 + Math.cos(Math.PI * (i - rise + 0.5) / fall));
        const power = weight * weight;
        energy += power;
        age += (size - i) * power;
    }
    noteWindowRate = rate;
    noteWindowFrames = age / energy;
    return noteWindowFrames;
};
const rule = (generationFrames = zero, tap = 'output') => Object.freeze({ synced: true, generationFrames, tap });
const fftSize = params => 2 ** Math.round(bounded(params.pt, 12, 8, 14));
function spectrumAge(params, sampleRate, execution, rateLimited) {
    const size = fftSize(params);
    const hop = rateLimited ? Math.max(size / 2, Math.ceil(sampleRate / 30)) : size / 2;
    // HQ centres both windows on the fourfold decimated long window (97-tap FIR, 48-frame delay).
    if (params.sc === 'log-hq') return size * 2 + 48 + Math.floor(hop / 16) * 16;
    const completion = execution === 'wasm' ? clamp(Math.floor(hop / 16), 1, 512) * 16 : 0;
    return size / 2 + completion;
}
function phaseSelectAge(params, sampleRate, execution) {
    if (execution !== 'wasm') return 0;
    const rounded = Math.round(sampleRate);
    let size;
    if (Math.abs(sampleRate - rounded) <= 0.01) {
        if (rounded === 44100 || rounded === 48000) size = 4096;
        else if (rounded === 88200 || rounded === 96000) size = 8192;
        else if (rounded === 176400 || rounded === 192000) size = 16384;
    }
    if (!size) {
        size = 2048;
        const requested = Math.ceil(sampleRate * 0.085);
        while (size < 32768 && size < requested) size *= 2;
    }
    // The input window completes its staged analysis during the following quarter-window hop.
    return size / 2 + size / 4;
}
const rules = {
    // Only windowed readings are aligned; VU, PPM, and peak ballistics are the meter definition.
    AnalogMeterPlugin: rule((p, rate) => {
        if (p.md === 'RMS' || (p.md === 'Custom' && p.de === 'RMS')) {
            return Math.ceil(rate * bounded(p.it, 0.3, 0.05, 3)) / 2;
        }
        if (p.md === 'Loudness') return Math.ceil(rate * (p.ln === 1 ? 3 : 0.4)) / 2;
        return 0;
    }),
    ChromaSpiralPlugin: rule((p, rate, execution) => {
        let pt = 8;
        while (pt < 14 && rate / (4 * (1 << pt)) > 1.5) pt++;
        return spectrumAge({ pt, sc: 'log-hq' }, rate, execution, true);
    }),
    LevelMeterPlugin: rule(),
    SoundFontPlayerPlugin: rule(),
    SFZNotePlayerPlugin: rule((p, rate) => -Math.max(0, bounded(p.tm, 0, -100, 100)) * rate / 1000),
    PhaseSelectEqPlugin: rule(phaseSelectAge, 'input'),
    SpectrumAnalyzerPlugin: rule((p, rate, execution) => spectrumAge(p, rate, execution, true)),
    SpectrogramPlugin: rule((p, rate, execution) => spectrumAge(p, rate, execution, false)),
    NoteSpectrogramPlugin: rule((p, rate) =>
        noteWindowAge(rate) +
        Math.floor(clamp(Math.round(rate * 0.02), 16, 8192) / 16) * 16),
    PitchMeterPlugin: rule((p, rate) => {
        const frequency = bounded(p.rf, 440, 400, 480) * 2 ** ((Math.round(bounded(p.mn, 36, 21, 108)) - 69) / 12);
        return Math.ceil(Math.max(3.1 * rate / frequency + 4, rate * 0.015)) / 2 +
            clamp(Math.round(rate * 0.01 / 16) * 16, 16, 8192);
    }),
    // Half the onset STFT window plus the staged hop and the one-frame peak look-ahead.
    RhythmAnalyzerPlugin: rule((p, rate) => {
        // Reserve six future frames, peak confirmation and the maximum instance scheduling phase.
        // Each telemetry frame reports its actual phase-inclusive age for delivery alignment.
        if (p.dm === 'drums') return 0.07775 * rate + (rate === 44100 ? 0 : 191);
        const pow2 = (value, low, high) => 2 ** Math.round(Math.log2(clamp(value, low, high)));
        const hop = pow2(0.00267 * rate, 8, 4096);
        return Math.max(pow2(0.0213 * rate, 64, 32768), 4 * hop) / 2 + 2 * hop;
    }),
    OscilloscopePlugin: rule((p, rate) => {
        const samples = Math.max(1, Math.floor(rate * bounded(p.dt, 0.01, 0.001, 10)));
        // Rolling envelopes follow the right edge, buffered by two 60 Hz telemetry periods.
        return p.tm === 'Off' && samples > 2048 ? rate / 30 : samples / 2;
    }),
    StereoMeterPlugin: rule((p, rate) => Math.ceil(rate * bounded(p.wt, 0.1, 0.01, 1)) / 2),
    // Half the FFT window plus the hop over which the analysis stages are spread.
    TuningMeterPlugin: rule((p, rate) => rate * (0.17 + 0.085)),
    spectrumOverlay: rule((params, rate) => {
        const timing = SpectrumTapContract.profile(params?.quality, rate);
        return timing.windowAgeFrames + timing.completionFrames;
    })
};
for (const name of [
    'CompressorPlugin', 'GatePlugin', 'ExpanderPlugin', 'BrickwallLimiterPlugin',
    'MultibandCompressorPlugin', 'MultibandExpanderPlugin', 'MultibandTransientPlugin',
    'TransientShaperPlugin', 'AutoLevelerPlugin', 'PowerAmpSagPlugin', 'FiveBandDynamicEQ',
    'VinylSimulatorPlugin', 'FMRadioSimulatorPlugin', 'AMRadioSimulatorPlugin',
    'SWRadioSimulatorPlugin', 'TVAudioSimulatorPlugin', 'DSD64IMDSimulatorPlugin',
    'TubeSimulatorPlugin', 'HumRemoverPlugin', 'ClipRestorerPlugin', 'ClickRemoverPlugin',
    'MatrixPlugin', 'ChannelDividerPlugin', 'MultiChannelPanelPlugin', 'FIRCrossoverPlugin'
]) rules[name] = rule();
export const VISUAL_SYNC_RULES = Object.freeze(rules);

export function requiredOutputDelayFrames({ targets, taps, dbtFrames = 0, deviceLatencyFrames = 0, maxFrames }) {
    let required = 0;
    for (const target of targets) {
        const tap = taps?.[target.id];
        if (target.enabled === false || !tap) continue;
        const definition = VISUAL_SYNC_RULES[target.ruleKey];
        if (!definition?.synced) continue;
        required = Math.max(required, target.generationFrames - (tap[definition.tap] || 0) - dbtFrames - deviceLatencyFrames);
    }
    return Math.ceil(clamp(required, 0, maxFrames));
}

// Keep every deadline in milliseconds on the AudioContext sample timeline.
export function audibleFrameTime({ endFrame, generationFrames = 0, tapFrames = 0,
    outputDelayFrames = 0, sampleRate }) {
    return (endFrame - generationFrames + tapFrames + outputDelayFrames) / sampleRate * 1000;
}

export function audibleContextTime({ outputTimestamp, currentTime, outputLatency, baseLatency, performanceTime }) {
    if (outputTimestamp && Number.isFinite(outputTimestamp.contextTime) &&
        Number.isFinite(outputTimestamp.performanceTime) && outputTimestamp.performanceTime > 0) {
        return outputTimestamp.contextTime * 1000 + performanceTime - outputTimestamp.performanceTime;
    }
    return (currentTime - (outputLatency || baseLatency || 0)) * 1000;
}

export const audiblePlaybackPosition = ({ position, latencySeconds = 0, playbackSpeed = 1 }) =>
    position - latencySeconds * playbackSpeed;

// Frees room for one more entry of a stream in a due-sorted queue by dropping that
// stream's earliest entry once it holds `limit` entries. A shared limit would let
// many streams evict every entry before its deadline. Returns whether one dropped.
export function dropVisualSyncOverflow(queue, sameStream, limit = VISUAL_SYNC_QUEUE_LIMIT) {
    let first = -1;
    let count = 0;
    for (let i = 0; i < queue.length; i++) {
        if (!sameStream(queue[i])) continue;
        if (first < 0) first = i;
        count++;
    }
    if (count < limit) return false;
    queue.splice(first, 1);
    return true;
}

// These payloads record capture-end time on the worklet processing timeline.
export function telemetryCaptureTiming(frame, contextFrameOffset, hostSampleRate) {
    if (!Number.isFinite(contextFrameOffset)) return null;
    // Rhythm's public sample rate describes band analysis, which may differ from the host.
    // Its drum age includes the instance scheduling phase without shifting accepted hit times.
    if (frame?.frameType === 28 && frame.formatVersion === 5 && frame.payload?.byteLength === 2024 &&
        frame.payload.getUint32(1496, true) === 1) {
        const time = frame.payload.getFloat32(16, true);
        const age = frame.payload.getFloat32(1504, true);
        // A reset can publish an empty snapshot before another block establishes its source time.
        if (!Number.isFinite(hostSampleRate) || hostSampleRate <= 0 || !Number.isFinite(time) || time <= 0 ||
            !Number.isFinite(age) || age < 0) return null;
        return { endFrame: time * hostSampleRate + contextFrameOffset, generationFrames: age * hostSampleRate };
    }
    // Note Spectrogram telemetry v6 (see plugins/analyzer/note_spectrogram.js).
    const note = frame?.frameType === 24 && frame.formatVersion === 6 && frame.payload?.byteLength === 9192;
    const spectrogram = frame?.frameType === 5 && frame.formatVersion === 1 && frame.payload?.byteLength === 268;
    if (!note && !spectrogram) return null;
    const sampleRate = frame.payload.getFloat32(0, true);
    const time = frame.payload.getFloat32(4, true);
    if (!Number.isFinite(sampleRate) || sampleRate <= 0 || !Number.isFinite(time)) return null;
    return { endFrame: time * sampleRate + contextFrameOffset,
        generationFrames: note ? noteWindowAge(sampleRate) : 2 ** frame.payload.getUint16(10, true) / 2 };
}
