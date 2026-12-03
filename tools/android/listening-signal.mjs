import { PILOTS, RATE } from './listening-wav.mjs';
export { PILOTS, RATE, readPcmWav, generateWavs } from './listening-wav.mjs';

export const WINDOW = RATE / 50;
export const HOP = RATE / 200;
const codeFrequencies = Array.from({ length: 64 }, (_, k) => (k < 32 ? 2100 : 4200) + 50 * (k % 32));
const tables = new Map();

// A 20 ms rectangular window resolves all 50 Hz-spaced code bins exactly.
// Both the pilot and one-second measurements use these same periodic bases.
function bases(sampleRate) {
    if (!tables.has(sampleRate)) {
        const period = sampleRate / 50;
        if (!Number.isInteger(period) || sampleRate < 12000 || sampleRate > 384000) throw new Error('Unsupported recording rate.');
        const basis = frequency => {
            const cos = new Float64Array(period), sin = new Float64Array(period);
            for (let n = 0; n < period; n++) {
                const phase = 2 * Math.PI * frequency * n / sampleRate;
                cos[n] = Math.cos(phase);
                sin[n] = Math.sin(phase);
            }
            return { cos, sin };
        };
        tables.set(sampleRate, { pilots: PILOTS.map(basis), code: codeFrequencies.map(basis) });
    }
    return tables.get(sampleRate);
}

function contains(samples, first, end) {
    return samples && Number.isSafeInteger(first) && Number.isSafeInteger(end)
        && first >= 0 && first < end && end <= samples.length;
}

export function hasClip(samples, first = 0, end = samples.length) {
    for (let n = first; n < end; n++) {
        if (!(samples[n] > -1 && samples[n] < 1)) return true;
    }
    return false;
}

// Return extrema over *every* integer start from first to last, including starts
// between 5 ms analysis hops. Sliding the window adds the sample difference in
// its original complex phase because the window is a whole number of periods.
function spectrum(samples, first, last, length, tones, minimum = false) {
    const amplitudes = new Float64Array(tones.length);
    for (let k = 0; k < tones.length; k++) {
        const { sin, cos } = tones[k];
        let re = 0, im = 0;
        for (let base = first; base < first + length; base += cos.length) {
            for (let phase = 0; phase < cos.length; phase++) {
                const value = samples[base + phase];
                re += value * cos[phase];
                im += value * sin[phase];
            }
        }
        let extreme = re * re + im * im, phase = 0;
        for (let at = first; at < last; at++) {
            const delta = samples[at + length] - samples[at];
            re += delta * cos[phase];
            im += delta * sin[phase];
            if (++phase === cos.length) phase = 0;
            const power = re * re + im * im;
            extreme = minimum ? Math.min(extreme, power) : Math.max(extreme, power);
        }
        amplitudes[k] = 2 * Math.sqrt(extreme) / length;
    }
    return amplitudes;
}

export function pilotPair(samples, frame, length = WINDOW, sampleRate = RATE) {
    if (!contains(samples, frame, frame + length) || length % (sampleRate / 50) !== 0) return null;
    return Array.from(spectrum(samples, frame, frame, length, bases(sampleRate).pilots));
}

export function clockSpectrum(samples, frame, sampleRate = RATE) {
    const length = sampleRate / 50;
    if (!contains(samples, frame, frame + length)) return null;
    return spectrum(samples, frame, frame, length, bases(sampleRate).code);
}

function digit(measured, background, offset, minimum) {
    let winner = 0, highest = 0, runnerUp = 0;
    const supported = [];
    const upper = new Float64Array(32);
    for (let k = 0; k < 32; k++) {
        const a = measured[offset + k], b = background[offset + k];
        const lower = Math.max(0, a - b);
        upper[k] = a + b;
        if (lower > minimum) supported.push(k);
        if (lower > highest) {
            runnerUp = highest;
            highest = lower;
            winner = k;
        } else if (lower > runnerUp) runnerUp = lower;
    }
    if (highest > minimum && upper.every((high, k) => k === winner || highest > 2 * high)) {
        return { value: winner, uncertain: false };
    }
    // A mixed boundary can only be bracketed by its neighboring decoded windows.
    // A missing digit or a plausible competing winner under masking is an evidence gap.
    const masked = upper.some((v, k) => v > minimum && v > 2 * (k === winner ? runnerUp : highest));
    const pair = supported.filter(k => measured[offset + k] - background[offset + k] >= runnerUp);
    const isolatedPair = pair.length === 2 && upper.every((v, k) => pair.includes(k) || v < runnerUp);
    return { value: null, supported: isolatedPair ? pair : [], masked, uncertain: !isolatedPair || masked };
}

export function decodeClock(measured, background, minimum) {
    if (measured?.length !== 64 || background?.length !== 64 || !(minimum > 0) || !Number.isFinite(minimum)) {
        return { second: null, uncertain: true };
    }
    const low = digit(measured, background, 0, minimum), high = digit(measured, background, 32, minimum);
    if (low.value !== null && high.value !== null) return { second: high.value * 32 + low.value, uncertain: false };
    return { second: null, uncertain: low.uncertain || high.uncertain, digits: [low, high] };
}

export function calibration(floors, positiveClips, sampleRate = RATE) {
    const length = sampleRate / 50;
    if (floors?.length !== 2 || !positiveClips?.length) return null;
    const crosstalk = [0, 0], positive = [Infinity, Infinity];
    let floor = 0;
    for (const [index, samples] of floors.entries()) {
        if (!contains(samples, 0, length) || hasClip(samples)) return null;
        for (let n = 0; ; n++) {
            const frame = Math.min(Math.round(n * sampleRate / 200), samples.length - length);
            const pair = pilotPair(samples, frame, length, sampleRate);
            floor = Math.max(floor, Math.min(...pair));
            if (index === 1) {
                for (let k = 0; k < 2; k++) crosstalk[k] = Math.max(crosstalk[k], pair[k]);
            }
            if (frame === samples.length - length) break;
        }
    }
    for (const clip of positiveClips) {
        if (!contains(clip, 0, Math.ceil(sampleRate * 0.025)) || hasClip(clip)) return null;
        const minima = spectrum(clip, 0, clip.length - length, length, bases(sampleRate).pilots, true);
        for (let k = 0; k < 2; k++) positive[k] = Math.min(positive[k], 0.1 * minima[k]);
    }
    // Treat digital silence consistently with the roundoff of an orthogonal projection.
    return { threshold: Math.max(1e-12, floor * 10 ** (6 / 20)), crosstalk, positive };
}

export function makeObserver({ samples, controls, calibration: cal, clockMinimum, crosstalk = [0, 0], sampleRate = RATE }) {
    const window = sampleRate / 50;
    const frequencies = bases(sampleRate);
    // Controls are separate runs of the same operation. Offsets map a trial frame
    // to the matching control frame, and jitter bounds alignment in either direction.
    function background(frame, length, tones) {
        if (!controls?.length || !contains(samples, frame, frame + length) || hasClip(samples, frame, frame + length)) return null;
        const maxima = new Float64Array(tones.length);
        for (const { samples: negative, offsetFrames = 0, jitterFrames = 0 } of controls) {
            const first = frame + offsetFrames - jitterFrames, last = frame + offsetFrames + jitterFrames;
            if (!Number.isSafeInteger(offsetFrames) || !Number.isSafeInteger(jitterFrames) || jitterFrames < 0
                || !contains(negative, first, last + length) || hasClip(negative, first, last + length)) return null;
            const values = spectrum(negative, first, last, length, tones);
            for (let k = 0; k < tones.length; k++) maxima[k] = Math.max(maxima[k], values[k]);
        }
        return maxima;
    }
    return {
        pilot(frame, length = window) {
            if (!cal || length % window !== 0) return null;
            const bounds = background(frame, length, frequencies.pilots);
            if (!bounds) return null;
            const measured = pilotPair(samples, frame, length, sampleRate);
            const upper = Array.from(bounds, (v, k) => v + crosstalk[k]);
            const qualified = Math.min(...upper) < cal.threshold && upper.every((b, k) => cal.positive[k] - b > cal.threshold);
            return { measured, background: upper, qualified, detected: qualified && Math.min(...measured) > cal.threshold };
        },
        clock(frame) {
            if (!(clockMinimum > 0)) return { second: null, uncertain: true };
            const bounds = background(frame, window, frequencies.code);
            if (!bounds) return { second: null, uncertain: true };
            return decodeClock(clockSpectrum(samples, frame, sampleRate), bounds, clockMinimum);
        }
    };
}
