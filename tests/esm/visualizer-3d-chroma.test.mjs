// How it draws with its default settings is covered by visualizer-3d-browser.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ChromaContent } from '../../js/visualizer/visualizer-3d-chroma.js';

const NOTE = 8; // Points of a note.

test.before(() => { globalThis.window = { NoteSpectrogramPlugin: { normalizedLevel: level => level } }; });
test.after(() => { delete globalThis.window; });

function listen(params = {}) {
    const content = new ChromaContent();
    const item = { params: { lo: 2, hi: 5, shape: 'bars', layout: 'helix', height: 100, floor: 'grid', ...params } };
    const plugin = { lo: 2, hi: 5, display: [], setParameters(range) { Object.assign(this, range); } };
    let time = 0;
    // Plays the notes for the seconds and returns the highest level of each semitone in the range.
    const play = (notes, seconds) => {
        const until = time + seconds;
        for (; time < until; time += .02) {
            if (notes.length) plugin.display = notes.map(([midi, level]) => ({ midi, level }));
            content.update(item, { plugin }, time, 16 / 9);
        }
        return Array.from(content.values.subarray(content.values.length / 2), value => Math.round(value * 100) / 100);
    };
    return { content, item, plugin, play };
}

test('A level stands at its own note, weak ones lower than their share, and falls smoothly in silence', () => {
    const { content, play } = listen();
    const notes = play([[40, .3], [45, .5], [52, .8], [64.5, 1]], .3);
    const [faint, weak, strong] = [40, 45, 52].map(midi => notes[midi - 36]);
    assert.ok(0 < faint && faint < weak && weak < strong && strong < 1, notes.join());
    assert.ok(faint < .1 && weak < .3 && strong > .7, notes.join());
    assert.equal(notes[64 - 36], 1);
    assert.equal(notes[54 - 36], 0);
    // A quarter tone above the note, on the path that starts half a note below the lowest C.
    assert.ok(content.values[(64.5 - 36) * NOTE + NOTE / 2] > .99);

    const falling = [.3, .2, .2, .2, .4].map(seconds => play([], seconds)[64 - 36]);
    assert.ok(falling.every((level, i) => i === 0 || level < falling[i - 1] || level === 0), falling.join());
    assert.equal(falling.at(-1), 0);
});

test('A new range starts empty and fills the same space', () => {
    const { content, item, plugin, play } = listen();
    const heightOf = () => {
        const heights = content.outline.map(([, y]) => y);
        return Math.max(...heights) - Math.min(...heights);
    };
    play([[60, 1]], .3);
    const before = heightOf();
    Object.assign(item.params, { lo: 1, hi: 8 });
    plugin.display = null;
    assert.ok(play([], .02).every(level => level === 0));
    assert.deepEqual([plugin.lo, plugin.hi], [1, 8]);
    assert.ok(Math.abs(heightOf() / before - 1) < .35, `${before} to ${heightOf()}`);
    assert.equal(play([[60, 1]], .3)[60 - 24], 1);
});
