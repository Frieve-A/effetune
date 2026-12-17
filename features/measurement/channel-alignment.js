import { detectOnset } from '../../js/utils/measurement-dsp/onset.js';
import { channelIndexOf } from './audio-utils/channel-selection.js';
import FFT from './audio-utils/fft.js';
import { resolveDisplayedResponse, resolveResponseSweepBand } from './measurement-model.js';

/**
 * Absolute onset of a stored impulse response, measured from the scheduled
 * playback frame. The trim offset can be negative when the trimmed data starts
 * before that frame. Without this anchor the onset cannot be compared across channels.
 * @returns {number|null} Onset in milliseconds, or null when unavailable
 */
export function absoluteOnsetMilliseconds(ir) {
    if (!Number.isFinite(ir?.sampleRate) || ir.sampleRate <= 0) return null;
    if (!Number.isSafeInteger(ir.onsetIndex) || ir.onsetIndex < 0) return null;
    if (!Number.isSafeInteger(ir.trimStartSamples)) return null;
    return (ir.trimStartSamples + ir.onsetIndex) * 1000 / ir.sampleRate;
}

function channelDelays({ outputChannels, points }) {
    const totals = outputChannels.map(() => 0);
    let count = 0;
    for (const point of points) {
        const arrivals = outputChannels.map(channel =>
            absoluteOnsetMilliseconds(point.channels?.find(entry => entry.channel === channel)?.ir));
        if (arrivals.includes(null)) continue;

        // Remove the shared playback and recording latency at each complete point.
        const latest = Math.max(...arrivals);
        arrivals.forEach((arrival, index) => { totals[index] += latest - arrival; });
        count++;
    }
    if (!count) return null;

    // The last channel to arrive can differ between points.
    const minimum = Math.min(...totals);
    return totals.map(total => (total - minimum) / count);
}

const POLARITY_LOW_HZ = 500;
const POLARITY_HIGH_HZ = 4000;

function hasMidrange(measurement, channel) {
    const band = resolveResponseSweepBand(measurement, channel);
    if (band.minFreq > POLARITY_LOW_HZ || band.maxFreq < POLARITY_HIGH_HZ) return false;

    // Require a usable response in each octave, even when the sweep itself was full range.
    const { frequencyResponse } = resolveDisplayedResponse(measurement, 'all', channel);
    let peak = -Infinity;
    const octaves = [-Infinity, -Infinity, -Infinity];
    for (const [frequency, db] of frequencyResponse) {
        if (frequency < band.minFreq || frequency > band.maxFreq) continue;
        peak = Math.max(peak, db);
        if (frequency < POLARITY_LOW_HZ || frequency > POLARITY_HIGH_HZ) continue;
        const octave = frequency < 1000 ? 0 : frequency < 2000 ? 1 : 2;
        octaves[octave] = Math.max(octaves[octave], db);
    }
    return Number.isFinite(peak) && octaves.every(level => level >= peak - 20);
}

function directSound(record) {
    if (!record) return null;
    const { data, sampleRate, onsetIndex } = record;
    const length = Math.round(sampleRate * 0.002);
    if (!(data instanceof Float32Array) || !Number.isFinite(sampleRate) || sampleRate <= 2 * POLARITY_HIGH_HZ ||
        !Number.isSafeInteger(onsetIndex) || onsetIndex < 0 || onsetIndex + length > data.length) return null;

    // ESS stores the strongest peak, which can be a reflection. Search the retained
    // lead-in for the direct arrival without changing the delay reference.
    const start = record.acquisitionMethod === 'ess'
        ? detectOnset(data.subarray(0, onsetIndex + 1), sampleRate) : onsetIndex;
    const samples = data.slice(start, start + length);
    // Taper the second millisecond to suppress reflections.
    for (let i = Math.ceil(length / 2); i < length; i++) {
        samples[i] *= 0.5 - 0.5 * Math.cos(2 * Math.PI * i / length);
    }
    const fft = new FFT(2 ** Math.ceil(Math.log2(length)));
    const { real, imag } = fft.realTransform(samples);
    const components = [];
    let power = 0;
    const binHz = sampleRate / fft.size;
    for (let k = Math.ceil(POLARITY_LOW_HZ / binHz); k <= POLARITY_HIGH_HZ / binHz; k++) {
        components.push(real[k], imag[k]);
        power += real[k] ** 2 + imag[k] ** 2;
    }
    if (!(power > 0)) return null;
    return { sampleRate, components, power };
}

function oppositePolarity(sound, reference) {
    if (sound.sampleRate !== reference.sampleRate) return false;
    // Normalized zero-lag correlation over the shared band, retaining complex phase.
    let dot = 0;
    for (let i = 0; i < sound.components.length; i++) dot += sound.components[i] * reference.components[i];
    return dot / Math.sqrt(sound.power * reference.power) <= -0.8;
}

export function detectInvertedChannels(measurement, records) {
    if (!records.length) return [];
    const byId = new Map(records.map(record => [record.pointId, record]));
    const inverted = [];
    let reference;
    for (const channel of measurement.outputChannels) {
        if (!hasMidrange(measurement, channel)) continue;
        const sounds = measurement.points.map(point => {
            const entry = point.channels?.find(item => item.channel === channel);
            if (!entry?.ir?.stored || entry.recordingGaps === 'interrupted') return null;
            return directSound(byId.get(entry.irId));
        });
        if (!sounds.length || sounds.includes(null)) continue;
        if (!reference) reference = sounds;
        else if (sounds.every((sound, i) => oppositePolarity(sound, reference[i]))) inverted.push(channel);
    }
    return inverted;
}

function channelLevelDb(measurement, channel, defaultBand) {
    const band = resolveResponseSweepBand(measurement, channel);
    const low = Math.max(80, band.minFreq);
    const high = Math.min(16000, band.maxFreq);
    // A deliberately restricted sweep (e.g. a subwoofer) defines its own useful range.
    const useSweep = band.minFreq > defaultBand.minFreq || band.maxFreq < defaultBand.maxFreq || low > high;
    const minFreq = useSweep ? band.minFreq : low;
    const maxFreq = useSweep ? band.maxFreq : high;
    const { frequencyResponse } = resolveDisplayedResponse(measurement, 'all', channel);
    let power = 0;
    let count = 0;
    for (const [frequency, db] of frequencyResponse) {
        if (frequency < minFreq || frequency > maxFreq) continue;
        power += 10 ** (db / 10);
        count++;
    }
    const levelDb = 10 * Math.log10(power / count);
    if (!Number.isFinite(levelDb)) throw new Error(`No usable response for channel ${channel}`);
    return levelDb;
}

export function computeChannelAlignment(measurement) {
    const { outputChannels, sampleRate, acquisitionMethod } = measurement;
    const defaultBand = resolveResponseSweepBand({ sampleRate, acquisitionMethod });
    const levels = outputChannels.map(channel => channelLevelDb(measurement, channel, defaultBand));
    const quietest = Math.min(...levels);
    const delays = channelDelays(measurement);
    const clamped = { volume: false, delay: false };
    const channels = outputChannels.map((channel, i) => {
        const volume = quietest - levels[i];
        const delay = delays?.[i] ?? 0;
        if (volume < -20) clamped.volume = true;
        if (delay > 30) clamped.delay = true;
        return {
            channel,
            index: channelIndexOf(channel),
            volumeDb: Math.round(Math.max(-20, volume) * 10) / 10,
            delayMs: Math.round(Math.min(30, delay) * 100) / 100
        };
    });
    return { channels, delayAvailable: delays !== null, clamped };
}
