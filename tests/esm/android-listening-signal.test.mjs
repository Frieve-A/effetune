import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { duckContinuity, duckLevel, edge, screenClock, silence } from '../../tools/android/listening-acoustics.mjs';
import {
    calibration, clockSpectrum, decodeClock, generateWavs, hasClip, makeObserver, pilotPair, readPcmWav
} from '../../tools/android/listening-signal.mjs';

function tones(rate, frames, components) {
    return Float32Array.from({ length: frames }, (_, n) => components.reduce((sum, [hz, gain]) =>
        sum + gain * Math.cos(2 * Math.PI * hz * n / rate + 0.37), 0));
}

function pcm24Mono(values) {
    const bytes = values.length * 3;
    const input = Buffer.alloc(44 + bytes + bytes % 2);
    input.write('RIFF');
    input.writeUInt32LE(input.length - 8, 4);
    input.write('WAVEfmt ', 8);
    input.writeUInt32LE(16, 16);
    input.writeUInt16LE(1, 20);
    input.writeUInt16LE(1, 22);
    input.writeUInt32LE(44100, 24);
    input.writeUInt32LE(44100 * 3, 28);
    input.writeUInt16LE(3, 32);
    input.writeUInt16LE(24, 34);
    input.write('data', 36);
    input.writeUInt32LE(bytes, 40);
    values.forEach((v, i) => input.writeIntLE(v, 44 + i * 3, 3));
    return input;
}

test('PCM WAVE retains rate, a missing phone channel, and both integer clipping rails', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'android-listening-wav-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'take.wav');
    const input = pcm24Mono([-8388608, -4194304, 0, 4194304, 8388607]);
    await writeFile(path, input);
    const { sampleRate, channels, frames } = await readPcmWav(path);
    assert.equal(sampleRate, 44100);
    assert.equal(frames, 5);
    assert.equal(channels.length, 1);
    assert.deepEqual([...channels[0]], [-1, -0.5, 0, 0.5, 1]);
    assert.ok(hasClip(channels[0]));
    assert.ok(!hasClip(channels[0], 1, 4));
    await writeFile(path, input.subarray(0, input.length - 3));
    await assert.rejects(readPcmWav(path), /Incomplete/);
});

test('generating a pair preserves existing files and cleans up an unmatched new output', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'android-listening-generate-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const first = join(dir, 'signal.wav'), second = join(dir, 'silence.wav');
    await writeFile(second, 'existing recording');
    await assert.rejects(generateWavs(first, second), { code: 'EEXIST' });
    assert.deepEqual(await readdir(dir), ['silence.wav']);
    assert.equal(await readFile(second, 'utf8'), 'existing recording');
});

test('both digits are identified across a base-32 carry at the native recording rate', () => {
    for (const rate of [44100, 48000, 96000]) {
        const window = rate / 50;
        const samples = new Float32Array(2 * window);
        samples.set(tones(rate, window, [[3650, 0.04], [4200, 0.04], [850, 0.1], [1350, 0.1]]));
        samples.set(tones(rate, window, [[2100, 0.04], [4250, 0.04], [850, 0.1], [1350, 0.1]]), window);
        const clean = new Float64Array(64);
        assert.deepEqual(decodeClock(clockSpectrum(samples, 0, rate), clean, 0.005), { second: 31, uncertain: false });
        assert.deepEqual(decodeClock(clockSpectrum(samples, window, rate), clean, 0.005), { second: 32, uncertain: false });
        clean[10] = 0.08;
        assert.equal(decodeClock(clockSpectrum(samples, window, rate), clean, 0.005).uncertain, true);
        const noCode = tones(rate, window, [[850, 0.1], [1350, 0.1]]);
        assert.equal(decodeClock(clockSpectrum(noCode, 0, rate), new Float64Array(64), 0.005).uncertain, true);
    }
});

const rate = 48000;
function sample(source, high = Math.floor(source / 32), lower = Math.floor(source) % 32) {
    const phase = 2 * Math.PI * source;
    return 0.1 * (Math.cos(phase * 850) + Math.cos(phase * 1350))
        + 0.04 * (Math.cos(phase * (2100 + 50 * lower)) + Math.cos(phase * (4200 + 50 * high)));
}
function recorder(seconds, signal, background = () => 0) {
    const frames = Math.round(seconds * rate);
    const negative = Float32Array.from({ length: frames }, (_, f) => background(f / rate));
    const samples = Float32Array.from(negative, (v, f) => v + signal(f / rate));
    return makeObserver({ samples, controls: [{ samples: negative }], clockMinimum: 0.005,
        calibration: { threshold: 0.001, positive: [0.01, 0.01] } });
}

test('a mixed low clock digit at 42 to 43 cannot hide a conflicting high digit or an unrelated pair', () => {
    const before = { status: 'pass', position: 42.49, recordFrame: 0 };
    function run(fault) {
        const meter = recorder(1.1, t => {
            const source = 42.49 + t;
            if (t >= 0.5 && t < 0.52) {
                if (fault === 'high') return sample(source, 6);
                if (fault === 'low') return sample(source, 1, t < 0.51 ? 20 : 21);
            }
            return sample(source);
        });
        return screenClock(meter, 0, rate, rate, before);
    }
    assert.equal(run().status, 'pass');
    assert.equal(run('high').status, 'fail');
    assert.equal(run('low').status, 'indeterminate');
});

test('five-minute clock tolerates a constant recorder rate offset and detects compensated mid-run drift', () => {
    const before = { status: 'pass', position: 41.5, recordFrame: 0 };
    function run(position) {
        const meter = { pilot: () => ({ qualified: true, detected: true }),
            clock: f => ({ second: Math.floor(position((f + rate / 100) / rate)), uncertain: false }) };
        return screenClock(meter, 0, 300 * rate, rate, before);
    }
    assert.equal(run(t => 41.5 + 1.0003 * t).status, 'pass');
    assert.equal(run(t => 41.5 + Math.min(150, t) * 1.01 + Math.max(0, t - 150) * 0.99).status, 'fail');
});

test('a partly silent onset uses its overlapping clock read and preserves a masked edge', () => {
    const signal = t => t < 0.253 ? 0 : sample(41.55 + t - 0.253);
    const first = 0.235 * rate;
    const meter = recorder(1.4, signal);
    assert.equal(meter.clock(first).uncertain, true);
    const result = edge(meter, first, 1.4 * rate, rate, false);
    assert.equal(result.status, 'pass', JSON.stringify(result));
    assert.ok(Math.abs(result.position - 41.55) <= 0.02);
    const masked = recorder(1.4, signal, t => t >= 0.23 && t < 0.255 ? 0.08 * Math.cos(2 * Math.PI * 3000 * t) : 0);
    assert.equal(edge(masked, first, 1.4 * rate, rate, false).status, 'indeterminate');
});

test('uncertain operation marks preserve boundary detections and a late definite acoustic failure', () => {
    const from = 2 * rate, until = 12 * rate, error = 0.004 * rate;
    function meter(silent, masked = () => false) {
        return { pilot: f => {
            const gain = silent(f) ? 0 : 0.2;
            return { measured: [gain, gain], background: [0, 0], qualified: !masked(f), detected: gain > 0 };
        } };
    }
    const boundary = silence(meter(f => f > from), from, until, rate, error);
    assert.equal(boundary.status, 'indeterminate');
    assert.deepEqual(boundary.undetectableStarts, []);
    assert.deepEqual(boundary.unresolvedSilentStarts, [[from - error, from - 1]]);
    const positive = silence(recorder(1, t => sample(42 + t)), 0, rate, rate);
    assert.equal(positive.status, 'fail');
    assert.deepEqual(positive.undetectableStarts, []);
    assert.equal(silence(meter(f => f > from && f < until - 2 * rate), from, until, rate, error).status, 'fail');
    assert.equal(duckContinuity(meter(() => false), from, until, rate, error).status, 'pass');
    assert.equal(duckContinuity(meter(f => f >= 3 * rate), from, until, rate, error).status, 'fail');
    assert.equal(duckContinuity(meter(() => false, f => f === 7 * rate), from, until, rate, error).status, 'indeterminate');
    const early = silence(meter(() => true, f => f === from), from, until, rate, error);
    assert.equal(early.status, 'indeterminate');
    assert.deepEqual(early.undetectableStarts[0], [from - error, from - 1]);
    const late = silence(meter(() => true, f => f === until - rate / 50), from, until, rate, error);
    assert.deepEqual(late.undetectableStarts.at(-1), [until - rate / 40 + 1, until + error - rate / 40]);
    const adjacentSound = meter(f => f >= from && f + rate / 50 <= until);
    assert.equal(silence(adjacentSound, from, until, rate, rate / 200).status, 'pass');
    assert.equal(silence(meter(() => true, f => f >= until - rate / 50), from, until, rate, 0, error).status, 'indeterminate');
});

test('the two measured duck pilots can stay audible below calibrated leakage sensitivity', () => {
    const base = { long: [[0.1, 0.1], [0.1, 0.1]] };
    const gain = 10 ** (-30 / 20);
    function recording(fault) {
        const frames = 2 * rate;
        const clean = tones(rate, frames, [[850, 0.1 * gain], [1350, 0.1 * gain]]);
        const negative = new Float32Array(frames);
        if (fault === 'silence') clean.fill(0, rate);
        if (fault === 'masked') {
            for (let n = rate; n < frames; n++) {
                negative[n] = -clean[n];
                clean[n] = 0;
            }
        }
        return makeObserver({ samples: clean, controls: [{ samples: negative }],
            calibration: { threshold: 0.005, positive: [0.01, 0.01] } });
    }
    for (const [fault, expected] of [['continuous', 'pass'], ['silence', 'fail'], ['masked', 'indeterminate']]) {
        const meter = recording(fault);
        assert.equal(meter.pilot(0).detected, false);
        const level = duckLevel(meter, 0, rate, base, 1, true);
        assert.equal(level.status, 'pass');
        assert.equal(duckContinuity(meter, 0, 2 * rate, rate, 0, { stableDuck: level }).status, expected);
    }
});

test('fixed app duck continuity uses the calibrated lower limit above nonzero operation noise', () => {
    const normal = [[0.1, 0.1], [0.1, 0.1]], base = { short: normal, long: normal };
    const operation = t => 0.05 * Math.cos(2 * Math.PI * 400.05 * t);
    for (const [kind, expected] of [['continuous', 'pass'], ['lost', 'fail'], ['masked', 'indeterminate']]) {
        const marker = t => 0.2 * sample(42 + t);
        const signal = t => kind === 'lost' && t >= 1 ? 0 : marker(t);
        const background = t => operation(t) - (kind === 'masked' && t >= 1 ? marker(t) : 0);
        const meter = recorder(4, signal, background);
        const level = duckLevel(meter, 0, rate, base, 1, false);
        assert.equal(level.status, 'pass');
        const result = duckContinuity(meter, 0, 4 * rate, rate, 0,
            { stableDuck: level, appReference: normal, toleranceDb: 1 });
        assert.equal(result.status, expected);
        if (kind === 'lost') {
            assert.ok(result.pilotAmplitudeRanges.every(([, hi]) => hi > 1e-12));
            assert.ok(result.pilotAmplitudeRanges.some(([, hi], k) => hi < result.requiredPilotMinima[k]));
        }
    }
});

test('25 ms sensitivity uses the weakest positive offset, opposite-route bleed and complete controls', () => {
    const rate = 44100, window = rate / 50, frames = Math.ceil(0.025 * rate);
    const noise = tones(rate, 2 * window, [[850, 0.0004], [1350, 0.0003]]);
    const bleed = tones(rate, 2 * window, [[850, 0.0001], [1350, 0.0006]]);
    const positive = tones(rate, frames, [[850, 0.08], [1350, 0.06]]);
    positive.fill(0, frames - 67);
    const cal = calibration([noise, bleed], [positive], rate);
    assert.ok(Math.abs(cal.threshold - 0.0003 * 10 ** 0.3) < 1e-9);
    const pairs = Array.from({ length: frames - window + 1 }, (_, n) => pilotPair(positive, n, window, rate));
    for (let k = 0; k < 2; k++) {
        assert.ok(Math.abs(cal.positive[k] - 0.1 * Math.min(...pairs.map(p => p[k]))) < 1e-12);
    }
    assert.ok(Math.abs(cal.crosstalk[1] - 0.0006) < 1e-9);
    assert.equal(calibration([noise], [positive], rate), null);
    assert.equal(calibration([noise, bleed], [positive.subarray(0, frames - 1)], rate), null);
    const actual = tones(rate, 2 * window, [[850, 0.008], [1350, 0.006]]);
    const negative = new Float32Array(2 * window);
    negative.set(tones(rate, window, [[850, 0.02]]), window / 2);
    const observer = makeObserver({ samples: actual, controls: [{ samples: negative, jitterFrames: 17 }],
        calibration: cal, clockMinimum: 0.005, sampleRate: rate });
    assert.equal(observer.pilot(0), null);
    const at = window / 2;
    const masked = observer.pilot(at);
    assert.equal(masked.qualified, false);
    assert.equal(masked.detected, false);
    const nearby = Array.from({ length: 35 }, (_, i) => pilotPair(negative, at + i - 17, window, rate));
    for (let k = 0; k < 2; k++) assert.ok(Math.abs(masked.background[k] - Math.max(...nearby.map(p => p[k]))) < 1e-12);
    negative.fill(0);
    assert.equal(observer.pilot(at).detected, true);
    actual[at] = 1;
    assert.equal(observer.pilot(at), null);
    assert.deepEqual(observer.clock(at), { second: null, uncertain: true });
});
