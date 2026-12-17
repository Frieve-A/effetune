import test from 'node:test';
import assert from 'node:assert/strict';
import {
    VIBRATION_CYCLE_SECONDS as cycle, VIBRATION_RECORD_SECONDS as duration,
    VIBRATION_SCHEDULE, createVibrationPCM, recordingTime
} from '../../features/measurement/vibration-schedule.js';
import { analyzeVibration } from '../../features/measurement/vibration-analysis.js';

const { pairs, step, guard, silence } = VIBRATION_SCHEDULE;

test('independent players and sensors share a fixed, unambiguous schedule', () => {
    assert.deepEqual(VIBRATION_SCHEDULE, {
        step: 1.5, guard: 0.375, fade: 0.05, silence: { start: 39, duration: 7.5 },
        pairs: [
            [20, 0, 84], [22, 1.5, 82.5], [27, 3, 81], [32, 4.5, 79.5],
            [36, 6, 78], [41, 7.5, 76.5], [46, 9, 75], [52, 10.5, 73.5],
            [57, 12, 72], [64, 13.5, 70.5], [72, 15, 69], [81, 16.5, 67.5],
            [92, 18, 66], [103, 19.5, 64.5], [115, 21, 63], [129, 22.5, 61.5],
            [145, 24, 60], [163, 25.5, 58.5], [183, 27, 57], [205, 28.5, 55.5],
            [223, 30, 54], [252, 31.5, 52.5], [282, 33, 51], [316, 34.5, 49.5],
            [352, 36, 48], [395, 37.5, 46.5]
        ]
    });
    assert.equal(cycle, 85.5);
    assert.equal(duration, 94);
    const fit = step - 2 * guard;
    const spacings = [];
    for (const [frequency, first, second] of pairs) {
        for (const multiple of [25, 30]) {
            assert.ok(Math.abs(frequency - Math.round(frequency / multiple) * multiple) >= 1 / fit);
        }
        spacings.push(second - first, cycle + first - second);
    }
    spacings.sort((a, b) => a - b);
    for (let i = 1; i < spacings.length; i++) assert.ok(spacings[i] - spacings[i - 1] >= step);
    assert.ok(fit * pairs[0][0] >= 12 && silence.duration - 2 * guard >= 3 * fit);
    assert.ok(duration > cycle + silence.duration && cycle <= 120);
    assert.equal(recordingTime(84, 3), 1.5);
});

test('the loop fades both ends of every tone and leaves the reference interval silent', () => {
    const rate = 8000;
    const pcm = createVibrationPCM(rate);
    assert.equal(pcm.length, cycle * rate);
    for (const [frequency, ...starts] of pairs) {
        for (const t of starts) {
            assert.ok(pcm[t * rate] === 0 && pcm[(t + step) * rate - 1] === 0);
            const i = Math.round((guard + 0.01) * rate);
            assert.ok(Math.abs(pcm[t * rate + i] - Math.sin(2 * Math.PI * frequency * i / rate)) < 1e-6);
        }
    }
    assert.ok(pcm.subarray(silence.start * rate, (silence.start + silence.duration) * rate).every(v => v === 0));
});

// A browser reads the latest sample on its own timer, including duplicates,
// skipped sensor readings and an absent group of events halfway through the run.
function capture({
    schedule = pairs, rate = 100, browser = false, offset = 15.827, seed = 1,
    noise = 0, jitter = 0, quantum = 0, gaps = false, amplitude = () => 0.1, disturbance
} = {}) {
    const random = () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 2 ** 32) - 0.5;
    const rows = [];
    for (let i = 0; i < duration * rate; i++) {
        if (gaps && i % 41 === 4) continue;
        const t = (i + (i ? jitter * random() : 0)) / rate;
        const phase = (t + cycle - offset) % cycle;
        let signal = 0;
        for (const [f, a, b] of schedule) {
            const start = phase >= b ? b : a;
            if (phase < start || phase >= start + step) continue;
            signal = amplitude(f, start) * Math.sin(2 * Math.PI * f * (phase - start));
            if (disturbance) signal = disturbance(f, start, signal, phase - start);
            break;
        }
        const values = [0.6 * signal, 0.8 * signal, 9.8 + t / 1000].map(value => {
            const noisy = value + noise * random();
            return quantum ? Math.round(noisy / quantum) * quantum : noisy;
        });
        rows.push([t, ...values]);
    }
    if (!browser) return rows;
    const events = [];
    for (let i = 0; i < duration * 60; i++) {
        if (i >= 1600 && i < 1613) continue;
        const t = i / 60;
        const [, x, y, z] = rows[Math.floor(t * rate)];
        events.push([t, x, y, z]);
    }
    return events;
}

test('native fits recover three-axis amplitudes through jitter, gaps, gravity, rounding and drift', () => {
    const amplitude = f => 0.05 + f / 1000;
    const recording = capture({ amplitude, rate: 397, jitter: 0.24, noise: 0.02, gaps: true, quantum: 0.001 });
    const result = analyzeVibration(recording, 'android');
    assert.ok(result.aligned && Math.abs(result.sampleRate - 397) < 0.1);
    result.frequencies.forEach((f, i) => {
        assert.equal(result.states[i], 'measured');
        assert.ok(Math.abs(result.amplitudes[i] - amplitude(f)) < 0.003);
    });
    assert.ok(result.repeatabilityDb > 0 && result.repeatabilityDb < 0.15);
});

test('at 100 Hz aliases are retained but a singular fit is unavailable', () => {
    const schedule = pairs.map(([f, a, b]) => [f === 103 ? 100.01 : f, a, b]);
    const result = analyzeVibration(capture({ schedule }), 'ios', schedule);
    assert.equal(result.states[13], 'unavailable');
    assert.equal(result.states.at(-1), 'measured');
    assert.ok(Math.abs(result.amplitudes.at(-1) - 0.1) < 1e-8);
});

test('lone resonances at 223 and 395 Hz are distinguished from their 27 and 205 Hz aliases at 50 samples/s', () => {
    for (const resonance of [223, 395]) {
        const rows = capture({ rate: 50, offset: 68.95, amplitude: f => f === resonance ? 0.15 : 0 });
        const result = analyzeVibration(rows, 'ios');
        assert.ok(result.aligned);
        assert.deepEqual(result.frequencies.filter((_, i) => result.states[i] === 'measured'), [resonance]);
        assert.ok(Math.abs(result.amplitudes[result.frequencies.indexOf(resonance)] - 0.15) < 1e-8);
    }
});

test('browser variance follows amplitude ratios despite asynchronous sampling and lost events', () => {
    const record = (level, offset) => analyzeVibration(capture({
        browser: true, rate: 53, noise: 0.001, amplitude: () => level, offset
    }), 'browser');
    const before = record(0.1, 32.15);
    for (const after of [record(0.05, 1.23), record(0.05, 61.5)]) {
        assert.ok(after.aligned && before.aligned);
        for (const i of [0, 5, 11, 20, 25]) {
            assert.equal(after.states[i], 'measured');
            const delta = 20 * Math.log10(after.amplitudes[i] / before.amplitudes[i]);
            assert.ok(Math.abs(delta + 6.02) < 1, String(delta));
        }
    }
});

for (const source of ['browser', 'android']) {
    const options = { browser: source === 'browser', noise: 0.02 };
    test(source + ' distinguishes unknown limits from unusable windows', () => {
        const constant = Array.from({ length: duration * 60 + 1 }, (_, i) => [i / 60, 0, 0, 9.81]);
        const silent = analyzeVibration(constant, source);
        assert.equal(silent.aligned, false);
        assert.ok(silent.states.every(state => state === 'below'));
        assert.ok(silent.limits.every(limit => limit === 0));
        for (const rows of [constant.filter((_, i) => i % 6 === 0), capture({ rate: 10 })]) {
            const sparse = analyzeVibration(rows, source);
            assert.ok(sparse.states.every(state => state === 'unavailable'));
            assert.ok(sparse.limits.every(limit => limit === 0));
        }
    });
    test(source + ' silence remains a usable all-below result with a noise-derived limit', () => {
        const result = analyzeVibration(capture({ ...options, amplitude: () => 0 }), source);
        assert.equal(result.aligned, false);
        assert.equal(result.repeatabilityDb, null);
        assert.ok(result.states.every(state => state === 'below'));
        assert.ok(result.limits.every(limit => limit > 0.001 && limit < 0.02));
    });
    test(source + ' weak motion below the noise or quantization step stays below the limit', () => {
        for (const settings of [options, { ...options, noise: 0, quantum: 0.01 }]) {
            const result = analyzeVibration(capture({ ...settings, amplitude: f => f === 20 ? 0.0001 : 0.1 }), source);
            assert.ok(result.aligned);
            assert.equal(result.states[0], 'below');
            assert.ok(result.limits[0] > 0.0001);
        }
    });
}

test('incoherent and single-pass disturbances are excluded from native results', () => {
    const recording = capture({
        noise: 0.003,
        disturbance(f, start, value, t) {
            // 16 Hz motion raises variance but has zero projection onto 20 Hz over 0.75 s.
            if (f === 20) return 0.05 * Math.sin(2 * Math.PI * 16 * t);
            if (f === 22 && start < 30) return value * 5;
            return value;
        }
    });
    const result = analyzeVibration(recording, 'android');
    assert.deepEqual(result.states.slice(0, 2), ['unavailable', 'unavailable']);
    assert.ok(result.repeatabilityDb < 0.1);
});
