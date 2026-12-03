import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeTrial } from '../../tools/android/listening-analysis.mjs';
import { duckLevel, edge, recovery, screenClock, screenLevel, silence } from '../../tools/android/listening-acoustics.mjs';

// These observations model only the detection inputs to the decision rules.
// The file-input test below uses actual encoded PCM and the production projections.
const rate = 48000, width = rate / 50;
const levels = { short: [[1, 1], [1, 1]], long: [[1, 1], [1, 1]] };
function observer(amplitude, clock = f => Math.floor(40.5 + (f + width / 2) / rate)) {
    return {
        pilot(f, length = width) {
            const [a, b = 0, qualified = true] = amplitude(f / rate, length / rate);
            return { measured: [a, a], background: [b, b], qualified, detected: qualified && a > 0.01 };
        },
        clock(f) {
            const second = clock(f);
            return { second, uncertain: second === null };
        }
    };
}

test('silence analysis distinguishes a short leak, a masked pulse and clear silence', () => {
    const clean = observer(() => [0]);
    assert.equal(silence(clean, 0, rate, rate).status, 'pass');
    const leak = observer(t => [t >= 0.31 && t <= 0.315 ? 0.1 : 0]);
    assert.equal(silence(leak, 0, rate, rate).status, 'fail');
    const masked = observer(t => [0, 0, t !== 0.31]);
    const result = silence(masked, 0, rate, rate);
    assert.equal(result.status, 'indeterminate');
    assert.deepEqual(result.undetectableStarts, [[Math.round(rate * 0.305) + 1, Math.round(rate * 0.31) - 1]]);
});

test('first sound, recovered gain and source positions are independent', () => {
    const source = observer(t => [t >= 0.25 ? 1.5 : 0]);
    const { onset, level } = recovery(source, 0, 10 * rate, 10 * rate, rate, levels, 1);
    assert.equal(onset.status, 'pass');
    assert.equal(onset.window[0], rate / 4);
    assert.equal(level.status, 'fail');
    const masked = observer(() => [1.09, 0.08]);
    assert.equal(recovery(masked, 0, 10 * rate, 10 * rate, rate, levels, 1).level.status, 'indeterminate');
    const wrong = observer(() => [1], f => Math.floor(43.5 + f / rate) - (f < rate / 4 ? 2 : 0));
    assert.equal(edge(wrong, 0, 2 * rate, rate, false).status, 'fail');
    const unreadable = observer(() => [1], f => f < rate / 4 ? null : Math.floor(43.5 + f / rate));
    assert.equal(edge(unreadable, 0, 2 * rate, rate, false).status, 'indeterminate');
});

test('screen continuity inspects all five minutes and duck gain distinguishes the app and OS rules', () => {
    const before = { status: 'pass', recordFrame: rate, position: 41.5 };
    const meter = observer(t => [t >= 289 && t < 289.06 ? 0 : 1]);
    assert.equal(screenLevel(meter, rate, 301 * rate, rate, levels).status, 'fail');
    const middle = observer(() => [1], f => Math.floor(40.5 + (f + width / 2) / rate) + (f === 277 * rate ? 2 : 0));
    assert.equal(screenClock(middle, rate, 301 * rate, rate, before).status, 'fail');
    const duck = observer(() => [0.5]);
    assert.equal(duckLevel(duck, 0, rate, levels, 1, true).status, 'pass');
    assert.equal(duckLevel(duck, 0, rate, levels, 1, false).status, 'fail');
    assert.equal(duckLevel(observer(() => [0.2, 0.049]), 0, rate, levels, 1, false).status, 'indeterminate');
});

function wav(frames, channels, sampleRate, read) {
    const stride = channels * 2, bytes = frames * stride;
    const b = Buffer.alloc(44 + bytes);
    b.write('RIFF'); b.writeUInt32LE(36 + bytes, 4); b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
    b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * stride, 28);
    b.writeUInt16LE(stride, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(bytes, 40);
    if (read) for (let f = 0; f < frames; f++) {
        for (let ch = 0; ch < channels; ch++) b.writeInt16LE(Math.round(32767 * read(f, ch)), 44 + f * stride + ch * 2);
    }
    return b;
}

function signal(pos) {
    const second = Math.floor(pos), phase = 2 * Math.PI * pos;
    return 0.1 * (Math.cos(850 * phase) + Math.cos(1350 * phase))
        + 0.04 * (Math.cos((2100 + 50 * (second % 32)) * phase) + Math.cos((4200 + 50 * (second >> 5)) * phase));
}

test('reads recorded frame marks, acoustic source clocks and display evidence from separate files', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'effetune-listening-analysis-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
    const rate = 44100, end = 14 * rate;
    const trial = (f, ch) => ch || (f >= 2 * rate && f < 4 * rate) ? 0 : signal(40.5 + f / rate - (f >= 4 * rate ? 2 : 0));
    const put = (file, bytes) => writeFile(join(dir, file), bytes);
    await Promise.all([
        put('trial.wav', wav(end, 2, rate, trial)), put('mono.wav', wav(end, 1, rate, trial)),
        put('quiet.wav', wav(rate / 10, 2, rate)), put('control.wav', wav(end, 2, rate)),
        put('external.wav', wav(rate / 10, 2, rate, (f, c) => c ? 0 : signal(40.5 + f / rate))),
        put('phone.wav', wav(rate / 10, 2, rate, (f, c) => c ? signal(40.5 + f / rate) : 0))
    ]);
    const manifest = { scenario: 'pause', route: 'usb', selection: 'explicit', pickup: 'line', surface: 'player', track: 'Stimulus',
        recording: 'trial.wav', quiet: 'quiet.wav', externalOnly: 'external.wav', phoneOnly: 'phone.wav',
        positiveFrames: { external: [0], phone: [0] }, controls: [{ file: 'control.wav', offsetFrames: 0, jitterFrames: 0 }],
        overloadChecked: { external: true, phone: true }, backgroundMatched: true, clockErrorFrames: 0, clockMinimum: 0.005,
        events: { start: 2 * rate, resume: 4 * rate, routeReady: 4 * rate }, routeEvidence: { before: 'DAC', after: 'DAC' },
        observations: [[1, true, 41.5], [2, false, 42.5], [3.5, false, 42.5], [5, true, 43.5]].map(([s, playing, position]) =>
            ({ frame: rate * s, surface: 'player', track: 'Stimulus', volume: 60, muted: false, playing, position })) };
    async function run(changes = {}) {
        await put('manifest.json', JSON.stringify({ ...manifest, ...changes }));
        return analyzeTrial(join(dir, 'manifest.json'));
    }
    const good = await run();
    assert.equal(good.status, 'pass', JSON.stringify(good.checks));
    assert.ok(Math.abs(good.checks.lastExternal.position - 42.5) < 0.03);
    assert.ok(Math.abs(good.checks.firstExternal.position - 42.5) < 0.03);
    assert.equal(good.checks.recoveredLevel.secondsFromAction, 1);
    const wrong = await run({ observations: manifest.observations.map(r => r.playing ? r : { ...r, position: 0 }) });
    assert.equal(wrong.checks.positionHeld.status, 'fail');
    assert.equal(wrong.checks.sourcePosition.status, 'pass');
    const missing = await run({ recording: 'mono.wav', surface: 'notification' });
    assert.equal(missing.checks.phoneLeak.status, 'indeterminate');
    assert.equal(missing.checks.playbackDisplay.status, 'indeterminate');
    assert.equal(missing.checks.firstExternal.status, 'pass');
    const noClock = await run({ clockErrorFrames: null });
    assert.equal(noClock.status, 'indeterminate');
    assert.equal(noClock.checks.sourcePosition.status, 'indeterminate');
    const noRoute = await run({ routeEvidence: {} });
    assert.equal(noRoute.checks.firstSound.status, 'indeterminate');
    assert.equal(noRoute.externalObservation.firstSound.status, 'pass');

    const stop = Math.round(2.05 * rate);
    const capture = (burst, phoneAt, delay = 0) => wav(end, 2, rate, (f, channel) => {
        if (channel) return f >= phoneAt && f < phoneAt + Math.round(0.06 * rate) ? signal(f / rate) : 0;
        if (f < stop) return signal(40.5 + f / rate);
        if (f >= Math.round((4 + delay) * rate)) return signal(42.55 + f / rate - 4 - delay);
        return burst && f >= Math.round(2.1 * rate) && f < Math.round(2.16 * rate) ? signal(f / rate) : 0;
    });
    const lockRows = [[1, true], [2.02, true], [2.25, false], [3.5, false], [5, true]].map(([s, playing]) =>
        ({ frame: Math.round(s * rate), surface: 'lock', track: 'Stimulus', playing }));
    const serviceRows = [[1, true, 41.5], [2.25, false, 42.55], [3.5, false, 42.55], [5, true, 43.55]].map(([s, playing, position]) =>
        ({ frame: Math.round(s * rate), surface: 'service', track: 'Stimulus', playing, position, volume: 60, muted: false }));
    const lock = { surface: 'lock', observations: [...lockRows, ...serviceRows], recording: 'pause-tail.wav' };
    await put(lock.recording, capture(false));
    const tail = await run(lock);
    assert.equal(tail.status, 'pass', JSON.stringify(tail.checks));
    assert.equal(tail.checks.externalDuringEvent.secondsFromActionToLastSound, 0.05);
    assert.equal(tail.pauseObservations.visibleFrame, Math.round(2.25 * rate));
    assert.ok(Math.abs(tail.checks.lastExternal.position - 42.55) < 0.025);
    const earlyService = { ...serviceRows[1], frame: Math.round(2.012 * rate) };
    const confirmedHold = await run({ ...lock, observations: [...lock.observations, earlyService] });
    assert.equal(confirmedHold.status, 'pass');
    assert.deepEqual(confirmedHold.checks.externalDuringEvent, tail.checks.externalDuringEvent);
    assert.equal(confirmedHold.pauseObservations.serviceFrame, earlyService.frame);
    assert.equal((await run({ ...lock, observations: [] })).checks.externalDuringEvent.status, 'pass');
    await put(lock.recording, capture(false, undefined, 0.25));
    const waiting = { ...lockRows[2], frame: Math.round(4.05 * rate) };
    const delayedReturn = await run({ ...lock, observations: [...lock.observations, earlyService, waiting] });
    assert.equal(delayedReturn.status, 'pass', JSON.stringify(delayedReturn.checks));
    const staleButton = await run({ ...lock, observations: [...lock.observations, { ...waiting, frame: Math.round(4.5 * rate) }] });
    assert.equal(staleButton.checks.playbackDisplay.status, 'fail');
    const autoPlay = await run({ ...lock, observations: [...lock.observations, { ...waiting, frame: Math.round(3.75 * rate), playing: true }] });
    assert.equal(autoPlay.checks.playbackDisplay.status, 'fail');
    await put(lock.recording, wav(end, 2, rate, (f, channel) => channel ? 0 : signal(40.5 + f / rate)));
    const neverStopped = await run({ ...lock, observations: [] });
    assert.equal(neverStopped.checks.externalDuringEvent.status, 'fail');
    assert.equal(neverStopped.checks.positionHeld.status, 'indeterminate');
    await put(lock.recording, capture(true, Math.round(2.01 * rate)));
    const burst = await run(lock);
    assert.equal(burst.checks.externalDuringEvent.status, 'fail');
    assert.equal(burst.checks.phoneLeak.status, 'fail');
    assert.equal(burst.checks.lastExternal.recordFrame, stop);
    await put(lock.recording, capture(false, 3 * rate));
    const coarse = await run({ ...lock, clockErrorFrames: Math.round(0.008 * rate) });
    assert.equal(coarse.checks.phoneLeak.status, 'fail');
    assert.equal(coarse.checks.sourcePosition.status, 'indeterminate');
    await put(lock.recording, capture(false));
    assert.equal((await run({ ...lock, clockErrorFrames: Math.round(0.008 * rate) })).checks.phoneLeak.status, 'indeterminate');
});

test('focus and disconnect reports identify playback behavior, sound timing and output route', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'effetune-focus-recording-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
    const rate = 12000, end = 32 * rate;
    const put = (file, data) => writeFile(join(dir, file), data);
    await Promise.all([
        put('quiet.wav', wav(rate / 10, 2, rate)), put('control.wav', wav(end, 2, rate)),
        put('external.wav', wav(rate / 10, 2, rate, (f, c) => c ? 0 : signal(40.5 + f / rate))),
        put('phone.wav', wav(rate / 10, 2, rate, (f, c) => c ? signal(40.5 + f / rate) : 0))
    ]);
    async function run(scenario, route, selection, fault, options = {}) {
        const manual = ['disconnect', 'permanent'].includes(scenario);
        const resume = options.realResume ?? (manual ? 22 : 12);
        const start = options.loss ?? 2;
        const duck = scenario.endsWith('duck'), continuous = duck || scenario === 'os-mute';
        const audible = resume + (scenario === 'os-mute' ? 2 : 0);
        const position = s => 40.5 + s - (continuous ? 0 : Math.max(0, Math.min(s, resume) - start));
        await put('trial.wav', wav(end, 2, rate, (f, c) => {
            const s = f / rate;
            if (c) return s >= options.phoneLeak && s < options.phoneLeak + 0.08 ? signal(s) : 0;
            if (s >= (options.soundCut ?? start) && s < audible) {
                if (duck) return fault === 'duck-gap' && s >= 6 ? 0 : 0.2 * signal(position(s));
                if (fault === 'early' && s > 12 && s < 13) return signal(position(s));
                return 0;
            }
            return signal(position(s) - (fault === 'stale' && s >= audible ? 2 : 0));
        }));
        const type = { transient: ['GAIN_TRANSIENT', 'LOSS_TRANSIENT'], permanent: ['GAIN', 'LOSS'],
            'app-duck': ['GAIN_TRANSIENT_MAY_DUCK', 'LOSS_TRANSIENT_CAN_DUCK'], 'os-duck': ['GAIN_TRANSIENT_MAY_DUCK', 'OS_DUCK'],
            'os-mute': [null, 'OS_MUTE'] }[scenario];
        const events = { start: start * rate, release: 12 * rate, routeReady: 12 * rate };
        if (manual) events.resume = (options.playAt ?? resume) * rate;
        if (scenario === 'disconnect') events.reconnected = 12 * rate;
        if (scenario === 'transient') events.gain = (options.gain ?? 12) * rate;
        if (options.acquired != null) events.acquired = options.acquired * rate;
        if (duck) events.duckStable = 5 * rate;
        if (scenario === 'os-mute') { events.ring = 2 * rate; events.answer = 2 * rate; }
        delete events[options.missingEvent];
        const focus = type && { request: type[0], observed: type[1], source: scenario === 'os-mute' ? 'call' : 'companion',
            granted: true, released: true, interrupted: false };
        if (fault === 'no-loss') delete focus.observed;
        const observations = [1, 2, 6, 10, 12, 13, 14, 21, 22, 23].flatMap(s =>
            (options.serviceOnly ? ['service'] : scenario === 'transient' ? ['player', 'notification'] : ['player']).map(surface => ({
                frame: s * rate, playing: continuous || s < start || s >= resume, volume: 60, muted: false,
                track: 'clock', surface, position: position(s)
            })));
        if (options.boundaryDisplay) observations.push({ ...observations[0], frame: start * rate + 1, playing: true });
        if (options.playAt) observations.push({ ...observations[0], frame: Math.round((options.playAt + 0.05) * rate),
            playing: false, position: position(options.playAt) });
        const manifest = { scenario, route, selection, pickup: 'line', surface: 'player', recording: 'trial.wav', track: 'clock',
            quiet: 'quiet.wav', externalOnly: 'external.wav', phoneOnly: 'phone.wav', controls: [{ file: 'control.wav', offsetFrames: 0, jitterFrames: 0 }],
            positiveFrames: { external: [0], phone: [0] }, clockMinimum: 0.005, clockErrorFrames: options.error ?? 0, overloadChecked: { external: true, phone: true },
            backgroundMatched: true, automaticWindowObserved: true, events, observations,
            routeEvidence: { before: 'Receiver A', after: 'Receiver A', competitor: 'Receiver A' }, focus };
        if (options.otherRoute) manifest.routeEvidence.competitor = options.otherRoute;
        await put('trial.json', JSON.stringify(manifest));
        return analyzeTrial(join(dir, 'trial.json'));
    }
    for (const route of ['usb', 'bluetooth']) for (const selection of ['explicit', 'system-default']) {
        const result = await run('disconnect', route, selection);
        assert.equal(result.status, 'pass', JSON.stringify(result.checks));
        assert.equal(result.route, route);
        assert.equal(result.selection, selection);
    }
    for (const scenario of ['permanent', 'transient', 'os-mute', 'app-duck', 'os-duck']) {
        const result = await run(scenario, 'bluetooth', 'explicit');
        assert.equal(result.status, 'pass', JSON.stringify(result.checks));
        if (scenario === 'os-mute') assert.equal(result.checks.firstSound.secondsFromRelease, 1.985);
    }
    const stale = await run('os-mute', 'bluetooth', 'explicit', 'stale');
    assert.equal(stale.checks.sourcePosition.status, 'fail');
    assert.equal(stale.checks.recoveredLevel.status, 'pass');
    const early = await run('disconnect', 'usb', 'system-default', 'early');
    assert.equal(early.checks.externalDuringEvent.status, 'fail');
    const noLoss = await run('permanent', 'usb', 'explicit', 'no-loss');
    assert.equal(noLoss.checks.focusBranch.status, 'indeterminate');
    assert.equal(noLoss.checks.externalDuringEvent.status, 'pass');

    for (const [missingEvent, phoneLeak] of [['resume', 4], ['routeReady', 15]]) {
        const partial = await run('disconnect', 'usb', 'explicit', null, { missingEvent, phoneLeak });
        assert.equal(partial.checks.phoneLeak.status, 'fail');
        assert.equal(partial.checks.lastExternal.status, 'pass');
    }
    const partialClean = await run('disconnect', 'usb', 'explicit', null, { missingEvent: 'resume' });
    assert.equal(partialClean.checks.phoneLeak.status, 'indeterminate');
    const delayed = await run('transient', 'usb', 'explicit', null, { realResume: 14, gain: 14 });
    assert.equal(delayed.status, 'pass', JSON.stringify(delayed.checks));
    assert.ok(delayed.checks.firstSound.window[0] <= 14 * rate && delayed.checks.firstSound.window[1] >= 14 * rate);
    const premature = await run('transient', 'usb', 'explicit', null, { gain: 17 });
    assert.equal(premature.checks.externalDuringEvent.status, 'fail');
    assert.equal(premature.checks.playbackDisplay.status, 'fail');
    assert.equal(premature.checks.firstSound.secondsFromRelease, 0);
    assert.equal(premature.checks.firstSound.secondsFromGain, -5);
    assert.equal(premature.checks.firstExternal.recordFrame, 12 * rate);
    assert.equal(premature.checks.recoveredLevel.secondsFromRouteReturn, 1);
    const gainAfterDeadline = await run('transient', 'usb', 'explicit', null, { gain: 25 });
    assert.equal(gainAfterDeadline.checks.firstSound.secondsFromGain, -13);
    assert.equal(gainAfterDeadline.checks.sourcePosition.status, 'pass');
    assert.equal(gainAfterDeadline.checks.externalDuringEvent.status, 'fail');
    const lateGain = await run('transient', 'usb', 'explicit', null, { gain: 25, realResume: 25 });
    assert.equal(lateGain.checks.firstSound.status, 'fail');
    for (const scenario of ['disconnect', 'permanent']) {
        const lateManual = await run(scenario, 'usb', 'explicit', null, { playAt: 22, realResume: 22.25 });
        assert.equal(lateManual.status, 'pass', JSON.stringify(lateManual.checks));
    }
    const acquired = await run('permanent', 'usb', 'explicit', null, { acquired: 2, loss: 4 });
    assert.equal(acquired.status, 'pass', JSON.stringify(acquired.checks));
    const wrongRoute = await run('permanent', 'usb', 'explicit', null, { otherRoute: 'Speaker' });
    assert.equal(wrongRoute.checks.competitorRoute.status, 'indeterminate');
    assert.equal(wrongRoute.checks.focusBranch.status, 'pass');
    const service = await run('transient', 'usb', 'explicit', null, { serviceOnly: true });
    assert.equal(service.checks.playbackDisplay.status, 'indeterminate');
    assert.equal(service.checks.notificationDisplay.status, 'indeterminate');
    assert.equal(service.checks.playerGain.status, 'pass');
    const gap = await run('app-duck', 'usb', 'explicit', 'duck-gap');
    assert.equal(gap.checks.externalDuringEvent.status, 'pass');
    assert.equal(gap.checks.duckContinuity.status, 'fail');
    const overlap = await run('permanent', 'usb', 'explicit', null, { error: 48, soundCut: 2.003, boundaryDisplay: true });
    assert.equal(overlap.checks.externalDuringEvent.status, 'indeterminate');
    assert.equal(overlap.checks.playbackDisplay.status, 'indeterminate');
    const definite = await run('permanent', 'usb', 'explicit', 'early', { error: 48 });
    assert.equal(definite.checks.externalDuringEvent.status, 'fail');
});
