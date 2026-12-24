// How it draws with its default settings is covered by visualizer-3d-browser.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { RhythmContent, beatAges, readHits } from '../../js/visualizer/visualizer-3d-rhythm.js';

const LANES = { band: ['Low', 'Mid', 'High'], drums: ['Kick', 'Snare', 'Hi-hat', 'Cymbals'] };

// Hits are [time, lane, strength, offset to the timeline].
function createPlugin(hits, more) {
    const capacity = 8, column = index => {
        const ring = new Float64Array(capacity);
        hits.forEach((hit, serial) => { ring[serial % capacity] = hit[index]; });
        return ring;
    };
    return {
        dm: 'band', now: 10, timelineBeats: null, timelineOffset: 0, timelineChangeTime: -Infinity, midiSnapshot: null,
        eventSerial: hits.length, oldestSerial: () => Math.max(0, hits.length - capacity),
        eventTime: column(0), eventBand: column(1), eventStrength: column(2), eventTimelineOffset: column(3),
        get lanes() { return { names: LANES[this.dm] }; },
        audioNow() { return this.now; },
        setParameters(params) { Object.assign(this, params); },
        ...more
    };
}

function hitsOf(plugin, now, span, limit = 16) {
    const out = new Float64Array(limit * 4), count = readHits(plugin, now, span, out);
    return Array.from({ length: count }, (_, i) => Array.from(out.subarray(i * 4, i * 4 + 3), value => Math.round(value * 1000) / 1000));
}

test('hits stand at their age with a spread power, and hits out of range are left out', () => {
    const plugin = createPlugin([[4, 0, 1, .5], [7, 1, .5, .5], [9.75, 2, 1.5, .5], [10.25, 0, 1, .5]]);
    assert.deepEqual(hitsOf(plugin, 10, 5), [[2, .25, 1], [1, 3, .222]]);
    assert.deepEqual(hitsOf(plugin, 10, 5, 1), [[2, .25, 1]]);
    // On the timeline of the beats, each hit has its own offset.
    plugin.timelineBeats = [];
    assert.deepEqual(hitsOf(plugin, 10.5, 5), [[2, .25, 1], [1, 3, .222]]);
});

test('hits that the ring has overwritten, or from before the MIDI song, are left out', () => {
    const plugin = createPlugin(Array.from({ length: 12 }, (_, i) => [9 + i / 16, i % 3, 1, 0]));
    assert.equal(hitsOf(plugin, 10, 5).length, 8);
    Object.assign(plugin, { midiSnapshot: {}, midiFirstSerial: 9 });
    assert.deepEqual(hitsOf(plugin, 10, 5).map(([lane]) => lane), [2, 1, 0]);
});

test('beat lines follow the detected beats or the MIDI clock', () => {
    const rounded = ages => ages.map(age => Math.round(age * 1000) / 1000).sort((a, b) => a - b);
    const beat = time => ({ time, displayOffset: 0 });
    assert.deepEqual(beatAges(createPlugin([]), 10, 2), []);
    const detected = createPlugin([], { timelineBeats: [7.5, 8.5, 9.5, 10.25, 11].map(beat) });
    assert.deepEqual(rounded(beatAges(detected, 10, 2)), [.5, 1.5]);

    // The song started 1 second ago with 120 quarters a minute, in the middle of a quarter.
    const midi = createPlugin([], {
        midiClockAnchors: [{ start: 9 }],
        midiClockAt: time => ({ position: time - 9 }),
        midiSnapshot: { beatAt: position => ({ quarter: position * 2 + .5 }) }
    });
    assert.deepEqual(rounded(beatAges(midi, 10, 2)), [.25, .75]);
});

test('the lanes follow the detection, and without a past only the present is left', () => {
    const plugin = createPlugin([[9, 0, 1, 0], [9.9, 1, 1, 0]]), content = new RhythmContent();
    for (const layout of ['flat', 'valley', 'ring', 'tunnel']) {
        for (const dm of ['drums', 'band']) {
            const item = { params: { dm, layout, ts: 5, height: 100, yaw: 0, elevation: 0, motion: 'sway' } };
            content.update(item, { plugin }, 1, 16 / 9);
            assert.equal(plugin.dm, dm);
            assert.deepEqual(content.labels(item).map(({ text }) => text), LANES[dm]);
            assert.equal(content.gridLines(item).length, LANES[dm].length + (layout === 'flat' || layout === 'valley' ? 1 : 0));
            assert.equal(content.hitCount, 2);
        }
    }
    const item = { params: { dm: 'band', layout: 'flat', ts: 0, height: 100 } };
    content.update(item, { plugin }, 1, 16 / 9);
    assert.equal(content.hitCount, 0);
    assert.deepEqual(content.gridLines(item), []);
    assert.ok(content.strike[1] > .4 && content.strike[1] > content.strike[0] && content.strike[2] === 0);
});
