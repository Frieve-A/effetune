import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { calibration, makeObserver, readPcmWav } from './listening-signal.mjs';
import { duckContinuity, duckLevel, edge, recovery, reference, screenClock, screenLevel, silence, unknown, verdict } from './listening-acoustics.mjs';

const scenarios = ['pause', 'screen', 'transient', 'permanent', 'app-duck', 'os-duck', 'os-mute', 'disconnect'];
const surfaces = ['player', 'notification', 'lock'];
const validFrame = f => Number.isSafeInteger(f) && f >= 0;
const named = s => typeof s === 'string' && s.trim().length > 0;
const isPosition = p => Number.isFinite(p) && p >= 0;
const missing = () => unknown('Missing or unsynchronised evidence');

function status(results) {
    const values = Object.values(results);
    if (values.some(v => v.status === 'fail')) return 'fail';
    return values.every(v => v.status === 'pass') ? 'pass' : 'indeterminate';
}

function screenInterval(check, start, end, margin, frames) {
    const outer = check(Math.max(0, start - margin), Math.min(frames, end + margin));
    if (!margin || outer.status !== 'fail') return outer;
    const inner = check(start + margin, end - margin);
    return inner.status === 'fail' ? inner : unknown('The screen anomaly overlaps the event boundary', { observation: outer });
}

// Return the recorder frame and source position separately. A displayed position is
// interpolated only between close observations of the same playing surface and track.
function displayedPosition(rows, at, track, rate) {
    if (!validFrame(at) || !named(track)) return null;
    for (const surface of ['player', 'service']) {
        const observed = rows.filter(r => r.surface === surface);
        const left = observed.findLast(r => r.frame <= at), right = observed.find(r => r.frame >= at);
        if (![left, right].every(r => r?.playing === true && r.track === track && isPosition(r.position))) continue;
        if (left.frame === right.frame) return left.position;
        const seconds = (right.frame - left.frame) / rate;
        if (seconds <= 1 && Math.abs(right.position - left.position - seconds) <= 0.05) {
            return left.position + (right.position - left.position) * (at - left.frame) / (right.frame - left.frame);
        }
    }
    return null;
}

function compareToEdge(acoustic, entries, expected, uncertainty = 0) {
    if (acoustic?.status !== 'pass') return acoustic ?? missing();
    if (!entries.length || !isPosition(expected)) return missing();
    const readings = entries.map(r => ({ frame: r.frame, position: r.position ?? null }));
    const details = { expected, readings };
    if (readings.some(r => isPosition(r.position) && Math.abs(r.position - expected) > 1 + uncertainty)) return verdict(false, details);
    return readings.every(r => isPosition(r.position) && Math.abs(r.position - expected) <= 1 - uncertainty)
        ? verdict(true, details) : unknown('Missing or uncertain source position', details);
}

// Follow the original sound until its first acoustic stop. The Service may have
// paused before the hardware consumed the final buffer.
function manualPause(meter, action, resume, complete, rate, error) {
    if (!meter) return { edgeBoundary: null, check: unknown('Missing external pause recording or controls') };
    const length = rate / 50;
    let quiet = null, masked = false;
    for (let n = 0; ; n++) {
        const f = action + Math.round(n * rate / 200);
        if (f + length > resume) break;
        const p = meter.pilot(f);
        if (!p?.qualified) masked = true;
        else if (!p.detected) {
            quiet = f;
            break;
        }
    }
    let check = quiet === null && (masked || !complete) ? unknown('The acoustic stop could not be established')
        : silence(meter, quiet ?? action, resume, rate, quiet === null ? error : 0, error);
    if (masked && check.status === 'pass') check = { ...check, ...unknown('Part of the acoustic transition was masked') };
    return { edgeBoundary: masked ? null : quiet, check: { ...check, actionFrame: action,
        firstQuietWindow: quiet === null ? null : [quiet, quiet + length] } };
}

function stateChecks(m, rows, eventEnd, restart, obsEnd, checks, rate, onset) {
    const paused = ['pause', 'disconnect', 'permanent', 'transient'].includes(m.scenario);
    // Both an event mark and a readout may have been converted to the recorder clock.
    const margin = 2 * m.clockErrorFrames;
    const period = (start, end) => {
        const nominal = rows.filter(r => r.frame >= start && r.frame < end);
        return { certain: nominal.filter(r => r.frame >= start + margin && r.frame < end - margin),
            boundary: nominal.filter(r => r.frame < start + margin || r.frame >= end - margin) };
    };
    const before = period(-Infinity, m.events.start);
    const during = period(m.events.start, eventEnd);
    const after = period(restart ?? Infinity, obsEnd + 1);
    function inspect(groups, select, evaluate) {
        let missingGroup = false;
        const frames = [];
        for (const [group, expected] of groups) {
            const records = group.certain.filter(select);
            if (!records.length) missingGroup = true;
            if (group.boundary.some(r => select(r) && evaluate(r, expected) === false)) missingGroup = true;
            for (const r of records) {
                frames.push(r.frame);
                const value = evaluate(r, expected);
                if (value === false) return verdict(false, { frame: r.frame, surface: r.surface });
                if (value == null) missingGroup = true;
            }
        }
        return missingGroup ? missing() : verdict(true, { frames });
    }
    const requiresSurface = m.scenario === 'pause';
    const groups = [[before, true], ...(m.scenario === 'screen' ? [] : [[during, !paused]]), [after, true]];
    function display(surface) {
        const visible = r => surfaces.includes(surface) && r.surface === surface;
        function afterTransition(group, playing, acousticWindow) {
            const row = group.certain.find(r => visible(r) && r.playing === playing && r.track === m.track);
            const acoustic = (acousticWindow?.[1] ?? Infinity) + m.clockErrorFrames;
            const at = Math.min(row?.frame ?? Infinity, acoustic);
            return { certain: group.certain.filter(r => r.frame >= at), boundary: group.boundary.filter(r => r.frame >= at) };
        }
        // A tap or focus gain authorizes a transition. A matching state on this
        // surface or an observed acoustic transition establishes that it happened.
        const held = requiresSurface ? afterTransition(during, false, checks.externalDuringEvent.firstQuietWindow) : during;
        const resumed = paused ? afterTransition(after, true, onset?.status === 'pass' ? onset.window : null) : after;
        const observed = [[before, true], ...(m.scenario === 'screen' ? [] : [[held, !paused]]), [resumed, true]];
        return inspect(observed, visible, (r, playing) => typeof r.playing === 'boolean' && named(m.track) && named(r.track)
            ? r.playing === playing && r.track === m.track : null);
    }
    checks.playbackDisplay = display(requiresSurface ? m.surface : 'player');
    if (m.scenario === 'transient' || (!requiresSurface && m.surface === 'notification')) checks.notificationDisplay = display('notification');
    if (!requiresSurface && m.surface === 'lock') checks.lockDisplay = display('lock');
    checks.playerGain = inspect(groups, r => ['service', 'player'].includes(r.surface) && (r.volume != null || r.muted != null),
        r => (r.volume != null && r.volume !== 60) || (r.muted != null && r.muted !== false) ? false
            : r.volume === 60 && r.muted === false ? true : null);
    if (paused) {
        const positions = during.certain.filter(r => (r.surface === 'service' || surfaces.includes(r.surface)) &&
            named(m.track) && r.track === m.track && r.playing === false && isPosition(r.position));
        if (positions.length > 1 && Math.max(...positions.map(r => r.position)) - Math.min(...positions.map(r => r.position)) > 1) {
            checks.positionHeld = verdict(false, { readings: positions });
        } else if (positions.length < 2 || positions[0].frame === positions.at(-1).frame) {
            checks.positionHeld = unknown('Two distinct held-position readings are required');
        } else checks.positionHeld = compareToEdge(checks.lastExternal, positions, checks.lastExternal.position, margin / rate);
    }
    return during.certain;
}

function branchEvidence(m, e, rate) {
    const f = m.focus;
    const expected = { transient: ['GAIN_TRANSIENT', 'LOSS_TRANSIENT'], permanent: ['GAIN', 'LOSS'],
        'app-duck': ['GAIN_TRANSIENT_MAY_DUCK', 'LOSS_TRANSIENT_CAN_DUCK'], 'os-duck': ['GAIN_TRANSIENT_MAY_DUCK', 'OS_DUCK'],
        'os-mute': [null, 'OS_MUTE'] }[m.scenario];
    if (!expected) return null;
    const enoughTime = (a, b) => validFrame(a) && validFrame(b) && b - a - 2 * m.clockErrorFrames >= 10 * rate;
    if (!f || f.observed !== expected[1]) return unknown('Focus or OS branch was not observed');
    if (m.scenario === 'transient' && (!validFrame(e.gain) || !validFrame(e.release) || e.gain < e.release - m.clockErrorFrames)) {
        return unknown('Missing corresponding focus GAIN');
    }
    if (f.source === 'call') {
        return validFrame(e.ring) && validFrame(e.answer) && e.ring <= e.answer && e.start >= e.ring
            && e.start <= e.release && enoughTime(e.answer, e.release) ? verdict(true, { focus: f.observed, ring: e.ring, answer: e.answer, release: e.release })
            : unknown('Missing timed ringing, answer or ten-second call');
    }
    return f.source === 'companion' && expected[0] && f.request === expected[0] && f.granted === true && f.released === true
        && f.interrupted === false && enoughTime(e.acquired ?? e.start, e.release)
        ? verdict(true, { request: f.request, observed: f.observed, start: e.start, release: e.release })
        : unknown('Companion acquisition, duration or successful release is unverified');
}

async function loadMeters(m, dir, notes) {
    const files = new Map();
    async function load(file) {
        if (!named(file)) return null;
        const path = resolve(dir, file);
        if (!files.has(path)) {
            try { files.set(path, await readPcmWav(path)); }
            catch (error) {
                notes.push({ file, reason: error.message });
                files.set(path, null);
            }
        }
        return files.get(path);
    }
    let take = null;
    if (named(m.recording)) {
        try { take = await readPcmWav(resolve(dir, m.recording)); }
        catch (error) { throw new Error(`Cannot read trial recording "${m.recording}": ${error.message}`, { cause: error }); }
    }
    if (!take) return { frames: 0, rate: null };
    const rate = take.sampleRate, frames = take.frames;
    const get = async file => {
        const data = await load(file);
        if (data && data.sampleRate !== rate) {
            notes.push({ file, reason: 'Sample rate differs from the trial recording' });
            return null;
        }
        return data;
    };
    const ambient = await get(m.quiet), ext = await get(m.externalOnly), phone = await get(m.phoneOnly);
    const controls = [];
    for (const c of Array.isArray(m.controls) ? m.controls : []) {
        controls.push({ ...c, wav: await get(c?.file) });
    }
    const result = { frames, rate };
    for (const [channel, name] of ['external', 'phone'].entries()) {
        const opposite = (channel ? ext : phone)?.channels[channel], positive = (channel ? phone : ext)?.channels[channel];
        const positiveAt = m.positiveFrames?.[name];
        if (m.overloadChecked?.[name] !== true || m.backgroundMatched !== true || !take.channels[channel]
            || !ambient?.channels[channel] || !opposite || !positive || !Array.isArray(positiveAt) || !positiveAt.length
            || !positiveAt.every(f => validFrame(f) && f + Math.ceil(rate / 40) <= positive.length)
            || !controls.length || controls.some(c => !c.wav?.channels[channel] || !Number.isSafeInteger(c.offsetFrames) || !validFrame(c.jitterFrames))) continue;
        const cal = calibration([ambient.channels[channel], opposite],
            positiveAt.map(f => positive.subarray(f, f + Math.ceil(rate / 40))), rate);
        if (!cal) continue;
        result[name] = makeObserver({ samples: take.channels[channel], sampleRate: rate, calibration: cal,
            controls: controls.map(c => ({ samples: c.wav.channels[channel], offsetFrames: c.offsetFrames, jitterFrames: c.jitterFrames })),
            crosstalk: cal.crosstalk, clockMinimum: m.clockMinimum });
    }
    return result;
}

export async function analyzeTrial(manifestPath) {
    const m = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (!scenarios.includes(m?.scenario)) throw new Error('Choose a supported listening trial scenario');
    const notes = [], { external, phone, rate, frames } = await loadMeters(m, dirname(manifestPath), notes);
    const e = m.events ?? {};
    const manual = ['disconnect', 'permanent', 'pause'].includes(m.scenario);
    const duck = ['app-duck', 'os-duck'].includes(m.scenario);
    const continuous = duck || ['screen', 'os-mute'].includes(m.scenario);
    const checks = {};
    const result = { scenario: m.scenario, route: m.route ?? null, selection: m.selection ?? null, surface: m.surface ?? null,
        recording: m.recording ?? null, sampleRate: rate, clockErrorFrames: m.clockErrorFrames ?? null, events: e, focus: m.focus ?? null, metadata: m.metadata ?? null,
        observations: m.observations ?? [], routeEvidence: m.routeEvidence ?? null, checks, notes };
    const finish = () => ({ ...result, status: status(checks) });
    const sync = validFrame(m.clockErrorFrames) && rate && m.clockErrorFrames <= rate / 200;
    const start = e.start, returnAction = manual ? e.resume : e.release;
    const transient = m.scenario === 'transient';
    const eventEnd = transient ? e.gain : returnAction;
    const startKnown = sync && validFrame(start) && start < frames;
    const timed = startKnown && validFrame(eventEnd) && eventEnd > start && validFrame(returnAction);
    const routeReady = e.routeReady;
    const restart = validFrame(routeReady) && validFrame(returnAction) ? Math.max(returnAction, routeReady) : null;
    const error = sync ? m.clockErrorFrames : 0;
    const tolerance = { 'fixed-mic': 2, line: 1 }[m.pickup];
    const route = m.routeEvidence;
    const release = ['pause', 'screen'].includes(m.scenario) ? returnAction : m.scenario === 'disconnect' ? e.reconnected : e.release;
    const routeTiming = sync && validFrame(routeReady) && validFrame(release) && routeReady >= release && routeReady <= frames;
    const sameRoute = named(route?.before) && named(route?.after);
    if (routeTiming && sameRoute) {
        const elapsed = routeReady - release, limit = 30 * rate;
        const details = { frame: routeReady, secondsFromRelease: elapsed / rate };
        checks.routeReturn = route.before === route.after && elapsed - 2 * error <= limit && elapsed + 2 * error > limit
            ? unknown('Route deadline overlaps the clock uncertainty', details) : verdict(route.before === route.after && elapsed <= limit, details);
    } else checks.routeReturn = route?.absentThrough30s === true && sync && validFrame(release) && release + error + 30 * rate <= frames
        ? verdict(false, { interval: [release, release + 30 * rate] }) : unknown('Actual external route or return time is unverified');
    const branch = branchEvidence(m, e, rate);
    if (branch) checks.focusBranch = sync ? branch : missing();
    const lasts = (a, b, seconds) => validFrame(a) && validFrame(b) && b - a - 2 * error >= seconds * rate;
    const duration = m.scenario === 'screen' ? lasts(start, eventEnd, 300) :
        m.scenario === 'disconnect' ? lasts(start, e.reconnected, 10) && lasts(e.reconnected, eventEnd, 10) :
        m.scenario === 'permanent' ? lasts(e.release, eventEnd, 10) : true;
    if (m.scenario === 'permanent' && m.focus?.source !== 'call') {
        checks.competitorRoute = named(route?.before) && named(route?.competitor) && route.before === route.competitor
            ? verdict(true, { route: route.competitor }) : unknown('The companion and EffeTune were not verified on the same external route',
                { before: route?.before ?? null, competitor: route?.competitor ?? null });
    }
    const selected = m.selection === 'explicit' || (m.scenario === 'disconnect' && m.selection === 'system-default');
    const selectionOk = ['usb', 'bluetooth'].includes(m.route) && selected && (!manual || surfaces.includes(m.surface));
    const automaticObservation = m.scenario === 'pause' || (m.automaticWindowObserved === true
        && (manual || !validFrame(e.resume) || e.resume > (restart ?? eventEnd) + 10 * rate));
    checks.trialConditions = timed && duration && selectionOk && tolerance && automaticObservation
        ? verdict(true, { interval: [start, eventEnd] }) : unknown('Trial duration, operation, pickup or route selection is unverified');
    for (const key of ['phoneLeak', 'externalDuringEvent', 'lastExternal', 'firstExternal', 'firstSound', 'recoveredLevel',
        'sourcePosition', 'playbackDisplay', 'playerGain']) checks[key] = missing();
    if (!continuous) checks.positionHeld = missing();
    if (m.scenario === 'screen') checks.screenClock = missing();
    if (m.scenario === 'os-mute') checks.displayedAtSound = missing();
    if (continuous) checks.displayProgress = missing();
    if (duck) checks.duckContinuity = missing();
    if (transient || (m.scenario !== 'pause' && m.surface === 'notification')) checks.notificationDisplay = missing();
    if (m.scenario !== 'pause' && m.surface === 'lock') checks.lockDisplay = missing();
    if (!startKnown) {
        // Coarse synchronization cannot locate an acoustic edge precisely, but
        // playback on the phone well inside the event remains a witnessed leak.
        if (!sync && rate && validFrame(m.clockErrorFrames) && validFrame(start)) {
            const latestMark = Math.max(start, ...[eventEnd, e.release, e.reconnected].filter(validFrame));
            const due = restart === null ? latestMark : restart + 10 * rate;
            const from = Math.max(0, start - 2 * rate + m.clockErrorFrames), until = Math.min(frames, due - m.clockErrorFrames);
            if (until > from) {
                const observed = silence(phone, from, until, rate);
                if (observed.status === 'fail') checks.phoneLeak = observed;
            }
        }
        return finish();
    }
    const rows = (Array.isArray(m.observations) ? m.observations : []).filter(r => r && validFrame(r.frame) && r.frame <= frames)
        .sort((a, b) => a.frame - b.frame);
    const deadline = restart === null ? null : restart + 10 * rate;
    const observedEnd = deadline === null ? frames : Math.min(frames, deadline + error);
    const acousticStart = m.focus?.source === 'call' && validFrame(e.ring) && e.ring <= start ? e.ring : start;
    const pre = Math.max(0, acousticStart - 2 * rate);
    // Missing manual Play/Gain does not prove indefinite suppression. The last
    // witnessed reconnect or release still bounds a known part of the interruption.
    const knownEnd = validFrame(eventEnd) ? eventEnd : Math.max(start, ...[e.reconnected, e.release].filter(validFrame));
    const intervalEnd = Math.min(frames, knownEnd);
    const complete = validFrame(eventEnd) && eventEnd + error <= frames;
    checks.phoneLeak = silence(phone, pre, observedEnd, rate);
    if (checks.phoneLeak.status === 'pass' && (deadline === null || observedEnd < deadline + error)) {
        checks.phoneLeak = unknown('Incomplete phone recording through recovery', { interval: [pre, observedEnd] });
    }
    const base = reference(external, acousticStart - error, rate);
    let edgeBoundary = acousticStart - (continuous && m.scenario !== 'os-mute' ? error : 0);
    if (m.scenario === 'pause') {
        const paused = rows.filter(r => r.frame >= start && r.frame < intervalEnd && r.playing === false && named(m.track) && r.track === m.track);
        result.pauseObservations = { surface: m.surface ?? null, visibleFrame: paused.find(r => r.surface === m.surface)?.frame ?? null,
            serviceFrame: paused.find(r => r.surface === 'service')?.frame ?? null };
        const transition = manualPause(external, start, intervalEnd, complete, rate, error);
        checks.externalDuringEvent = transition.check;
        edgeBoundary = transition.edgeBoundary;
    } else if (m.scenario === 'screen') {
        checks.externalDuringEvent = screenInterval((a, b) => screenLevel(external, a, b, rate, base), start, intervalEnd, error, frames);
    } else if (duck) {
        checks.externalDuringEvent = validFrame(e.duckStable) && e.duckStable >= start + 2 * error && e.duckStable + rate <= intervalEnd - 2 * error
            ? duckLevel(external, e.duckStable, rate, base, tolerance, m.scenario === 'os-duck') : unknown('Missing stable duck second');
        checks.duckContinuity = duckContinuity(external, acousticStart, intervalEnd, rate, error, {
            stableDuck: checks.externalDuringEvent, appReference: m.scenario === 'app-duck' ? base?.short : null, toleranceDb: tolerance });
        if (!complete && checks.duckContinuity.status === 'pass') checks.duckContinuity = unknown('Incomplete duck interval');
    } else checks.externalDuringEvent = silence(external, acousticStart, intervalEnd, rate, error);
    if (!complete && checks.externalDuringEvent.status === 'pass') checks.externalDuringEvent = unknown('Incomplete event recording');
    const before = validFrame(edgeBoundary) ? edge(external, edgeBoundary, pre, rate, true) : unknown('No resolved acoustic stop');
    checks.lastExternal = before;
    if (m.scenario === 'pause' && validFrame(before.recordFrame)) {
        checks.externalDuringEvent.secondsFromActionToLastSound = (before.recordFrame - start) / rate;
    }
    if (m.scenario === 'screen' && complete) {
        checks.screenClock = screenInterval((a, b) => screenClock(external, a, b, rate, before), start, eventEnd + rate / 50, error, frames);
    }
    const confirmedRoute = routeTiming && checks.routeReturn.status === 'pass';
    const listenFrom = confirmedRoute ? restart : returnAction;
    if (validFrame(listenFrom) && listenFrom < frames) {
        const limit = listenFrom + 10 * rate;
        const measured = recovery(external, listenFrom, limit, frames, rate, base, tolerance);
        if (error && external) {
            // A pass must also fit inside the shortest possible interval. A failure
            // must persist across the longest possible interval. Keep the original
            // recorder measurements and identify any timing-dependent verdict.
            const inner = recovery(external, listenFrom + error, limit - error, frames, rate, base, tolerance);
            const outer = recovery(external, Math.max(start, listenFrom - error), limit + error, frames, rate, base, tolerance);
            for (const key of ['onset', 'level']) {
                const item = measured[key];
                if ((item.status === 'pass' && inner[key].status !== 'pass') ||
                    (item.status === 'fail' && outer[key].status !== 'fail')) {
                    measured[key] = { ...item, ...unknown('The acoustic evidence overlaps the event or deadline uncertainty') };
                }
            }
        }
        const { onset, level } = measured;
        if (!confirmedRoute) {
            result.externalObservation = { interval: [listenFrom, Math.min(limit, frames)], firstSound: onset, recoveredLevel: level };
        } else {
            checks.firstSound = onset;
            checks.recoveredLevel = level;
        }
        for (const [item, frame] of [[onset, onset.window?.[0]], [level, level.window?.[1]]]) {
            if (frame != null) {
                item.secondsFromRelease = validFrame(release) ? (frame - release) / rate : null;
                item.secondsFromRouteReturn = confirmedRoute ? (frame - routeReady) / rate : null;
                item.secondsFromAction = (frame - returnAction) / rate;
                item.eventTimeErrorSeconds = error / rate;
                if (transient && validFrame(e.gain)) item.secondsFromGain = (frame - e.gain) / rate;
            }
        }
        if (onset.status === 'pass') {
            const after = edge(external, onset.window[0], Math.min(frames, limit, onset.window[0] + 2 * rate), rate, false);
            checks.firstExternal = after;
            if (before.status === 'fail' || after.status === 'fail') checks.sourcePosition = verdict(false, { before, after });
            else if (before.status === 'pass' && after.status === 'pass') {
                const expected = before.position + (continuous ? (after.recordFrame - before.recordFrame) / rate : 0);
                checks.sourcePosition = compareToEdge(after, [{ frame: after.recordFrame, position: after.position }], expected, 2 * error / rate);
            }
            if (m.scenario === 'os-mute') {
                const pairs = [before, after].map(a => ({ frame: a.recordFrame, heard: a.position,
                    displayed: displayedPosition(rows, a.recordFrame, m.track, rate) }));
                checks.displayedAtSound = pairs.some(p => isPosition(p.heard) && isPosition(p.displayed) && Math.abs(p.heard - p.displayed) > 1 + 2 * error / rate)
                    ? verdict(false, { readings: pairs }) : pairs.every(p => isPosition(p.heard) && isPosition(p.displayed) && Math.abs(p.heard - p.displayed) <= 1 - 2 * error / rate)
                        ? verdict(true, { readings: pairs }) : unknown('No matching Player or Service position at acoustic edge', { readings: pairs });
            }
        }
    }
    const displayAfter = transient ? e.gain : manual ? returnAction : restart ?? returnAction;
    const during = stateChecks(m, rows, intervalEnd, displayAfter, observedEnd, checks, rate, result.externalObservation?.firstSound ?? checks.firstSound);
    if (continuous) {
        const group = m.scenario === 'screen' ? rows : during;
        const readings = group.filter(r => r.surface === 'player' && r.playing === true && r.track === m.track && named(m.track) && isPosition(r.position));
        const a = m.scenario === 'screen' ? readings.findLast(r => r.frame <= start - 2 * error) : readings[0];
        const b = m.scenario === 'screen' ? readings.find(r => r.frame >= eventEnd + 2 * error) : readings.at(-1);
        if (a && b && b.frame - a.frame >= rate) {
            const advance = b.position - a.position;
            const difference = Math.abs(advance - (b.frame - a.frame) / rate);
            const details = { readings: [a, b] };
            checks.displayProgress = advance > 0 && difference > 1 - 2 * error / rate && difference <= 1 + 2 * error / rate
                ? unknown('Position advance overlaps clock uncertainty', details) : verdict(advance > 0 && difference <= 1, details);
        }
    }
    return finish();
}
