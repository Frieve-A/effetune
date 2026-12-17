import { VIBRATION_CYCLE_SECONDS as cycle, VIBRATION_SCHEDULE, recordingTime } from './vibration-schedule.js';

const { step, guard, silence } = VIBRATION_SCHEDULE;
const windowLength = step - 2 * guard;
const searchStep = step / 8;

function median(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function prepare(samples, browser) {
    const intervals = [];
    let quantum = Infinity;
    for (let i = 1; i < samples.length; i++) {
        const dt = samples[i][0] - samples[i - 1][0];
        if (dt > 0) intervals.push(dt);
        for (let axis = 1; axis <= 3; axis++) {
            const delta = Math.abs(samples[i][axis] - samples[i - 1][axis]);
            if (delta > 0 && delta < quantum) quantum = delta;
        }
    }
    const period = median(intervals);
    const duration = samples.at(-1)[0];
    if (!(period > 0) || duration < cycle + silence.duration) {
        throw new Error('Incomplete vibration recording');
    }
    // Refine the timer period over the entire run, preserving gaps in the event stream.
    let ticks = 0;
    for (const dt of intervals) ticks += Math.round(dt / period);
    const sampleRate = ticks / duration;
    const rows = browser ? samples.map(([t, x, y, z]) => [Math.round(t * sampleRate) / sampleRate, x, y, z]) : samples;
    // A constant trace reveals no quantization step. Zero denotes an unknown bound.
    return { rows, duration, sampleRate, minimum: Number.isFinite(quantum) ? quantum : 0 };
}

function lowerBound(rows, time) {
    let low = 0, high = rows.length;
    while (low < high) {
        const mid = (low + high) >> 1;
        if (rows[mid][0] < time) low = mid + 1;
        else high = mid;
    }
    return low;
}

// Fit all three axes using a common design matrix. First project out the constant
// and the linear trend, leaving a 2x2 sine/cosine system. Frequency 0 requests
// just the detrended variance, independent of phase and sensor acquisition time.
function fit(record, start, length, frequency = 0) {
    const { rows, sampleRate } = record;
    const first = lowerBound(rows, start);
    const end = lowerBound(rows, start + length);
    const n = end - first;
    if (n < 12 || n < length * sampleRate / 2) return null;
    const omega = 2 * Math.PI * frequency;
    const origin = rows[first];
    let time = 0, tt = 0, cosine = 0, sine = 0, tc = 0, ts = 0, cc = 0, cs = 0, ss = 0;
    const sum = [0, 0, 0], slope = [0, 0, 0], cosSum = [0, 0, 0], sinSum = [0, 0, 0];
    let energy = 0;
    for (let i = first; i < end; i++) {
        const row = rows[i];
        const t = row[0] - start;
        const c = frequency ? Math.cos(omega * t) : 0;
        const s = frequency ? Math.sin(omega * t) : 0;
        time += t;
        tt += t * t;
        cosine += c;
        sine += s;
        tc += t * c;
        ts += t * s;
        cc += c * c;
        cs += c * s;
        ss += s * s;
        for (let axis = 0; axis < 3; axis++) {
            // Subtract the initial reading to keep gravity out of the variance sum.
            const value = row[axis + 1] - origin[axis + 1];
            energy += value * value;
            sum[axis] += value;
            slope[axis] += value * t;
            cosSum[axis] += value * c;
            sinSum[axis] += value * s;
        }
    }
    tt -= time * time / n;
    if (!(tt > 0)) return null;
    tc -= time * cosine / n;
    ts -= time * sine / n;
    cc -= cosine * cosine / n + tc * tc / tt;
    ss -= sine * sine / n + ts * ts / tt;
    cs -= cosine * sine / n + tc * ts / tt;
    const determinant = cc * ss - cs * cs;
    // The worst coefficient variance may be at most four times the ideal 2/n.
    if (frequency && (cc + ss - Math.hypot(cc - ss, 2 * cs)) < n / 4) return null;
    let power = 0;
    for (let axis = 0; axis < 3; axis++) {
        const mean = sum[axis] / n;
        const trend = slope[axis] - time * mean;
        energy -= mean * sum[axis] + trend * trend / tt;
        if (!frequency) continue;
        const yc = cosSum[axis] - cosine * mean - tc * trend / tt;
        const ys = sinSum[axis] - sine * mean - ts * trend / tt;
        power += ((ss * yc - cs * ys) / determinant) ** 2 + ((cc * ys - cs * yc) / determinant) ** 2;
    }
    return { power, variance: energy > 0 ? energy / n : 0 };
}

function align(record, pairs) {
    function score(offset) {
        let total = 0;
        for (const [frequency, first, second] of pairs) {
            const a = fit(record, recordingTime(first, offset), step, frequency);
            const b = fit(record, recordingTime(second, offset), step, frequency);
            if (a && b) total += a.power < b.power ? a.power : b.power;
        }
        return total;
    }
    const scores = [];
    let best = 0, offset = 0;
    for (let t = 0; t < cycle; t += searchStep) {
        const value = score(t);
        scores.push(value);
        if (value > best) {
            best = value;
            offset = t;
        }
    }
    const coarse = offset;
    for (let i = -8; i <= 8; i++) {
        const t = coarse + i * searchStep / 8;
        const value = score(t);
        if (value > best) {
            best = value;
            offset = t;
        }
    }
    const others = scores.filter((_, index) => {
        const distance = Math.abs(index * searchStep - offset);
        return distance > step && distance < cycle - step;
    });
    const background = median(others);
    const deviation = Math.sqrt(others.reduce((sum, v) => sum + (v - background) ** 2, 0) / others.length);
    if (best - background <= 6 * deviation) return undefined;
    if (Math.max(...others) - background >= 0.8 * (best - background)) return null;
    return offset;
}

// Without an alignment, any part of the recording might contain a response.
// Use an upper bound from the entire run, including broadband motion on the web.
function unalignedLimit(record, frequency) {
    let low = Infinity, high = 0;
    for (let t = 0; t + windowLength <= record.duration; t += searchStep) {
        const result = fit(record, t, windowLength, frequency);
        if (!result) continue;
        const value = frequency ? result.power : result.variance;
        if (value < low) low = value;
        if (value > high) high = value;
    }
    if (low === Infinity) return null;
    const power = frequency ? high : 2 * (high - low);
    return power > record.minimum ** 2 ? Math.sqrt(power) : record.minimum;
}

function measureNoise(record, offset, frequencies, browser) {
    const start = recordingTime(silence.start, offset) + guard;
    const count = (silence.duration - 2 * guard) / windowLength;
    const windows = Array.from({ length: count }, (_, i) => start + i * windowLength);
    const values = windows.map(t => fit(record, t, windowLength)?.variance).filter(Number.isFinite);
    if (!values.length) return null;
    if (values.length < 3) throw new Error('Missing vibration reference samples');
    const variance = median(values);
    const spread = median(values.map(value => Math.abs(value - variance)));
    const threshold = Math.max(6 * spread, variance * 3 / Math.sqrt(windowLength * record.sampleRate));
    const minimum = record.minimum;
    const broadLimit = Math.max(minimum, Math.sqrt(2 * threshold));
    let limits;
    if (browser) {
        limits = frequencies.map(() => broadLimit);
    } else {
        const noise = frequencies.map(f => {
            const powers = windows.map(t => fit(record, t, windowLength, f)?.power).filter(Number.isFinite);
            return powers.length ? Math.sqrt(median(powers)) : broadLimit;
        });
        limits = noise.map((value, i) => {
            const local = median(noise.slice(Math.max(0, i - 2), i + 3));
            return Math.max(minimum, 2.5 * Math.max(value, local));
        });
    }
    return { limits, variance, broadLimit };
}

function measurePoint(record, start, frequency, limit, noise, browser) {
    const result = fit(record, start + guard, windowLength, browser ? 0 : frequency);
    if (!result) return null;
    const excess = 2 * (result.variance - noise.variance);
    const power = browser ? excess : result.power;
    if (power > limit * limit) return Math.sqrt(power);
    if (!browser && excess > noise.broadLimit ** 2) return null;
    return 0;
}

// Rows are [seconds since first sample, x, y, z] in m/s². A null result means
// two distinct positions match the signal and no record can be constructed.
export function analyzeVibration(samples, source, pairs = VIBRATION_SCHEDULE.pairs) {
    const browser = source === 'browser';
    const record = prepare(samples, browser);
    const offset = align(record, pairs);
    if (offset === null) return null;
    const frequencies = pairs.map(([frequency]) => frequency);
    const amplitudes = frequencies.map(() => 0);
    const states = frequencies.map(() => 'below');
    const result = {
        frequencies, amplitudes, states, source, sampleRate: record.sampleRate,
        repeatabilityDb: null, aligned: offset !== undefined
    };
    if (!result.aligned) {
        const common = browser && unalignedLimit(record, 0);
        result.limits = frequencies.map((f, i) => {
            const limit = browser ? common : unalignedLimit(record, f);
            if (limit === null) states[i] = 'unavailable';
            return limit ?? 0;
        });
        return result;
    }
    const noise = measureNoise(record, offset, frequencies, browser);
    if (!noise) {
        states.fill('unavailable');
        result.limits = frequencies.map(() => 0);
        return result;
    }
    result.limits = noise.limits;
    const differences = [];
    pairs.forEach(([frequency, first, second], i) => {
        const limit = noise.limits[i];
        const a = measurePoint(record, recordingTime(first, offset), frequency, limit, noise, browser);
        const b = measurePoint(record, recordingTime(second, offset), frequency, limit, noise, browser);
        if (a === 0 && b === 0) return;
        if (!a || !b || a > 2 * b || b > 2 * a) {
            states[i] = 'unavailable';
            return;
        }
        states[i] = 'measured';
        amplitudes[i] = (a + b) / 2;
        if (a > 3 * limit && b > 3 * limit) differences.push(Math.abs(20 * Math.log10(a / b)));
    });
    if (differences.length) result.repeatabilityDb = median(differences);
    return result;
}
