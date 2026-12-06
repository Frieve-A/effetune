// All frame intervals are on the recorder clock. Acoustic positions are seconds in the stimulus.
export const unknown = (reason, details = {}) => ({ status: 'indeterminate', reason, ...details });
export const verdict = (ok, details = {}) => ({ status: ok ? 'pass' : 'fail', ...details });
const span = (frame, length) => [frame, frame + length];

function* starts(from, until, rate, length = rate / 50, firstIndex = 0) {
    for (let n = firstIndex; ; n++) {
        // Rounding the absolute offset avoids cumulative drift at 44.1 kHz.
        const frame = from + Math.round(n * rate / 200);
        if (frame + length > until) return;
        yield frame;
    }
}

// A window at w covers pulse starts [w - (pulse - window), w].
function pulseCoverage(first, last, margin) {
    let next = first;
    const gaps = [];
    return {
        include(frame) {
            const lower = frame - margin;
            if (lower > next && next <= last) gaps.push([next, Math.min(last, lower - 1)]);
            next = Math.max(next, frame + 1);
        },
        missing() {
            return next <= last ? [...gaps, [next, last]] : gaps;
        }
    };
}

export function silence(meter, from, until, rate, startError = 0, endError = startError) {
    const length = rate / 50, pulse = Math.round(rate / 40);
    const outerStart = from - startError, outerEnd = until + endError;
    if (!meter || outerEnd - outerStart < pulse) return unknown('Missing channel, controls or observation interval');
    const sensitivity = pulseCoverage(outerStart, outerEnd - pulse, pulse - length);
    const absent = pulseCoverage(outerStart, outerEnd - pulse, pulse - length);
    let firstDetection = null, boundaryDetection = null;
    const firstIndex = -Math.ceil(startError * 200 / rate);
    for (const f of starts(from, outerEnd, rate, length, firstIndex)) {
        if (f < outerStart || f < 0) continue;
        const p = meter.pilot(f);
        if (!p?.qualified) continue;
        sensitivity.include(f);
        if (p.detected) {
            if (f >= from + startError && f + length <= until - endError) firstDetection ??= span(f, length);
            else boundaryDetection ??= span(f, length);
        } else absent.include(f);
    }
    const missingStarts = sensitivity.missing();
    const evidence = { interval: [from, until], possibleInterval: [outerStart, outerEnd],
        firstDetection: firstDetection ?? boundaryDetection, undetectableStarts: missingStarts };
    if (firstDetection) return verdict(false, evidence);
    if (boundaryDetection) {
        const unresolvedSilentStarts = absent.missing();
        if (unresolvedSilentStarts.length) return unknown('Detected sound overlaps an uncertain event boundary',
            { ...evidence, unresolvedSilentStarts });
    }
    return missingStarts.length ? unknown('Unqualified 25 ms pulse starts', evidence) : verdict(true, evidence);
}

function bounds(p) {
    return p && p.measured.map((a, k) => [Math.max(0, a - p.background[k]), a + p.background[k]]);
}

function ratios(p, base) {
    if (!p || !base) return null;
    return bounds(p).map(([lo, hi], k) => base[k][0] > 0 ? [lo / base[k][1], hi / base[k][0]] : null);
}

function band(ranges, tolerance, target = 1) {
    if (!ranges || !tolerance) return 'indeterminate';
    const factor = 10 ** (tolerance / 20);
    if (ranges.some(r => r && (r[1] < target / factor || r[0] > target * factor))) return 'fail';
    if (ranges.every(r => r && r[0] >= target / factor && r[1] <= target * factor)) return 'pass';
    return 'indeterminate';
}

export function reference(meter, start, rate) {
    if (!meter || start < rate) return null;
    const short = [[Infinity, 0], [Infinity, 0]];
    for (const f of starts(start - rate, start, rate)) {
        const p = meter.pilot(f);
        if (!p?.qualified || !p.detected) return null;
        for (const [k, [lo, hi]] of bounds(p).entries()) {
            short[k][0] = Math.min(short[k][0], lo);
            short[k][1] = Math.max(short[k][1], hi);
        }
    }
    const long = bounds(meter.pilot(start - rate, rate));
    return long ? { short, long } : null;
}

export function recovery(meter, from, until, recordedEnd, rate, base, tolerance) {
    const length = rate / 50;
    let first = null, ambiguousFirst = false, possible = null, definite = null;
    let possibleEnd = false, level = null, measuredRange = null;
    const observedEnd = Math.min(until, recordedEnd);
    if (meter) for (const f of starts(from, observedEnd, rate)) {
        const p = meter.pilot(f);
        if (first === null) {
            if (!p?.qualified) ambiguousFirst = true;
            else if (p.detected) first = f;
        }
        const state = !p?.qualified ? 'indeterminate' : !p.detected ? 'fail' : band(ratios(p, base?.short), tolerance);
        possible = state === 'fail' ? null : possible ?? f;
        definite = state === 'pass' ? definite ?? f : null;
        const end = f + length, candidate = end - rate;
        if (possible === null || candidate < possible || (possibleEnd && (definite === null || candidate < definite))) continue;
        const ranges = ratios(meter.pilot(candidate, rate), base?.long);
        const whole = band(ranges, tolerance);
        measuredRange = ranges;
        if (whole === 'fail') continue;
        possibleEnd = true;
        if (whole === 'pass' && definite !== null && candidate >= definite) {
            level = verdict(true, { window: [candidate, end], amplitudeRatios: ranges });
            break;
        }
    }
    const complete = !!meter && observedEnd === until;
    const firstWindow = first === null ? null : span(first, length);
    const onset = ambiguousFirst || (!complete && first === null) ? unknown('First sound may be masked or missing', { window: firstWindow })
        : verdict(first !== null, { window: firstWindow });
    if (!level && first !== null && first + length + rate <= observedEnd) {
        measuredRange ??= ratios(meter.pilot(first + length, rate), base?.long);
    }
    level ??= !complete || possibleEnd || !base || !tolerance
        ? unknown('A full second of normal level could not be resolved', { amplitudeRatios: measuredRange })
        : verdict(false, { interval: [from, until], amplitudeRatios: measuredRange });
    return { onset, level };
}

export function duckLevel(meter, frame, rate, base, tolerance, system) {
    if (!meter || !Number.isSafeInteger(frame) || !base || !tolerance) return unknown('Missing stable duck or reference interval');
    const measurement = meter.pilot(frame, rate);
    const ranges = ratios(measurement, base.long);
    const details = { window: span(frame, rate), amplitudeRatios: ranges, pilotAmplitudeRanges: bounds(measurement), toleranceDb: tolerance };
    if (!system) return { status: band(ranges, tolerance, 0.2), ...details };
    if (!ranges?.every(r => r && r[0] > 0 && 10 * Math.log10(r[1] / r[0]) <= tolerance)) {
        return unknown('OS attenuation is unresolved at the pickup precision', details);
    }
    if (ranges.some(r => r[0] > 1)) return verdict(false, details);
    return ranges.every(r => r[1] < 1) ? verdict(true, details) : unknown('The gain range includes unity', details);
}

// The stable second measures attenuation. The rest of the event must also
// contain detectable playback, even when its absolute gain changes over time.
export function duckContinuity(meter, from, until, rate, clockErrorFrames = 0, { stableDuck, appReference, toleranceDb } = {}) {
    const length = rate / 50;
    if (!meter || until - from < length) return unknown('Missing duck recording');
    const referenceResolved = stableDuck?.pilotAmplitudeRanges?.every(([lo, hi]) =>
        lo > 0 && 10 * Math.log10(hi / lo) <= stableDuck.toleranceDb);
    const fixedMinimum = toleranceDb > 0 && appReference?.every(range => range[0] > 0)
        ? appReference.map(([lo]) => 0.2 * lo / 10 ** (toleranceDb / 20)) : null;
    let unresolved = null;
    for (const f of starts(from, until, rate)) {
        const p = meter.pilot(f);
        const amplitudes = bounds(p);
        const interior = f >= from + clockErrorFrames && f + length <= until - clockErrorFrames;
        if (fixedMinimum) {
            // The app gain has a known lower limit. Test each pilot against it
            // before accepting a detection: background alone can have a nonzero projection.
            if (amplitudes?.every(([lo], k) => lo >= fixedMinimum[k])) continue;
            if (interior && amplitudes?.some(([, hi], k) => hi < fixedMinimum[k])) {
                return verdict(false, { window: span(f, length), pilotAmplitudeRanges: amplitudes, requiredPilotMinima: fixedMinimum });
            }
            unresolved ??= span(f, length);
            continue;
        }
        if (p?.qualified && p.detected) continue;
        // A deep OS duck can lie below the calibrated leakage threshold while
        // both tones still separate from the matched control with measured precision.
        if (referenceResolved && amplitudes?.every(([lo, hi]) =>
            lo > 1e-12 && 10 * Math.log10(hi / lo) <= stableDuck.toleranceDb)) continue;
        // Below sensitivity, a possible weaker tone is an unresolved observation.
        // A zero upper bound on both pilots independently excludes audible playback.
        if (interior && p?.qualified && amplitudes?.every(([, hi]) => hi <= 1e-12)) {
            return verdict(false, { window: span(f, length), pilotAmplitudeRanges: amplitudes });
        }
        unresolved ??= span(f, length);
    }
    return unresolved ? unknown('Continuous ducked sound could not be confirmed', { window: unresolved })
        : verdict(true, { interval: [from, until] });
}

export function screenLevel(meter, start, end, rate, base) {
    if (!meter || !base) return unknown('Missing channel or reference level');
    const length = rate / 50, limit = rate / 20;
    let definite = null, possible = null, unresolved = null;
    for (const f of starts(start, end, rate)) {
        const p = meter.pilot(f);
        const ranges = p?.qualified && ratios(p, base.short);
        const low = ranges && ranges.every(r => r && r[1] <= 0.1);
        const maybeLow = !ranges || ranges.every(r => !r || r[0] <= 0.1);
        definite = low ? definite ?? f : null;
        possible = maybeLow ? possible ?? f : null;
        if (definite !== null && f + length - definite >= limit) return verdict(false, { window: [definite, f + length] });
        if (possible !== null && f + length - possible + 2 * Math.ceil(rate / 200) >= limit) {
            unresolved ??= [possible, f + length];
        }
    }
    return unresolved ? unknown('A 50 ms level drop cannot be excluded', { window: unresolved }) : verdict(true, { interval: [start, end] });
}

function readClock(meter, f) {
    const p = meter.pilot(f);
    return p?.qualified && p.detected ? meter.clock(f) : { second: null, uncertain: true };
}

function clockDigits(second) {
    return [second % 32, Math.floor(second / 32)];
}

function checkClocks(probes, anchor, rate, clockRate = rate) {
    const length = rate / 50;
    let missing = null;
    for (const [i, row] of probes.entries()) {
        const center = row.frame + length / 2;
        const min = Math.floor(anchor.second + (center - anchor.frame - length) / clockRate);
        const max = Math.floor(anchor.second + (center - anchor.frame + length) / clockRate);
        if (row.second === null) {
            const low = clockDigits(min), high = clockDigits(max);
            if (row.digits?.some((d, k) => d.value !== null && d.value !== low[k] && d.value !== high[k])) {
                return verdict(false, { frame: row.frame, digits: row.digits, expected: [min, max] });
            }
            const fitsBoundary = !row.uncertain && max === min + 1 && probes[i - 1]?.second === min
                && probes[i + 1]?.second === max && row.digits?.every((d, k) => d.value !== null
                    || (low[k] !== high[k] && d.supported.includes(low[k]) && d.supported.includes(high[k])));
            if (!fitsBoundary) missing ??= row.frame;
        } else if (row.second < min || row.second > max || (i && probes[i - 1].second != null && row.second < probes[i - 1].second)) {
            return verdict(false, { frame: row.frame, heard: row.second, expected: [min, max] });
        }
    }
    return missing === null ? verdict(true) : unknown('Unreadable source clock', { frame: missing });
}

// Follow the sound immediately adjacent to the interruption/resumption until its first
// local transition. Never infer a position across a masked window or a cut in the sound.
export function edge(meter, boundary, limit, rate, backward) {
    const length = rate / 50, step = backward ? -length : length;
    if (!meter) return unknown('Missing external acoustic evidence');
    let recordFrame = null, previous = null;
    const probes = [];
    for (let f = backward ? boundary - length : boundary;
        backward ? f >= limit : f + length <= limit; f += step) {
        const p = meter.pilot(f);
        if (!p?.qualified) return unknown('Unqualified acoustic edge', { frame: f });
        if (!p.detected) {
            if (!probes.length) continue;
            return unknown('Sound stopped before a clock boundary', { frame: f });
        }
        recordFrame ??= backward ? f + length : f;
        let reading = meter.clock(f), readingFrame = f;
        // A partly silent edge may dilute the code below its minimum amplitude.
        // An overlapping reading is usable only with a quiet outside window,
        // rising pilot levels toward the sound, and no masked or conflicting digit.
        if (!probes.length && reading.second === null && reading.digits?.every(d => !d.masked)) {
            let quietOverlap = false;
            for (let n = 1; n < 4 && !quietOverlap; n++) {
                const outside = meter.pilot(f - Math.sign(step) * Math.round(n * rate / 200));
                if (!outside?.qualified) break;
                quietOverlap = !outside.detected;
            }
            const partial = [reading];
            if (quietOverlap) for (let n = 1; n < 4; n++) {
                const shifted = f + Math.sign(step) * Math.round(n * rate / 200);
                if (backward ? shifted < limit : shifted + length > limit) break;
                const inward = meter.pilot(shifted);
                if (!inward?.qualified || !inward.detected) break;
                const next = meter.clock(shifted);
                if (next.second === null) {
                    if (!next.digits || next.digits.some(d => d.masked)) break;
                    partial.push(next);
                    continue;
                }
                const digits = clockDigits(next.second);
                if (partial.some(r => r.digits.some((d, k) => d.value !== null && d.value !== digits[k]))) {
                    return verdict(false, { frame: f, digits: reading.digits, adjacent: next.second, recordFrame });
                }
                if (inward.measured.every((v, k) => v - inward.background[k] > p.measured[k] + p.background[k])) {
                    reading = next;
                    readingFrame = shifted;
                }
                break;
            }
        }
        const row = { frame: readingFrame, ...reading };
        probes.push(row);
        if (row.second === null) continue;
        if (previous) {
            const delta = (row.second - previous.second) * Math.sign(step);
            if (delta < 0 || delta > Math.ceil((Math.abs(row.frame - previous.frame) + length) / rate)) {
                return verdict(false, { frame: f, heard: row.second, adjacent: previous.second, recordFrame });
            }
            if (delta === 1 && Math.abs(row.frame - previous.frame) <= 2 * length) {
                const anchor = { second: Math.max(row.second, previous.second), frame: (row.frame + previous.frame + length) / 2 };
                const result = checkClocks(backward ? probes.reverse() : probes, anchor, rate);
                return { ...result, recordFrame, position: result.status === 'pass'
                    ? anchor.second + (recordFrame - anchor.frame) / rate : null };
            }
        }
        previous = row;
    }
    return unknown('No adjacent source-second boundary', { recordFrame });
}

export function screenClock(meter, from, until, rate, before) {
    if (!meter || before?.status !== 'pass') return unknown('Missing pre-screen source clock');
    const length = rate / 50, probes = [];
    for (let f = from; f + length <= until; f += length) probes.push({ frame: f, ...readClock(meter, f) });
    if (!probes.length) return unknown('Missing screen recording');
    const anchor = { frame: before.recordFrame, second: before.position };
    let clockRate = rate, later = null;
    // Allow a constant difference between the playback and recording crystals.
    // Fit a single clock to the first and last acoustic anchors, within the ±1 s
    // elapsed-time limit, so intermediate stalls or bursts cannot reset the origin.
    for (let i = probes.length - 1; i >= 0; i--) {
        const row = probes[i];
        if (row.second === null) continue;
        if (later && later.second === row.second + 1 && later.frame - row.frame <= 2 * length) {
            const frame = (later.frame + row.frame + length) / 2;
            const frames = frame - anchor.frame, seconds = later.second - anchor.second;
            if (Math.abs(seconds - frames / rate) > 1) {
                return verdict(false, { frame, heard: later.second, expected: anchor.second + frames / rate, interval: [from, until] });
            }
            if (seconds >= 1) clockRate = frames / seconds;
            break;
        }
        later = row;
    }
    return { ...checkClocks(probes, anchor, rate, clockRate), interval: [from, until] };
}
