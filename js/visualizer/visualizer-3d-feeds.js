// Feeds turn an analysis into the rows of values that FieldContent draws.
import { createBallistics, stepBallistics } from './visualizer-ballistics.js';
import { HISTORY_POINTS, HISTORY_RATE, HISTORY_ROWS } from './visualizer-gl-parts.js';

const clampUnit = value => value < 0 ? 0 : value > 1 ? 1 : value;
export const HALT = .25; // Seconds without news after which the input counts as silent.

/**
 * The base of all feeds. A feed for values that arrive as one frame at a time only has to write measure().
 * Values are 0 to 1, or -1 to 1 when `signed`. A mark is a number that selects a color of its own, or 0.
 */
class LiveFeed {
    constructor(wrap, signed = false) {
        this.wrap = wrap; // How the positions close on a round layout: 'mirror', 'gap', or 'cyclic'.
        this.signed = signed;
        this.previous = new Float32Array(HISTORY_POINTS * 2);
    }

    /** Prepares the analyzer's plugin once. */
    setup() {}

    /** Writes the values of this moment to `live` as [value, mark] pairs, one per point at (i + .5) / 256. */
    measure() {}

    /** Bars or ribbons side by side. */
    lanes(item) {
        return item.params.bc ?? 64;
    }

    /** The MIDI notes at both ends of the positions, for the keyboard and the note colors. */
    midiRange() {
        return [0, 1];
    }

    /** Grid lines along the time, as [position, strength]. */
    divisions() {
        return [];
    }

    /** Labels at the front, as [position, text]. */
    labels() {
        return [];
    }

    /** Fills the live row, and the history rows that became due since the last picture. */
    advance(content, item, analyzer, time) {
        const { history } = content;
        const { previous } = this;
        const { live } = history;
        const since = history.time;
        const [first, last] = history.advance(time);
        previous.set(live);
        this.measure(live, item, analyzer, history.time - (since ?? time), content);
        for (let number = first; number <= last; number++) {
            const row = history.row(number);
            if (time - since > .5) {
                row.fill(0);
                continue;
            }
            const progress = (number / HISTORY_RATE - since) / (time - since);
            for (let i = 0; i < row.length; i += 2) {
                const before = previous[i];
                row[i] = before + (live[i] - before) * progress;
                row[i + 1] = live[i] > before ? live[i + 1] : previous[i + 1];
            }
        }
    }
}

const LOWEST_FREQUENCY = 20;
const CELL_SCALE = 2047 / Math.log(2000); // Cells of the spectrum per natural octave, from 20 Hz to 40 kHz.
const LOWEST_LEVEL = -84;
const HIGHEST_LEVEL = -14;
const frequencyMidi = frequency => 69 + 12 * Math.log2(frequency / 440);

// The power keeps the noise floor low, so that the peaks stand out and the rows behind stay in sight.
const heightOf = decibels => clampUnit((decibels - LOWEST_LEVEL) / (HIGHEST_LEVEL - LOWEST_LEVEL)) ** 1.5;
// 0 up to 1 kHz, and 1 from 8 kHz.
const trebleAt = (point, octaves) =>
    clampUnit(((point + .5) / HISTORY_POINTS * octaves - Math.log2(1000 / LOWEST_FREQUENCY)) / 3);

export class SpectrumFeed extends LiveFeed {
    constructor() {
        super('mirror');
        this.levels = createBallistics(HISTORY_POINTS, false);
        this.raw = new Float32Array(HISTORY_POINTS);
        this.heights = new Float32Array(HISTORY_POINTS);
        this.bass = 0;
        this.struck = -1;
    }

    setup(plugin) {
        plugin.sc = 'log-hq';
    }

    midiRange(item) {
        return [frequencyMidi(LOWEST_FREQUENCY), frequencyMidi(item.params.mf)];
    }

    positionOf(frequency, item) {
        return Math.log(frequency / LOWEST_FREQUENCY) / Math.log(item.params.mf / LOWEST_FREQUENCY);
    }

    divisions(item) {
        const lines = [];
        for (let decade = 10; decade < item.params.mf; decade *= 10) {
            for (let digit = 1; digit < 10; digit++) {
                const u = this.positionOf(decade * digit, item);
                if (u > 0 && u < 1) lines.push([u, digit === 1 ? .8 : .28]);
            }
        }
        return lines;
    }

    labels(item) {
        return [[100, '100'], [1000, '1k'], [10000, '10k']]
            .map(([frequency, text]) => [this.positionOf(frequency, item), text]).filter(([u]) => u < .97);
    }

    measure(live, item, analyzer, seconds, content) {
        const snapshot = analyzer.plugin.dspSpectrumSnapshot;
        const { raw, levels, heights } = this;
        const { time } = content.history;
        if (snapshot !== this.snapshot) {
            this.snapshot = snapshot;
            this.arrival = time;
            const cells = snapshot?.current;
            const step = CELL_SCALE * Math.log(item.params.mf / LOWEST_FREQUENCY) / HISTORY_POINTS;
            for (let i = 0; i < HISTORY_POINTS; i++) {
                let highest = -Infinity;
                for (let cell = Math.floor(i * step + .5), end = Math.floor((i + 1) * step + .5); cell < end; cell++) {
                    if (cells?.[cell] > highest) highest = cells[cell];
                }
                raw[i] = highest;
            }
            this.followBass(item, content);
        } else if (!(time - this.arrival < HALT)) raw.fill(-Infinity);
        stepBallistics(levels, raw, seconds, item.params.cf);
        for (let i = 0; i < HISTORY_POINTS; i++) heights[i] = heightOf(levels.cur[i]);
        const octaves = Math.log2(item.params.mf / LOWEST_FREQUENCY);
        for (let pass = 0; pass < 2; pass++) {
            for (let i = 1; i < HISTORY_POINTS; i++) this.spread(i, i - 1, octaves);
            for (let i = HISTORY_POINTS - 2; i >= 0; i--) this.spread(i, i + 1, octaves);
        }
        for (let i = 0; i < HISTORY_POINTS; i++) {
            const change = heights[i] - live[i * 2];
            const calm = trebleAt(i, octaves);
            const pace = 1 - calm * Math.exp(-seconds / .12);
            live[i * 2] += change * (change > 0 ? pace + (1 - pace) * clampUnit(change / .15) : pace);
        }
    }

    // Above 1 kHz the detail turns more and more into noise, so neighbors join into wider ridges.
    spread(point, neighbor, octaves) {
        const { heights } = this;
        const width = trebleAt(point, octaves) * HISTORY_POINTS / octaves * .03;
        heights[point] += (heights[neighbor] - heights[point]) * width / (1 + width);
    }

    // A sudden rise between 30 and 120 Hz sends out a ripple.
    followBass(item, { ripples, history: { time } }) {
        let level = 0;
        let peak = 0;
        const end = Math.floor(this.positionOf(120, item) * HISTORY_POINTS);
        for (let i = Math.floor(this.positionOf(30, item) * HISTORY_POINTS); i < end; i++) {
            const value = heightOf(this.raw[i]);
            if (value > level) {
                level = value;
                peak = i;
            }
        }
        if (level - this.bass > .1 && level > .25 && !(time - this.struck < .2 && time >= this.struck)) {
            this.struck = time;
            ripples.add((peak + .5) / HISTORY_POINTS, time, level);
        }
        this.bass += (level - this.bass) * (level > this.bass ? .5 : .15);
    }
}

const COLUMN_SECONDS = 10 / 1024;
// The note analysis has five pitches for each of the piano keys, and the lowest key is this MIDI note.
export const KEYS = 88;
export const LOWEST_KEY = 21;
const PITCHES = KEYS * 5;
const RELEASE = .85; // What remains of an ended note after one history row.

// Bars and ribbons show the exact extent of a note. As terrain, a note is a round ridge that sinks at its end.
const isRounded = ({ params: { shape } }) => shape === 'lines' || shape === 'surface';

function release(row, before, remaining) {
    for (let i = 0; i < row.length; i += 2) {
        const value = before[i] * remaining;
        if (value <= row[i] || value < .004) continue;
        row[i] = value;
        row[i + 1] = before[i + 1];
    }
}

export class NotesFeed extends LiveFeed {
    constructor() {
        super('gap');
        this.levels = new Float32Array(KEYS);
        this.marks = new Uint8Array(KEYS);
        this.ends = new Float64Array(HISTORY_ROWS); // The plugin's column in which each history row ends.
        this.held = new Float32Array(KEYS); // The newest value of each key.
    }

    setup(plugin) {
        plugin.setParameters({ ts: 10 });
    }

    lanes({ params }) {
        return params.mx - params.mn + 1;
    }

    midiRange({ params }) {
        return [params.mn - .5, params.mx + .5];
    }

    divisions(item) {
        const count = this.lanes(item);
        return Array.from({ length: count + 1 }, (_, i) => [i / count, (item.params.mn + i) % 12 === 0 ? .8 : .16]);
    }

    labels(item) {
        const count = this.lanes(item);
        return Array.from({ length: count }, (_, i) => item.params.mn + i).filter(midi => midi % 12 === 0)
            .map(midi => [(midi - item.params.mn + .5) / count, `C${midi / 12 - 1}`]);
    }

    advance(content, item, { plugin, sourceKind }, time) {
        const { history } = content;
        const { live } = history;
        const { ends } = this;
        const { mn, mx } = item.params;
        const since = history.time;
        const [first, last] = history.advance(time);
        const position = plugin.columnSerial + plugin.columnPhase;
        const newest = plugin.columnSerial - 1;
        // The column of the start of a MIDI song. Every rebuilt history ends in the same column, so only this one moves.
        const origin = position - (plugin.midiPosition ?? NaN) / COLUMN_SECONDS;
        const rounded = isRounded(item);
        const source = `${sourceKind} ${mn} ${mx} ${rounded}`;
        // A cleared or rebuilt plugin history, another range or another form invalidates every row.
        const rebuilt = since === null || since > time || newest < this.newest || Math.abs(origin - this.origin) > .5 ||
            source !== this.source;
        let changed = newest;
        if (rebuilt) {
            this.source = source;
            this.moved = time;
            changed = -1;
            for (let number = last - HISTORY_ROWS + 1; number <= last; number++) {
                ends[(number + HISTORY_ROWS * 2) % HISTORY_ROWS] = position - (time - number / HISTORY_RATE) / COLUMN_SECONDS;
            }
        } else {
            if (position !== this.position) this.moved = time;
            // Detections of the last frames can still be corrected, and the newest column can be amended.
            changed = Math.min(this.newest, this.firstOpen, newest);
            for (let number = first; number <= last; number++) {
                const progress = (number / HISTORY_RATE - since) / (time - since);
                ends[number % HISTORY_ROWS] = time - this.moved > HALT ? -1 : this.position + (position - this.position) * progress;
            }
        }
        let oldest = last - HISTORY_ROWS + 1;
        if (!rebuilt) {
            for (let number = first - 1; number >= oldest; number--) {
                const end = ends[(number + HISTORY_ROWS * 2) % HISTORY_ROWS];
                if (end < 0 || end <= changed) oldest = number + 1;
            }
        }
        for (let number = oldest; number <= last; number++) {
            const end = ends[(number + HISTORY_ROWS * 2) % HISTORY_ROWS];
            const row = history.row(number);
            row.fill(0);
            if (end >= 0) {
                const start = Math.max(ends[(number - 1 + HISTORY_ROWS * 2) % HISTORY_ROWS], end - 6);
                this.write(row, plugin, sourceKind, item, Math.floor(start), Math.floor(end));
            }
            if (rounded && number > last - HISTORY_ROWS + 1) release(row, history.row(number - 1), RELEASE);
        }
        live.fill(0);
        this.levels.fill(0);
        if (newest >= 0 && time - this.moved <= HALT) this.write(live, plugin, sourceKind, item, newest, newest + 1);
        if (rounded) release(live, history.row(last), RELEASE ** (time * HISTORY_RATE - last));
        if (!rebuilt) this.strike(item, content, time);
        this.held.set(this.levels);
        this.position = position;
        this.newest = newest;
        this.origin = origin;
        this.firstOpen = plugin.frameRecords[0]?.start ?? newest;
    }

    // Writes the highest values of the columns from `start` to before `end`; at least of the last one.
    write(row, plugin, sourceKind, item, start, end) {
        const { levels, marks } = this;
        const { mn, mx } = item.params;
        const { history, levelHistory, midiChannelHistory } = plugin;
        const columns = history.length / PITCHES;
        const midi = sourceKind === 'midi';
        const count = mx - mn + 1;
        if (start >= end) start = end - 1;
        if (start < plugin.columnSerial - columns) start = plugin.columnSerial - columns;
        if (start < 0) start = 0;
        if (end > plugin.columnSerial) end = plugin.columnSerial;
        levels.fill(0);
        for (let serial = start; serial < end; serial++) {
            const column = serial % columns;
            for (let key = 0; key < count; key++) {
                const index = column * PITCHES + (mn - LOWEST_KEY + key) * 5;
                let best = index;
                for (let fine = 1; fine < 5; fine++) if (history[index + fine] > history[best]) best = index + fine;
                if (!history[best]) continue;
                const value = midi ? levelHistory[best] : history[best] * levelHistory[best];
                if (value <= levels[key]) continue;
                levels[key] = value;
                marks[key] = midiChannelHistory?.[column * KEYS + mn - LOWEST_KEY + key] ?? 0;
            }
        }
        const rounded = isRounded(item);
        for (let i = 0; i < HISTORY_POINTS; i++) {
            const at = (i + .5) * count / HISTORY_POINTS;
            const key = Math.floor(at);
            if (rounded) {
                // A round ridge that runs out over the keys beside it.
                for (let near = key > 0 ? key - 1 : 0; near <= key + 1 && near < count; near++) {
                    const value = levels[near] && levels[near] * Math.exp(-3 * (at - near - .5) ** 4);
                    if (value <= row[i * 2]) continue;
                    row[i * 2] = value;
                    row[i * 2 + 1] = marks[near];
                }
                continue;
            }
            // A ridge exactly as wide as its lane.
            if (!levels[key]) continue;
            const profile = 1.25 * Math.sin(Math.PI * (at - key));
            row[i * 2] = levels[key] * (profile < 1 ? profile : 1);
            row[i * 2 + 1] = marks[key];
        }
    }

    // The start of a note flashes and sends out a ripple, a wide one from a low note.
    strike(item, { flashes, ripples }, time) {
        const count = this.lanes(item);
        for (let key = 0; key < count; key++) {
            const level = this.levels[key];
            const before = this.held[key];
            if (level < .15 || level - before < .12 || before > .1 && level < before * 1.6) continue;
            const u = (key + .5) / count;
            const mark = this.marks[key];
            flashes.add(u, time, level, mark);
            ripples.add(u, time, item.params.mn + key < 48 ? level : level * .5, mark);
        }
    }
}

// How far a capture may move to fit the wave before, in points and in seconds: enough to line up the peaks of
// a short view, and too little to put the beats of a long view out of their places.
const LONGEST_SHIFT = 96;
const LONGEST_SHIFT_SECONDS = .025;
const MOST_AVERAGED = 8; // Samples per point.
const SHORTEST_PERIOD = 12;
const SEAM = 6; // Points over which a repeated period gives way to the wave before.
const WAVE_SECONDS = .25; // How long an unlike wave takes to replace the one before it.
const energyOf = wave => wave.reduce((sum, value) => sum + value * value, 0);

// How alike `wave` is to `other` from `offset` on: 1 for the same form at any height.
function likeness(wave, other, offset) {
    const end = offset < 0 ? HISTORY_POINTS : HISTORY_POINTS - offset;
    let product = 0;
    let before = 0;
    let after = 0;
    for (let i = offset < 0 ? -offset : 0; i < end; i++) {
        product += wave[i] * other[i + offset];
        before += wave[i] ** 2;
        after += other[i + offset] ** 2;
    }
    return before * after > 0 ? product / Math.sqrt(before * after) : 0;
}

// The offset at which both are most alike. A shorter one wins over a slightly better one.
function bestOffset(wave, other, first, last) {
    let best = -Infinity;
    let found = 0;
    for (let offset = first; offset <= last; offset++) {
        const score = likeness(wave, other, offset) - .001 * (offset < 0 ? -offset : offset);
        if (score > best) {
            best = score;
            found = offset;
        }
    }
    return found;
}

/** The waveform from the left to the right end of the display time, measured in the height of the level `dl`. */
export class OscilloscopeFeed extends LiveFeed {
    constructor() {
        super('mirror', true);
        this.wave = new Float32Array(HISTORY_POINTS);
        this.fresh = new Float32Array(HISTORY_POINTS);
    }

    divisions() {
        return Array.from({ length: 9 }, (_, i) => [(i + 1) / 10, i === 4 ? .8 : .28]);
    }

    labels({ params: { dt } }) {
        return [0, .5, .9].map(u => [u, `${Math.round(u * dt * 1e5) / 100} ms`]);
    }

    measure(live, { params: { dt, dl } }, { arrivals, plugin: { scopeSnapshot: snapshot } }, seconds, { history: { time } }) {
        const { wave } = this;
        // The captures of a steady tone or of silence are all the same, and the analyzer keeps its snapshot for them.
        if (arrivals !== this.arrivals) {
            this.fresh.fill(0);
            if (snapshot) this.readWave(snapshot);
            this.joinWave(time - this.arrival, dt);
            this.arrivals = arrivals;
            this.arrival = time;
        } else if (!(time - this.arrival < dt + HALT)) wave.fill(0);
        const gain = 10 ** (-dl / 20);
        for (let i = 0; i < HISTORY_POINTS; i++) {
            const value = wave[i] * gain;
            live[i * 2] = value < -1 ? -1 : value > 1 ? 1 : value;
        }
    }

    // A point averages the few samples it covers. In a longer capture it keeps the one farthest from zero,
    // so that fast waves do not cancel out.
    readWave({ captureSampleCount, triggered, triggerOffsetInSnapshot, values, sampleIndices, extrema }) {
        const { fresh } = this;
        const start = triggered ? triggerOffsetInSnapshot : 0;
        const step = captureSampleCount / HISTORY_POINTS;
        if (values && !sampleIndices && step <= MOST_AVERAGED) {
            const last = values.length - 1;
            const count = Math.ceil(step);
            for (let i = 0; i < HISTORY_POINTS * count; i++) {
                const at = start + (i + .5) / count * step;
                const before = Math.floor(at);
                if (before > last) return;
                const next = values[before < last ? before + 1 : last];
                fresh[Math.floor(i / count)] += (values[before] + (next - values[before]) * (at - before)) / count;
            }
            return;
        }
        const source = values ?? extrema;
        for (let i = 0; i < source.length; i++) {
            const sample = sampleIndices ? sampleIndices[i]
                : values ? i : ((i >> 1) + .5) * 2 * captureSampleCount / extrema.length;
            const point = Math.floor((sample - start) / step);
            if (point >= 0 && source[i] ** 2 > fresh[point] ** 2) fresh[point] = source[i];
        }
    }

    // A trigger starts each capture in another phase of the music, so it moves to where it fits the wave before.
    // What still differs passes over within a few captures: the wave keeps its peaks in place and changes its
    // form slowly, at the full height of the newest capture. A capture that fits, repeats a clear period or is
    // suddenly louder shows at once.
    joinWave(interval, displayTime) {
        const { wave, fresh } = this;
        const reach = Math.min(LONGEST_SHIFT, Math.round(LONGEST_SHIFT_SECONDS / displayTime * HISTORY_POINTS));
        const shift = bestOffset(wave, fresh, -reach, reach);
        const period = bestOffset(fresh, fresh, SHORTEST_PERIOD, HISTORY_POINTS * .75);
        const pace = interval > 0 ? 1 - Math.exp(-interval / WAVE_SECONDS) : 1;
        const before = energyOf(wave);
        const energy = energyOf(fresh);
        const rise = clampUnit(Math.sqrt(energy / before) - 1.3);
        const familiar = clampUnit((likeness(wave, fresh, shift) - .85) / .1);
        const haste = rise > familiar ? rise : familiar;
        const periodic = clampUnit((likeness(fresh, fresh, period) - .95) / .04);
        for (let i = 0; i < HISTORY_POINTS; i++) {
            const at = i + shift;
            const beyond = at < 0 ? -at : at - HISTORY_POINTS + 1;
            const seam = haste * (beyond > 0 ? clampUnit(1 - beyond / SEAM) : 1);
            wave[i] += (this.freshAt(at, period) - wave[i]) * (pace + (1 - pace) * (seam > periodic ? seam : periodic));
        }
        const mixed = energyOf(wave);
        const gain = mixed > 0 ? Math.sqrt((energy > before ? energy : before + (energy - before) * pace) / mixed) : 0;
        for (let i = 0; i < HISTORY_POINTS; i++) wave[i] *= gain;
    }

    // Beyond its ends a capture repeats its last period, without a step.
    freshAt(at, period) {
        const { fresh } = this;
        const last = HISTORY_POINTS - 1;
        if (at >= 0 && at <= last) return fresh[at];
        const end = at < 0 ? 0 : last;
        const inward = at < 0 ? period : -period;
        let inside = at + inward;
        while (inside < 0 || inside > last) inside += inward;
        return fresh[inside] + (fresh[end] - fresh[end + inward]) * Math.exp(-((at - end) ** 2) / 200);
    }
}

const DIRECTIONS = 180; // Opposite directions are the same line of the stereo field.
const SPREAD = 5; // The width of one direction, in degrees.
const LOWEST_STEREO = -48;
const HIGHEST_STEREO = 12; // Full scale on both sides, and the sum of its close directions.
const STEREO_RANGE = 12; // Directions this far below the loudest one stay flat, in dB.
const REACH = SPREAD * 6 + 1; // Directions that make up one point.
const firstDirection = point => Math.floor((point + .5) / HISTORY_POINTS * DIRECTIONS) - SPREAD * 3;
const REACH_WEIGHTS = Float32Array.from({ length: HISTORY_POINTS * REACH }, (_, i) => {
    const point = Math.floor(i / REACH);
    const direction = firstDirection(point) + i % REACH;
    return Math.exp(-.5 * ((direction - (point + .5) / HISTORY_POINTS * DIRECTIONS) / SPREAD) ** 2);
});

/** The level in every direction of the stereo field: 0 and 1 are out of phase, .25 is left, .5 the middle, .75 right. */
export class StereoFeed extends LiveFeed {
    constructor() {
        super('cyclic');
        this.levels = createBallistics(HISTORY_POINTS, false);
        this.raw = new Float32Array(HISTORY_POINTS);
        this.energy = new Float32Array(DIRECTIONS);
    }

    divisions() {
        return Array.from({ length: 16 }, (_, i) => [i / 16, i % 4 ? .28 : .8]);
    }

    labels() {
        return [[.25, 'L'], [.5, 'C'], [.75, 'R']];
    }

    measure(live, item, { plugin: { dspStereoFieldSnapshot: snapshot } }, seconds, { history: { time } }) {
        const { raw, levels } = this;
        if (snapshot !== this.snapshot) {
            this.snapshot = snapshot;
            this.arrival = time;
            if (snapshot) this.readField(snapshot.peakBuffer);
            else raw.fill(-Infinity);
        } else if (!(time - this.arrival < HALT)) raw.fill(-Infinity);
        stepBallistics(levels, raw, seconds, 1.6);
        const approach = 1 - Math.exp(-seconds / .1);
        const loudest = levels.cur.reduce((best, level) => level > best ? level : best, -Infinity);
        // The form shows how far a direction stays below the loudest one, and its size how loud the sound is.
        const size = clampUnit((loudest - LOWEST_STEREO) / (HIGHEST_STEREO - LOWEST_STEREO)) ** .7;
        for (let i = 0; i < HISTORY_POINTS; i++) {
            const value = size && size * clampUnit(1 + (levels.cur[i] - loudest) / STEREO_RANGE) ** 2.5;
            live[i * 2] += (value - live[i * 2]) * approach;
        }
    }

    // Fourth powers let the loudest direction lead, without edges between neighbors.
    readField(peaks) {
        const { raw, energy } = this;
        for (let i = 0; i < DIRECTIONS; i++) {
            const peak = peaks[i] > peaks[i + DIRECTIONS] ? peaks[i] : peaks[i + DIRECTIONS];
            energy[i] = peak ** 4;
        }
        for (let i = 0; i < HISTORY_POINTS; i++) {
            const first = firstDirection(i) + DIRECTIONS;
            let sum = 0;
            for (let j = 0; j < REACH; j++) sum += energy[(first + j) % DIRECTIONS] * REACH_WEIGHTS[i * REACH + j];
            raw[i] = 5 * Math.log10(sum);
        }
    }
}
