import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { LiveStaffDisplay, staffNotation } from '../../js/visualizer/visualizer-live-staff.js';
import { createItem } from '../../js/visualizer/visualizer-model.js';

function fixture(t, now = () => 0) {
    const previous = globalThis.window;
    t.after(() => { globalThis.window = previous; });
    globalThis.window = {};
    vm.runInNewContext(readFileSync(new URL('../../plugins/analyzer/note_spectrogram.js', import.meta.url), 'utf8'),
        { window, PluginBase: class {}, performance: { now } });
    window.NoteSpectrogramPlugin.prototype.parseTelemetryFrame = frame => frame;
    window.NoteSpectrogramPlugin.prototype.parseChordKeyTelemetryFrame = frame => frame;
    const display = new LiveStaffDisplay();
    display.initializeDisplayState();
    display.setParameters(createItem('live-staff').params);
    const levels = pitches => {
        const bins = new Float32Array(440);
        for (const pitch of pitches) bins[(pitch - 21) * 5 + 2] = 1;
        return bins;
    };
    const send = (frameIndex, pitches, corrections = [], generation = 1, pitchCents) => display.handleTelemetry({
        source: 1, frameType: 24, frameIndex, generation, hopSeconds: .02,
        levels: levels(pitches), pitchCents, volumeLevels: new Float32Array(440).fill(-12),
        revisions: corrections.map(([age, notes]) => ({ age, levels: levels(notes) }))
    });
    return { display, send };
}

test('Live Staff revises the initial pitch in place and fades the old head without moving the bass', t => {
    const { display, send } = fixture(t);
    send(0, [48, 65]);
    const initial = display.notesAt(.02, 0);
    send(1, [48]);
    send(2, [48], [[2, [48, 66]]]);
    assert.equal(display.notesAt(.06, 10).find(n => n.pitch === 65).alpha, initial[1].alpha);
    const during = display.notesAt(.07, 20);
    assert.ok(during.find(n => n.pitch === 65).alpha < initial[1].alpha);
    assert.equal(during.find(n => n.pitch === 66).start, initial[1].start);
    send(4, [48], [[4, [48, 66, 67]]]);
    assert.deepEqual(display.notesAt(.1, 100).map(n => n.pitch), [48, 66, 67]);
    send(8, [48], [[8, [48, 67]]]);
    assert.deepEqual(display.committed.map(n => n.pitch), [48, 67]);
    assert.equal(display.committed[0].start, initial[0].start);
    assert.equal(display.committed[1].end, .04);
});

test('A faint withdrawn note fades over 80 ms even after a slow frame and can return mid-fade', t => {
    const { display, send } = fixture(t);
    send(0, [65]);
    const initial = display.notesAt(.02, 0)[0].alpha;
    send(2, [], [[2, []]]);
    const alpha = ms => display.notesAt(.02 + ms / 1000, ms)[0]?.alpha ?? 0;
    assert.equal(alpha(40), initial);
    assert.equal(alpha(80), initial / 2);
    send(4, [], [[4, [65]]]);
    assert.equal(alpha(80), initial / 2);
    const restored = alpha(110);
    assert.ok(restored > initial / 2);
    send(8, [], [[8, []]]);
    assert.equal(alpha(160), restored);
    assert.equal(alpha(200), restored / 2);
    assert.equal(alpha(240), 0);
});

test('Automatic spelling uses the detected local key for both held and past MIDI notes', t => {
    const { display, send } = fixture(t);
    display.setParameters({ chordLane: true });
    const note = { pitch: 70, start: 0, velocity: 100 };
    display.handleMidiSnapshot({ position: 1, notes: [note], history: [{ ...note, end: .5 }] });
    send(0, []);
    display.handleTelemetry({ frameType: 32, source: 1, generation: 1, frameIndex: 1, localKey: 5 });
    assert.deepEqual(display.notesAt(1, 0).map(n => n.key), [5, 5]);
});

test('Live Staff joins a brief dropout, splits a repeated note and isolates analysis generations', t => {
    const { display, send } = fixture(t);
    send(0, [60]);
    display.handleTelemetry({ frameType: 32, source: 1, generation: 1, frameIndex: 1, localKey: 5 });
    for (let i = 1; i <= 20; i++) send(i, i === 5 ? [] : [60]);
    const [held] = display.audioRuns();
    assert.equal(held.key, null);
    assert.ok(held.end > .41);
    send(25, [60]);
    assert.deepEqual(display.audioRuns().map(n => n.key), [null, 5]);
    send(1, [63], [], 2);
    send(26, [67]);
    assert.deepEqual(display.audioRuns().map(n => n.pitch), [63]);
});

function drawingFixture(t, now) {
    const { display, send } = fixture(t, now);
    display.canvas = { width: 1200, height: 600 };
    const strokes = [], lines = [], heads = [], xs = [];
    let segments = 0;
    display.ctx = {
        clearRect() {}, save() {}, restore() {}, rect() {}, clip() {}, beginPath() { segments = 0; }, moveTo() {},
        lineTo(x, y) {
            segments++;
            if (x > display.canvas.width / 2) lines.push(y);
        },
        translate() {}, scale() {}, bezierCurveTo() {}, quadraticCurveTo() {}, arc() {}, fill() {}, fillRect() {},
        stroke() { if (segments) strokes.push([this.strokeStyle, this.lineWidth, this.globalAlpha]); }
    };
    const signal = { ...display.ctx, ellipse() {}, translate(x, y) { heads.push(y); xs.push(x); } };
    display.displayOptions = { themePalette: { get: role => role }, noteColor: () => [0, 0, 0],
        drawSignal: (_, draw) => draw(signal) };
    display.setParameters({ spelling: 'sharp', playhead: false, trailWidth: 0 });
    const play = (frameIndex, root, name) => {
        send(frameIndex, []);
        const label = { root, quality: 0, bass: root, name };
        display.handleTelemetry({ frameType: 32, source: 1, generation: 1,
            frameIndex, hopSeconds: .02, localKey: 0, immediate: label, confirmed: label });
    };
    return { display, send, play, strokes, lines, heads, xs, signal };
}

test('Live Staff scrolls by display time across late deliveries and stops one hop past the last frame', t => {
    let wall = 1000;
    const { display, send, xs } = drawingFixture(t, () => wall);
    send(0, [65]);
    display.drawGraph(1000);
    display.setParameters({ th: .6, trailWidth: 150, staffOpacity: 75 });
    wall = 1016;
    display.drawGraph(1016);
    wall = 1025;
    send(1, [65]);
    wall = 1030;
    display.drawGraph(1025);
    wall = 1100;
    display.drawGraph(1100);
    const speed = (xs[0] - xs[1]) / 16;
    assert.ok(speed > 0);
    assert.ok(Math.abs(xs[0] - xs[2] - 25 * speed) < 1e-6);
    assert.ok(Math.abs(xs[0] - xs[3] - 40 * speed) < 1e-6);
});

test('Live Staff traces original cents on corrected notes without moving the head', t => {
    const { display, send, heads, signal } = drawingFixture(t);
    display.setParameters({ trailWidth: 100 });
    const trace = [];
    signal.lineTo = (x, y) => trace.push(y);
    send(0, [65], [], 1, new Float32Array(88));
    send(1, [], [], 1, new Float32Array(88).fill(30));
    send(2, [65], [], 1, new Float32Array(88).fill(-30));
    send(3, [65], [[2, [65]]], 1, new Float32Array(88));
    display.drawGraph(0);
    assert.deepEqual(trace, [heads[0]]);
    trace.length = 0;
    display.setParameters({ pitchContour: true });
    display.drawGraph(0);
    assert.equal(heads[0], heads[1]);
    assert.ok(trace[1] > heads[0] && trace[2] < heads[0]);
});

test('Live Staff scrolls revised chord onsets with notes, merges repeats and clears on reset', t => {
    const { display, send, xs } = drawingFixture(t);
    display.setParameters({ chordLane: true });
    const labels = [];
    display.ctx.measureText = () => ({ width: 50 });
    display.ctx.fillText = (text, x, y) => labels.push({ text, x, y });
    const chord = (frameIndex, root, bass, name) => {
        const label = { root, quality: 0, bass, name };
        display.handleTelemetry({ frameType: 32, source: 1, generation: 1,
            frameIndex, hopSeconds: .02, localKey: 0, immediate: label, confirmed: label });
    };
    for (let i = 0; i <= 45; i++) {
        send(i, i === 0 ? [65] : []);
        if (i < 36) chord(i, 0, 0, 'C');
        else chord(i, 7, 11, 'G/B');
    }
    display.drawGraph(0);
    assert.deepEqual(labels.map(label => label.text), ['G/B', 'C']);
    assert.equal(labels[1].x, xs[0]);
    assert.ok(labels[0].x - labels[1].x > 50);
    assert.ok(labels[0].y < display.canvas.height * .13);
    send(0, [], [], 2);
    assert.equal(display.chords.length, 0);
});

test('Live Staff corrects provisional names and merges repeats across a label too short to fit', t => {
    const { display, play } = drawingFixture(t);
    display.setParameters({ chordLane: true });
    const labels = [];
    display.ctx.measureText = () => ({ width: 100 });
    display.ctx.fillText = text => labels.push(text);
    play(0, 7, 'G');
    assert.equal(display.chords[0].name, 'G');
    for (let i = 1; i < 120; i++) {
        if (i >= 50 && i < 65) play(i, 7, 'G');
        else play(i, 0, 'C');
    }
    assert.equal(display.chords[0].name, 'C');
    assert.ok(display.chords.some(frame => frame.name === 'G'));
    display.drawGraph(0);
    assert.deepEqual(labels, ['C']);
    for (let i = 120; i < 200; i++) {
        if (i < 155) play(i, 255, '');
        else play(i, 0, 'C');
    }
    labels.length = 0;
    display.drawGraph(0);
    assert.deepEqual(labels, ['C', 'C']);
});

test('Live Staff fades only a visible corrected chord over 150 ms and clears it on reset', t => {
    const { display, send, play } = drawingFixture(t);
    display.setParameters({ chordLane: true });
    const ctx = display.ctx, stack = [], labels = [];
    ctx.globalAlpha = .8;
    ctx.save = () => stack.push(ctx.globalAlpha);
    ctx.restore = () => { ctx.globalAlpha = stack.pop(); };
    ctx.measureText = () => ({ width: 50 });
    ctx.fillText = text => labels.push([text, ctx.globalAlpha]);
    const draw = ms => {
        labels.length = 0;
        display.drawGraph(ms);
        return labels;
    };
    play(0, 7, 'G');
    assert.deepEqual(draw(0), [['G', .8]]);
    play(1, 0, 'C');
    play(2, 7, 'G');
    assert.deepEqual(draw(40), [['G', .8]]);
    play(3, 0, 'C');
    assert.deepEqual(draw(60), [['G', .8], ['C', .8]]);
    assert.deepEqual(draw(135), [['G', .4], ['C', .8]]);
    assert.deepEqual(draw(210), [['C', .8]]);
    play(4, 7, 'G');
    draw(230);
    send(0, [], [], 2);
    assert.deepEqual(draw(240), []);
});

test('A pitch correction fades the old head and ledger in place without displacing the replacement', t => {
    const { display, send, heads, xs, strokes } = drawingFixture(t);
    display.setParameters({ staffOpacity: 50 });
    send(0, [36]);
    display.drawGraph(0);
    const initial = strokes.at(-1)[2];
    send(2, [], [[2, [38]]]);
    display.drawGraph(40);
    assert.equal(xs[1], xs[2]);
    assert.equal(heads[0], heads[2]);
    display.drawGraph(80);
    assert.equal(strokes.at(-1)[2], initial / 2);
    display.drawGraph(120);
    assert.equal(heads.length, 6);
});

test('Sustain lines have constant width by default and optionally follow velocity', t => {
    const { display, signal } = drawingFixture(t);
    const widths = [];
    signal.stroke = () => widths.push(signal.lineWidth);
    display.setParameters({ trailWidth: 100 });
    display.handleMidiSnapshot({ position: 2, notes: [], history: [
        { pitch: 60, start: .2, end: 1, velocity: 20 },
        { pitch: 67, start: .7, end: 1.5, velocity: 110 }
    ] });
    display.drawGraph(0);
    assert.equal(widths.length, 2);
    assert.equal(widths[0], widths[1]);
    display.setParameters({ vl: true });
    display.drawGraph(16);
    assert.ok(widths[2] < widths[3]);
});

test('Ledger lines share the staff stroke and stay outside the colored signal layer', t => {
    const { display, strokes } = drawingFixture(t);
    display.setParameters({ staffOpacity: 35 });
    display.handleMidiSnapshot({ position: 1, history: [], notes: [{ pitch: 36, start: .5, velocity: 90 }] });
    display.drawGraph(1000);
    assert.equal(strokes.length, 3);
    assert.equal(strokes[0][2], .35);
    assert.deepEqual(strokes[2], strokes[0]);
    assert.deepEqual(strokes[2], strokes[1]);
});

test('Key signatures leave the seven scale notes unmarked and spell raised minor leading tones', t => {
    fixture(t);
    for (let key = 0; key < 24; key++) {
        const scale = key < 12 ? [0, 2, 4, 5, 7, 9, 11] : [0, 2, 3, 5, 7, 8, 10];
        const { signs } = staffNotation(key);
        for (let p = 0; p < 12; p++) assert.equal(signs[p] === '', scale.includes((p + 24 - key) % 12));
    }
    assert.equal(staffNotation(24), null);
    assert.equal(staffNotation(null), null);
    assert.deepEqual(staffNotation(3).steps, [6, 9, 5]);
    assert.equal(staffNotation(3).signs[11], '♮');
    assert.equal(staffNotation(7).signs[5], '♮');
    assert.equal(staffNotation(21).signs[8], '#');
    assert.equal(staffNotation(20).names[7], 'F𝄪');
    assert.equal(staffNotation(20).signs[7], '𝄪');
});

test('Continuous grand staff spans two spaces from A3 to E4 with even steps through middle C', t => {
    const { display, lines, heads } = drawingFixture(t);
    display.setParameters({ staff: 'continuous' });
    display.handleMidiSnapshot({ position: 4, notes: [], history: [57, 59, 60, 62, 64].map((pitch, i) =>
        ({ pitch, start: .5 + i * .6, end: .8 + i * .6, velocity: 90 })) });
    display.drawGraph(4000);
    lines.sort((a, b) => a - b);
    const space = lines[1] - lines[0];
    assert.ok(Math.abs(lines[5] - lines[4] - 2 * space) < 1e-6);
    assert.equal(heads.length, 5);
    heads.forEach((row, i) => assert.ok(Math.abs(row - (lines[5] - i * space / 2)) < 1e-6));
});
