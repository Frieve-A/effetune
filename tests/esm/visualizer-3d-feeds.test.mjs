import assert from 'node:assert/strict';
import test from 'node:test';
import { NotesFeed, OscilloscopeFeed, SpectrumFeed, StereoFeed } from '../../js/visualizer/visualizer-3d-feeds.js';
import { HISTORY_POINTS, HistoryTexture } from '../../js/visualizer/visualizer-gl-parts.js';

// Draws snapshots at 60 frames per second and returns the values of the last moment. Each other object is a new arrival.
function run(feed, params, snapshots) {
    const content = { history: new HistoryTexture() };
    let arrivals = 0;
    snapshots.forEach((plugin, i) => {
        if (plugin !== snapshots[i - 1]) arrivals++;
        feed.advance(content, { params }, { plugin, arrivals }, 1 + i / 60);
    });
    return Float32Array.from({ length: HISTORY_POINTS }, (_, i) => content.history.live[i * 2]);
}
// One arrival, after which nothing comes any more.
const hold = (plugin, frames = 14) => Array(frames).fill(plugin);
// The same content arrives with each frame. The analyzer keeps the snapshot that it has.
const repeat = (plugin, frames) => Array.from({ length: frames }, () => ({ ...plugin }));
const assertNear = (actual, expected, tolerance, message) => actual.forEach((value, i) =>
    assert.ok(Math.abs(value - expected[i]) <= tolerance, `${message} at ${i}: ${value} is not ${expected[i]}`));
const largest = values => values.reduce((best, value, i) => value > values[best] ? i : best, 0);

const wave = u => .4 * Math.sin(u * Math.PI * 6) + .08 * Math.sin(u * Math.PI * 14);
const WAVE = Float32Array.from({ length: HISTORY_POINTS }, (_, i) => wave((i + .5) / HISTORY_POINTS) * 2);
const scope = (count, fields) => ({ scopeSnapshot: {
    captureSampleCount: count, triggered: true, triggerOffsetInSnapshot: 0, values: null, sampleIndices: null, extrema: null, ...fields
} });
const raw = (count, of = wave) => scope(count, { values: Float32Array.from({ length: count }, (_, i) => of(i / count)) });
const oscilloscope = (snapshots, dt = .02, dl = 20 * Math.log10(.5)) => run(new OscilloscopeFeed(), { dt, dl }, snapshots);

test('all forms of a captured waveform show the same wave', () => {
    const count = 8192;
    const { values } = raw(count).scopeSnapshot;
    const sampleIndices = Uint32Array.from({ length: 2048 }, (_, i) => (i >> 2) * 16 + [0, 5, 11, 15][i & 3]);
    const extrema = new Float32Array(1024);
    for (let bucket = 0; bucket < 512; bucket++) {
        const part = values.subarray(bucket * 16, (bucket + 1) * 16);
        extrema.set([Math.min(...part), Math.max(...part)], bucket * 2);
    }
    assertNear(oscilloscope(hold(raw(count))), WAVE, .05, 'values');
    assertNear(oscilloscope(hold(raw(192))), WAVE, .08, 'few values');
    assertNear(oscilloscope(hold(scope(count, { values: Float32Array.from(sampleIndices, i => values[i]), sampleIndices }))),
        WAVE, .05, 'indexed values');
    assertNear(oscilloscope(hold(scope(count, { extrema }))), WAVE, .05, 'extrema');
});

test('the wave starts at its trigger and stays within the level', () => {
    const count = 1024;
    const late = scope(count, { triggerOffsetInSnapshot: 128, values: raw(count, u => wave(u - .125)).scopeSnapshot.values });
    assertNear(oscilloscope(hold(late)).subarray(0, 220), WAVE, .05, 'triggered');
    const loud = oscilloscope(hold(raw(count)), .02, -40);
    assert.deepEqual([Math.min(...loud), Math.max(...loud)].map(value => Math.round(value * 100) / 100), [-1, 1]);
});

test('captures of a steady sound that start in different phases stay in one place', () => {
    const phases = Array.from({ length: 12 }, (_, i) => raw(960, u => wave(u + [0, 18, -12, 25][i % 4] / HISTORY_POINTS)));
    assertNear(oscilloscope(phases.flatMap(snapshot => [snapshot, snapshot])), WAVE, .12, 'aligned');
});

test('a long view leaves each beat where it was captured', () => {
    // Captures a second apart, each with a click a tenth of the display time later than in the one before.
    const [first, second] = [.3, .4].map(at => raw(960, u => Math.abs(u - at) < .005 ? .4 : 0));
    const values = oscilloscope([...hold(first, 60), second], 1);
    assert.ok(Math.abs((largest(values) + .5) / HISTORY_POINTS - .4) < .01);
});

test('a tone that rises in pitch keeps its full height over the whole width', () => {
    let phase = 0;
    const captures = Array.from({ length: 90 }, (_, i) => {
        const cycles = 4 * 2 ** (i / 45);
        const start = phase += cycles * .8;
        return raw(960, u => .4 * Math.sin((start + cycles * u) * Math.PI * 2));
    });
    const values = oscilloscope(captures);
    for (let i = 0; i < HISTORY_POINTS; i += 32) {
        const highest = Math.max(...values.subarray(i, i + 32).map(Math.abs));
        assert.ok(highest > .65 && highest < .9, `${highest} at ${i}`);
    }
});

test('a stopped or silent waveform settles at zero, but a long capture stays until the next one', () => {
    assert.ok(Math.max(...oscilloscope(hold(raw(960), 40)).map(Math.abs)) < .001);
    assertNear(oscilloscope(hold(raw(960), 40), 1), WAVE, .05, 'long capture');
    assert.ok(oscilloscope(hold(raw(960, () => 0))).every(value => value === 0));
    assert.ok(oscilloscope(hold({ scopeSnapshot: null })).every(value => value === 0));
});

test('a steady sound whose captures are all the same keeps its wave until they stop', () => {
    const steady = repeat(raw(960), 90);
    assertNear(oscilloscope(steady), WAVE, .05, 'steady');
    assert.ok(oscilloscope([...steady, ...hold(steady.at(-1), 40)]).every(value => value === 0));
});

test('a sound that changes to silence settles at zero while the same silence keeps coming', () => {
    const silence = repeat(raw(960, () => 0), 180);
    const height = frames => Math.max(...oscilloscope([...repeat(raw(960), 30), ...silence.slice(0, frames)]).map(Math.abs));
    assert.ok(height(6) > .1, 'the wave does not break off');
    assert.ok(height(180) < .01);
});

// The field of a signal with these factors for left and right, as the Stereo Meter measures it.
const field = (left, right) => {
    const peakBuffer = new Float32Array(360);
    for (const sign of [1, -1]) {
        const x = (right - left) * sign;
        const y = (left + right) * sign;
        peakBuffer[(Math.round(-Math.atan2(y, x) * 180 / Math.PI) + 360) % 360] = Math.hypot(x, y);
    }
    return { dspStereoFieldSnapshot: { peakBuffer } };
};
const stereo = snapshots => run(new StereoFeed(), {}, snapshots);

test('each direction of the stereo field has its place around the circle', () => {
    for (const [left, right, u, name] of [[.5, .5, .5, 'mono'], [.5, 0, .25, 'left'], [0, .5, .75, 'right'], [.5, -.5, 1, 'out of phase']]) {
        const values = stereo(hold(field(left, right)));
        const distance = Math.abs((largest(values) + .5) / HISTORY_POINTS - u);
        assert.ok(Math.min(distance, 1 - distance) < .006, name);
        assert.ok(values[largest(values)] > .2, name);
        assert.ok(values[Math.floor(((u + .25) % 1) * HISTORY_POINTS)] === 0, `${name} is narrow`);
    }
});

test('the form of the stereo field does not depend on the level', () => {
    const [quiet, loud] = [.02, 1].map(level => stereo(hold(field(level, level * .7))));
    const share = values => values.map(value => value / values[largest(values)]);
    assertNear(share(quiet), share(loud), .001, 'share');
});

test('a note is a round ridge that sinks at its end as terrain, and keeps its exact extent as ribbons', () => {
    const history = new Float32Array(1024 * 440);
    for (let column = 100; column < 150; column++) history[column * 440 + (60 - 21) * 5 + 2] = 1;
    const plugin = { history, levelHistory: history, columnSerial: 200, columnPhase: 0, frameRecords: [] };
    const rows = shape => {
        const content = { history: new HistoryTexture() };
        new NotesFeed().advance(content, { params: { mn: 28, mx: 91, shape } }, { plugin, sourceKind: 'midi' }, 1);
        return Array.from({ length: 31 }, (_, number) => Float32Array.from({ length: 64 }, (_, i) =>
            Math.max(...[0, 1, 2, 3].map(point => content.history.row(number)[(i * 4 + point) * 2]))));
    };
    const ribbons = rows('ribbons').map(row => row[32]);
    const lines = rows('lines').map(row => row[32]);
    const end = ribbons.findLastIndex(value => value > 0) + 1;
    assert.ok(ribbons.slice(end).every(value => value === 0) && ribbons[end - 1] > .9);
    assert.deepEqual(lines.slice(0, ribbons.findIndex(value => value > 0)).filter(Boolean), []);
    for (let number = end; number < 30; number++) assert.ok(lines[number] > 0 && lines[number] < lines[number - 1]);
    const beside = shape => rows(shape)[end - 1][33];
    assert.equal(beside('ribbons'), 0);
    assert.ok(beside('lines') > 0 && beside('lines') < .8);
});

test('after two seeks back in a paused MIDI song, the rows show what comes before the new position', () => {
    // A note a second, each a key higher. A seek rebuilds all 1024 columns, so the column number stays the same.
    const at = midiPosition => {
        const history = new Float32Array(1024 * 440);
        for (let column = 0; column < 1024; column++) {
            const seconds = midiPosition - (1024 - column) * 10 / 1024;
            if (seconds % 1 < .8) history[column * 440 + (40 + Math.floor(seconds) - 21) * 5 + 2] = 1;
        }
        return { history, levelHistory: history, columnSerial: 1024, columnPhase: 0, midiPosition, frameRecords: [] };
    };
    const rows = (...plugins) => {
        const content = { history: new HistoryTexture(), flashes: { add() {} }, ripples: { add() {} } };
        const feed = new NotesFeed();
        plugins.forEach((plugin, i) => feed.advance(content, { params: { mn: 28, mx: 91, shape: 'ribbons' } },
            { plugin, sourceKind: 'midi' }, 21 + (i - plugins.length) / 60));
        return content.history.data;
    };
    const [playing, first, second] = [40, 30, 15].map(at);
    assert.deepEqual(rows(...hold(playing), ...hold(first), ...hold(second, 1)), rows(second));
});

test('the stereo field is louder for louder sounds and settles at zero in silence', () => {
    const peak = level => Math.max(...stereo(hold(field(level, level))));
    assert.ok(peak(.1) < peak(.3) && peak(.3) < peak(1) && peak(1) <= 1);
    const silent = { dspStereoFieldSnapshot: { peakBuffer: new Float32Array(360) } };
    assert.ok(stereo(hold(silent)).every(value => value === 0));
    assert.ok(Math.max(...stereo(hold(field(1, 1), 400))) < .001);
});

// A snapshot of the spectrum analyzer with a level around each of the frequencies, over a silent background.
const spectrum = peaks => {
    const current = new Float32Array(2048).fill(-140);
    for (const [frequency, level] of peaks) {
        const cell = Math.round(2047 * Math.log(frequency / 20) / Math.log(2000));
        current.fill(level, cell - 8, cell + 9);
    }
    return { dspSpectrumSnapshot: { current } };
};
const SPECTRUM = { params: { mf: 20000, cf: .3 } };
// Draws the snapshots and returns the values of the last moment with the ripples on the way.
function runSpectrum(snapshots) {
    const feed = new SpectrumFeed();
    const strikes = [];
    const content = { history: new HistoryTexture(), ripples: { add: (u, time, level) => strikes.push({ u, time, level }) } };
    snapshots.forEach((plugin, i) => feed.advance(content, SPECTRUM, { plugin }, 1 + i / 60));
    return { strikes, values: Float32Array.from({ length: HISTORY_POINTS }, (_, i) => content.history.live[i * 2]) };
}
const placeOf = frequency => new SpectrumFeed().positionOf(frequency, SPECTRUM);

test('a tone stands at its frequency, higher when it is louder, and sinks in silence', () => {
    const heights = [-50, -20].map(level => {
        const { values } = runSpectrum(hold(spectrum([[440, level]]), 6));
        assert.ok(Math.abs((largest(values) + .5) / HISTORY_POINTS - placeOf(440)) < .01);
        assert.equal(values[Math.floor(placeOf(5000) * HISTORY_POINTS)], 0);
        return values[largest(values)];
    });
    assert.ok(heights[0] > 0 && heights[1] > heights[0] * 2, heights.join(' '));
    const { values } = runSpectrum(hold(spectrum([[440, -20]]), 400));
    assert.ok(values[largest(values)] < .01, 'a halted analyzer');
});

test('only a sudden rise in the bass sends out a ripple, from its own place', () => {
    const quiet = hold(spectrum([]), 10);
    const { strikes } = runSpectrum([...quiet, ...Array.from({ length: 30 }, () => spectrum([[60, -20]]))]);
    assert.equal(strikes.length, 1);
    assert.ok(Math.abs(strikes[0].u - placeOf(60)) < .02, String(strikes[0].u));
    assert.deepEqual(runSpectrum([...quiet, ...hold(spectrum([[1000, -20]]), 30)]).strikes, []);
});

test('grid lines and labels stand at the values that they name', () => {
    const strongest = (feed, item) => feed.divisions(item).filter(([, strength]) => strength === .8).map(([u]) => u);
    const spectrumFeed = new SpectrumFeed();
    assert.deepEqual(spectrumFeed.labels(SPECTRUM), [[placeOf(100), '100'], [placeOf(1000), '1k'], [placeOf(10000), '10k']]);
    assert.deepEqual(strongest(spectrumFeed, SPECTRUM), spectrumFeed.labels(SPECTRUM).map(([u]) => u));
    const [low, high] = spectrumFeed.midiRange(SPECTRUM);
    assert.ok(Math.abs(low + (high - low) * placeOf(440) - 69) < 1e-9);

    const notes = { params: { mn: 48, mx: 71 } };
    assert.deepEqual(new NotesFeed().labels(notes), [[.5 / 24, 'C3'], [12.5 / 24, 'C4']]);
    assert.deepEqual(strongest(new NotesFeed(), notes), [0, .5, 1]);
    assert.deepEqual(new NotesFeed().midiRange(notes), [47.5, 71.5]);

    assert.deepEqual(new OscilloscopeFeed().labels({ params: { dt: .02 } }), [[0, '0 ms'], [.5, '10 ms'], [.9, '18 ms']]);
    assert.deepEqual(strongest(new OscilloscopeFeed()), [.5]);
    assert.deepEqual(new StereoFeed().labels(), [[.25, 'L'], [.5, 'C'], [.75, 'R']]);
    assert.deepEqual(strongest(new StereoFeed()), [0, .25, .5, .75]);
});
