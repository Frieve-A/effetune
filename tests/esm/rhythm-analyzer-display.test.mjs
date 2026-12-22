import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { midiBeatAt } from '../../js/midi/smf-timeline.js';
import { MidiVisualizerAdapter } from '../../js/visualizer/visualizer-midi.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pluginPath = path.join(repoRoot, 'plugins', 'analyzer', 'rhythm_analyzer.js');
const PERIOD = 0.5;
// Every panel shown, for the layout tests that need them all.
const ALL_PANELS = { vt: true, vm: true, ve: true, vl: true };

const score = { division: 480, secondsPerTick: null,
    tempoMap: [{ seconds: 0, tick: 0, quarter: 0, microsecondsPerQuarter: 500000 },
        { seconds: 1, tick: 960, quarter: 2, microsecondsPerQuarter: 1000000 }],
    timeSignatures: [{ seconds: 0, quarter: 0, numerator: 4, denominator: 4 }] };
const midiSnapshot = (source, position, speed = 1, playing = true) => ({
    source, position, speed, playing, paused: !playing,
    beat: midiBeatAt(score, position), beatAt: seconds => midiBeatAt(score, seconds)
});

test('MIDI lane projection follows score tempo, speed, pause and seek without changing detector history', async () => {
    const { plugin } = await loadPlugin();
    let time = 0;
    plugin.audioNow = () => time;
    const source = {};
    plugin.handleMidiSnapshot(midiSnapshot(source, 0));
    const add = (identity, eventTime) => {
        plugin.storeEvent({ identity, time: eventTime, band: 0, strength: .7, epoch: 0 });
        return (plugin.eventSerial - 1) % plugin.eventU.length;
    };
    const first = add('first', .5);
    time = 1;
    plugin.handleMidiSnapshot(midiSnapshot(source, 1));
    assert.equal(plugin.midiEventPosition(first), 1);
    plugin.handleMidiSnapshot(midiSnapshot(source, 1, 2));
    time = 2;
    plugin.handleMidiSnapshot(midiSnapshot(source, 3, 2));
    const delayed = add('delayed', .75), fast = add('fast', 1.5);
    assert.equal(plugin.midiEventPosition(delayed), 1.5, 'Late detector delivery uses the earlier playback speed');
    assert.equal(plugin.midiEventPosition(fast), 3, 'Tempo changes use the MIDI map');
    assert.equal(plugin.midiEventPosition(first), 1, 'Already drawn events stay at their score position');
    assert.equal(plugin.displayedTempo(0, .5), 120);
    assert.equal(plugin.displayedTempo(0, 1.5), 120, '60 BPM score at double speed');
    plugin.handleMidiSnapshot(midiSnapshot(source, 3, 2, false));
    time = 3;
    plugin.handleMidiSnapshot(midiSnapshot(source, 3, 2, false));
    assert.equal(plugin.midiClockAt(2.5).position, 3, 'Pause does not advance score time');
    plugin.handleMidiSnapshot(midiSnapshot(source, 3));
    time = 4;
    plugin.handleMidiSnapshot(midiSnapshot(source, 4));
    assert.equal(plugin.midiClockAt(3.5).position, 3.5, 'Resume advances from the paused score position');
    plugin.handleMidiSnapshot(midiSnapshot({}, .25));
    const visible = [];
    plugin.forEachEvent(-Infinity, Infinity, index => visible.push(index), plugin.eventSerial, true);
    assert.equal(visible.length, 0, 'A seek drops old score projections');
    const afterSeek = add('after-seek', 4.25);
    assert.equal(plugin.midiEventPosition(afterSeek), 1);
    plugin.handleMidiSnapshot(null);
    assert.equal(plugin.midiSnapshot, null);
});

test('MIDI lane projection places analysed audio at the score position heard after the pipeline latency', async () => {
    const { plugin } = await loadPlugin();
    // The newest analysed audio (detector time 2 s) is 0.5 s ahead of the heard score position 1.5 s.
    plugin.audioNow = () => 2;
    plugin.handleMidiSnapshot(midiSnapshot({}, 1.5), .5);
    const add = (identity, eventTime) => {
        plugin.storeEvent({ identity, time: eventTime, band: 0, strength: .7, epoch: 0 });
        return (plugin.eventSerial - 1) % plugin.eventU.length;
    };
    const heard = add('heard', 1.25), pending = add('pending', 1.75);
    assert.equal(plugin.midiEventPosition(heard), 2.25, 'Score second 1.25 is quarter 2.25');
    assert.equal(plugin.midiEventPosition(pending), 2.75);
    const visible = [];
    plugin.forEachEvent(-Infinity, plugin.midiSnapshot.beat.quarter, index => visible.push(index), plugin.eventSerial, true);
    assert.deepEqual(visible, [heard], 'A hit is drawn once its audio reaches the heard position');
    plugin.handleMidiSnapshot(midiSnapshot({}, 1.5, 1, false), .5);
    assert.equal(plugin.midiClockAt(2).position, 1.5, 'A paused score has no lead to compensate');
});

test('MIDI beat, BPM and lane grid use score timing while the Beat lens keeps its audio analysis', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(10, BACKBEAT));
    const snapshot = plugin.snapshot;
    const lens = JSON.stringify(plugin.lensSummary());
    const positions = [...plugin.eventU], deviations = [...plugin.eventDeviation];
    plugin.handleMidiSnapshot(midiSnapshot({}, 1.25, 1.5));
    plugin.canvas = { width: 800, height: 400 };
    plugin.ctx = fakeContext();
    const labels = [], pulses = [];
    plugin._drawBeatLed = (_context, part) => pulses.push(part.level);
    plugin.displayOptions = { beatStyle: { beatHoldTime: 0, beatDecayTime: 100 },
        drawBpm: (_context, label) => labels.push(label) };
    plugin.drawVisualizerRhythm();
    assert.deepEqual(labels, ['90.0 BPM']);
    assert.ok(Math.abs(pulses[0] - Math.exp(-.25 * 60000 / 90 / 100)) < 1e-12);
    assert.equal(plugin._readoutFrame.views[0].uRight, 2.25);
    assert.equal(plugin.snapshot, snapshot);
    assert.equal(JSON.stringify(plugin.lensSummary()), lens);
    assert.deepEqual([...plugin.eventU], positions);
    assert.deepEqual([...plugin.eventDeviation], deviations);
});

test('the effect takes its BPM and beat lamp from the music player MIDI clock and drops them when MIDI stops', async () => {
    const { plugin, context } = await loadPlugin();
    let clock = midiSnapshot({}, .51, 1.5);
    context.window.audioManager = { powerPolicyController: { player: { contextManager: { getMidiBeatClock: () => clock } } } };
    plugin.canvas = { width: 800, height: 400 };
    plugin.canvasCtx = fakeContext();
    plugin.drawGraph();
    assert.equal(plugin.midiSnapshot, clock);
    const palette = { label: '#000', strongGrid: '#111' };
    const [lamp, tempo] = plugin._headerItems(null, palette, () => '#333')[0];
    assert.equal(tempo.text, '180.0', '120 BPM score at 1.5x speed');
    // Quarter 1.02 is 0.02 beat after the beat head: 0.02 * 60 / 180 s into the 0.09 s flash.
    assert.ok(Math.abs(lamp.level - (1 - .02 * 60 / 180 / .09)) < 1e-9);
    clock = null;
    plugin.drawGraph();
    assert.equal(plugin.midiSnapshot, null);
});

test('MIDI projection epochs preserve checkpoint pause/resume and exclude audio from before MIDI entry', async () => {
    const { plugin } = await loadPlugin();
    const adapter = new MidiVisualizerAdapter();
    const timeline = { ...score, duration: 20, events: [] };
    let time = 0;
    plugin.audioNow = () => time;
    const add = identity => plugin.storeEvent({ identity, time, band: 0, strength: .7, epoch: 0 });
    const visible = () => {
        const result = [];
        plugin.forEachEvent(-Infinity, Infinity, index => result.push(plugin.eventKeys[index]), plugin.eventSerial, true);
        return result;
    };
    let presentation = { timeline, position: 0, speed: 1, playing: true, paused: false,
        generation: 1, presentationEpoch: 0, sourceGeneration: 1 };
    const send = patch => {
        presentation = { ...presentation, ...patch };
        const snapshot = adapter.snapshot(presentation);
        plugin.handleMidiSnapshot(snapshot);
        return snapshot;
    };
    add('before-entry');
    const first = send({});
    assert.equal(visible().length, 0);
    time = .5; add('midi-hit'); send({ position: .5 });
    same(visible(), ['midi-hit']);
    const position = plugin.midiEventPosition(1);
    const checkpoint = send({ generation: 2, preparing: true });
    assert.notEqual(checkpoint.source, first.source, 'The real adapter restarts its note identity');
    assert.equal(checkpoint.clockSource, first.clockSource);
    send({ playing: false, paused: true, preparing: false });
    time = 1.5;
    send({ generation: 3, preparing: true });
    send({ playing: true, paused: false, preparing: false });
    same(visible(), ['midi-hit']);
    assert.equal(plugin.midiEventPosition(1), position);
    send({ presentationEpoch: 1, position: 10, generation: 4 });
    assert.equal(visible().length, 0, 'Forward seek starts a fresh MIDI projection');
    add('after-seek');
    send({ position: 0, presentationEpoch: 2, generation: 5 });
    assert.equal(visible().length, 0, 'Stop/backward seek starts a fresh MIDI projection');
    add('before-new-track');
    send({ sourceGeneration: 2, generation: 6 });
    assert.equal(visible().length, 0, 'Repeating the same timeline starts a new track epoch');
    plugin.handleMidiSnapshot(null);
    add('non-midi-hit');
    send({});
    assert.equal(visible().length, 0, 'Re-entering MIDI never projects intervening audio history');
});

test('MIDI projection keeps speed history and its entry cutoff across a rebased DSP generation', async () => {
    const { plugin, clock } = await loadPlugin();
    const adapter = new MidiVisualizerAdapter();
    const timeline = { ...score, duration: 20, events: [], tempoMap: [score.tempoMap[0]] };
    let presentation = { timeline, position: 0, speed: 2, playing: true, paused: false,
        generation: 1, presentationEpoch: 0, sourceGeneration: 1 };
    const send = patch => {
        presentation = { ...presentation, ...patch };
        plugin.handleMidiSnapshot(adapter.snapshot(presentation));
    };
    plugin.handleTelemetry(buildFrame({ frameCount: 0 }));
    plugin.storeEvent({ identity: 'before-midi', time: 0, band: 0, strength: .7, epoch: 0 });
    send({});
    plugin.handleTelemetry(buildFrame({ frameCount: 100, events: [{ band: 0, frame: 100, x: 2 }] }));
    send({ position: 2 });
    assert.equal(plugin.midiEventPosition(1), 4);
    plugin.handleTelemetry(buildFrame({ frameCount: 200 }));
    send({ position: 4, speed: 1 });
    clock.now += 10000;
    send({ playing: false, paused: true, generation: 2 });
    plugin.handleTelemetry(buildFrame({ generation: 2, frameCount: 100,
        events: [{ band: 0, frame: 50, x: 1 }] }));
    send({ position: 5, playing: true, paused: false, generation: 3 });
    assert.equal(plugin.frameBase, 200, 'The real telemetry path splices the restarted detector clock');
    assert.equal(plugin.midiEventPosition(1), 4, 'Already projected hits keep the original double-speed position');
    assert.equal(plugin.midiClockAt(1.5).position, 3, 'The old speed segment remains authoritative');
    assert.equal(plugin.midiEventPosition(2), 9, 'New detector frames use the resumed score mapping');
    const visible = [];
    plugin.forEachEvent(-Infinity, Infinity, index => visible.push(plugin.eventKeys[index]), plugin.eventSerial, true);
    assert.equal(visible.length, 2);
    assert.equal(visible.includes('before-midi'), false, 'Detector reset never admits excluded pre-MIDI audio');
});

test('Visualizer Beat keeps the audio circle and flash envelope in MIDI mode and toggles the orbit dot in both modes', async () => {
    const { plugin, clock } = await loadPlugin();
    const arcs = [];
    plugin.canvas = { width: 800, height: 400 };
    plugin.ctx = fakeContext();
    plugin.ctx.arc = (...args) => arcs.push(args);
    plugin.drawGroove = () => {};
    plugin.displayTimelineOffset = 1.5;
    plugin.displayU = plugin.displayTimelineOffset + .25;
    plugin.snapshot = { tickGateOpen: true, periodSeconds: .5, frameCount: 100, hopSeconds: .01, confidence: 1 };
    plugin.columnFrameTime = clock.now;
    plugin.ledBeat = .875;
    plugin.ledStrength = 1;
    const circles = [];
    plugin._drawBeatLed = (_context, part, left, centerY, size, lineWidth) =>
        circles.push({ level: part.level, left, centerY, size, lineWidth });
    const style = { beatSize: 90, beatLineWidth: 2, beatHoldTime: 0, beatDecayTime: 100,
        beatOrbitDot: true, beatUsePalette: true };
    plugin.displayOptions = { beatStyle: style, textScale: 1, showBpm: false };
    plugin.drawVisualizerRhythm();
    const audioCircle = circles.pop(), audioDot = arcs.pop();
    assert.equal(audioDot[0], 400 + Math.cos(0) * 179);
    assert.equal(audioDot[1], 200 + Math.sin(0) * 179);
    plugin.idleScroll = true;
    plugin.drawVisualizerRhythm();
    assert.equal(arcs.length, 0, 'idle scrolling has no beat phase');
    assert.deepEqual(circles.pop(), audioCircle, 'hiding the dot preserves the flash envelope');
    plugin.midiSnapshot = { source: {}, position: .125, playing: true, paused: false, speed: 1,
        beat: { quarter: .25, bpm: 120 } };
    plugin.drawVisualizerRhythm();
    const midiCircle = circles.pop(), midiDot = arcs.pop();
    assert.deepEqual(midiCircle, audioCircle);
    assert.deepEqual(midiDot, audioDot);
    plugin.midiSnapshot.playing = false;
    plugin.midiSnapshot.paused = true;
    clock.now += 100;
    plugin.drawVisualizerRhythm();
    assert.ok(circles.pop().level < midiCircle.level, 'Paused MIDI flash fades like a held audio beat');
    arcs.pop();
    style.beatOrbitDot = false;
    plugin.drawVisualizerRhythm();
    assert.equal(arcs.length, 0);
    plugin.midiSnapshot = null;
    plugin.drawVisualizerRhythm();
    assert.equal(arcs.length, 0);
});
// 48 kHz with a 480-sample hop: 10 ms per analysis frame, 50 frames per beat at 120 BPM.
const FRAMES_PER_BEAT = 50;

// Values created inside the vm context have foreign prototypes; compare their plain JSON form.
const same = (actual, expected) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected);

class PluginBase {
    constructor(name, description) {
        this.name = name;
        this.description = description;
        this.enabled = true;
        this._sectionEnabled = true;
    }

    registerProcessor(processor) { this.processor = processor; }
    _setupMessageHandler() {}
    onMessage() {}
    updateParameters() {}
    cleanup() {}

    parseFiniteNumber(value, minimum, maximum, fallback) {
        const number = Number(value);
        if (!Number.isFinite(number)) return fallback;
        return number < minimum ? minimum : (number > maximum ? maximum : number);
    }
}

async function loadPlugin(globals = {}) {
    const source = await fs.readFile(pluginPath, 'utf8');
    const warnings = [];
    // The wall clock the tempogram scrolls with between telemetry frames, in ms.
    const clock = { now: 1000 };
    const context = vm.createContext({
        PluginBase,
        performance: { now: () => clock.now },
        window: { GraphReadout: { format: { number: (value, digits) => value.toFixed(digits), time: String, percent: String } } },
        console: { warn: (...args) => warnings.push(args), log() {}, error() {} },
        Object, Math, Number, Array, Float32Array, Float64Array, Uint8Array, Set, Map, String, Infinity,
        ...globals
    });
    vm.runInContext(source, context, { filename: pluginPath });
    const plugin = new context.window.RhythmAnalyzerPlugin();
    plugin.id = 7;
    plugin.testClock = clock;
    return { plugin, warnings, clock, context };
}

// Type-28 v3: all forward and committed beats are separate from the onset slots.
function buildFrame({
    generation = 1, frameCount, anchorFrame = frameCount, gateOpen = true, analysisEpoch = 1, period = PERIOD,
    anchorIndex = 0, anchorFraction = 0, strongestBpm = 120, confidence = 0.3, events = [], size = 2024,
    sampleRate = 48000, hop = 480, automaticAnchor = true, preview = null, previewPeriod = period
}) {
    const payload = new DataView(new ArrayBuffer(size));
    if (size !== 2024) return { frameType: 28, formatVersion: 5, payload };
    payload.setFloat32(0, sampleRate, true);
    payload.setUint32(4, generation, true);
    payload.setUint32(8, hop, true);
    payload.setUint32(12, frameCount, true);
    payload.setFloat32(16, frameCount * 0.01, true);
    const slots = [...events];
    if (automaticAnchor && period > 0) slots.push({ committedBeat: true, band: 0,
        frame: anchorFrame + anchorFraction, x: anchorIndex, strength: confidence, period });
    payload.setUint32(28, slots.length, true);
    payload.setUint32(32, gateOpen ? 1 : 0, true);
    payload.setUint32(36, analysisEpoch, true);
    payload.setFloat32(40, confidence, true);
    payload.setFloat32(44, period, true);
    payload.setUint32(48, anchorFrame, true);
    payload.setFloat32(52, anchorFraction, true);
    payload.setUint32(56, anchorIndex, true);
    payload.setFloat32(60, strongestBpm, true);
    slots.forEach((event, slot) => {
        const base = 832 + 32 * slot;
        const beat = Math.floor(event.x);
        const frame = event.frame ?? 0;
        payload.setUint32(base, Math.floor(frame), true);
        payload.setFloat32(base + 4, frame - Math.floor(frame), true);
        payload.setUint32(base + 8, event.epoch ?? analysisEpoch, true);
        payload.setInt32(base + 12, event.unlocked ? 0 : beat, true);
        payload.setFloat32(base + 16, event.unlocked ? 0 : event.x - beat, true);
        payload.setFloat32(base + 20, event.period ?? (event.unlocked ? 0 : period), true);
        payload.setFloat32(base + 24, event.strength ?? 1, true);
        payload.setUint8(base + 28, event.band);
        payload.setUint8(base + 29, event.committedBeat ? 5 : event.hidden ? 4 : event.shown ? 2
            : event.provisional ? 3 : event.unlocked ? 1 : 0);
    });
    if (preview !== null) {
        payload.setUint32(1344, preview.length, true);
        payload.setFloat32(1348, previewPeriod, true);
        preview.forEach((beat, i) => {
            const base = 1352 + 12 * i;
            payload.setInt32(base, Math.floor(beat.frame), true);
            payload.setFloat32(base + 4, beat.frame - Math.floor(beat.frame), true);
            payload.setInt32(base + 8, beat.index, true);
        });
    }
    return { frameType: 28, formatVersion: 5, payload };
}

// Feeds one frame per tracker beat (0.5 s), each carrying the onsets of the beat that just ended.
function feed(plugin, events, options = {}) {
    plugin.testFrame ??= 1;
    const first = Math.floor(events[0].x);
    const last = Math.floor(events[events.length - 1].x);
    for (let beat = first; beat <= last; beat++) {
        plugin.testFrame += FRAMES_PER_BEAT;
        plugin.testClock.now += PERIOD * 1000;
        const chunk = events.filter(event => Math.floor(event.x) === beat).map(event => ({
            ...event,
            frame: plugin.testFrame - FRAMES_PER_BEAT * (beat + 1 - event.x)
        }));
        plugin.handleTelemetry(buildFrame({
            frameCount: plugin.testFrame, anchorIndex: beat + 1, events: chunk, ...options
        }));
    }
}

// One pattern per bar of 4 beats: onsets as [band, beat offset in the bar].
function pattern(bars, onsets, firstBar = 0) {
    const events = [];
    for (let bar = firstBar; bar < firstBar + bars; bar++) {
        for (const [band, offset] of onsets) events.push({ band, x: bar * 4 + offset });
    }
    return events.sort((a, b) => a.x - b.x);
}

// Kick on 1 and 3, snare 10 ms late on 2 and 4, straight eighth hi-hats.
const BACKBEAT = [
    [0, 0], [0, 2], [1, 1.02], [1, 3.02],
    ...Array.from({ length: 8 }, (_, index) => [2, index / 2])
];

// Lens rows: slot-1 marks under the band labels, and offsets whose values sit below their marks.
const LENS_ROWS = [[2, 0, -25], [1, 0, -12], [0, 0, 0], [2, 1, 8], [1, 3, -6], [0, 3, 22], [0, 5, -18]]
    .map(([band, slot, offset]) => ({ band, slot, mean: offset, offset, sd: 4, count: 20 }));

// Ring index of the stored onset of a band at tracker position x in the given epoch.
function eventAt(plugin, band, x, epoch = 1) {
    const u = x + plugin.segments.get(epoch).offset;
    for (let serial = plugin.eventSerial - 1; serial >= 0; serial--) {
        const index = serial % plugin.eventU.length;
        if (plugin.eventBand[index] === band && Math.abs(plugin.eventU[index] - u) < 1e-3) return index;
    }
    throw new Error(`no onset at band ${band}, x ${x}`);
}

// A 2D context that accepts every drawing call and records the drawn text and the stroked line segments. A
// rotated line is recorded at the point it was translated to.
function fakeContext() {
    const texts = [];
    const segments = [];
    let path = [];
    let point = null;
    let origin = null;
    const target = {
        texts,
        segments,
        measureText: text => ({ width: 6 * String(text).length }),
        translate: (x, y) => {
            origin = [x, y];
        },
        restore: () => {
            origin = null;
        },
        fillText: (value, x, y) => {
            texts.push({
                value: String(value), x: origin ? origin[0] : x, y: origin ? origin[1] : y, rotated: origin !== null,
                size: parseFloat(target.font), align: target.textAlign, baseline: target.textBaseline
            });
        },
        beginPath: () => {
            path = [];
        },
        moveTo: (x, y) => {
            point = [x, y];
        },
        lineTo: (x, y) => {
            path.push({ x0: point[0], y0: point[1], x1: x, y1: y });
            point = [x, y];
        },
        stroke: () => segments.push(...path.map(segment => ({ ...segment, lineWidth: target.lineWidth, color: target.strokeStyle })))
    };
    return new Proxy(target, {
        get: (object, key) => (key in object ? object[key] : () => {}),
        set: (object, key, value) => {
            object[key] = value;
            return true;
        }
    });
}

// Box of a recorded text: about 0.55 em per character, one em high around the middle of the line.
function textBox(text) {
    const length = 0.55 * text.size * text.value.length;
    const start = text.align === 'center' ? -length / 2 : text.align === 'right' ? -length : 0;
    const middle = text.baseline === 'alphabetic' ? -0.35 * text.size : 0;
    const half = text.size / 2;
    return text.rotated
        ? { value: text.value, left: text.x + middle - half, right: text.x + middle + half, top: text.y - start - length, bottom: text.y - start }
        : { value: text.value, left: text.x + start, right: text.x + start + length, top: text.y + middle - half, bottom: text.y + middle + half };
}

const clearOf = (box, other) => box.right <= other.left || other.right <= box.left || box.bottom <= other.top || other.bottom <= box.top;

function drawOnce(plugin, width, height, context = fakeContext(), showText = true) {
    plugin.drawGroove(context, {
        width, height, palette: { label: '#000', strongGrid: '#111', subtleGrid: '#222' },
        showText, showAxes: true, text: context,
        drawSignal: (target, draw) => draw(target), markerColor: () => '#333'
    });
    return plugin._readoutFrame;
}

// Append the optional timeline to the unused v5 slots. Each row is [time, id, epoch].
function timelineFrame({ epoch = 7, pending = [], history = [], total = history.length, end = false, ...options }) {
    const frame = buildFrame({ frameCount: 150, ...options });
    const p = frame.payload;
    const header = p.getUint32(28, true) < p.getUint32(1500, true) ? 1312 : 1992;
    p.setUint32(header, 0x31334c54, true);
    p.setUint32(header + 4, epoch, true);
    p.setFloat64(header + 8, p.getFloat32(16, true), true);
    p.setUint32(header + 16, total, true);
    p.setUint32(header + 20, pending.length, true);
    p.setUint32(header + 24, history.length, true);
    p.setUint32(header + 28, Number(end), true);
    let offset = header - history.length * 32 - pending.length * 16;
    for (const [i, [time, id, e = epoch]] of [...history, ...pending].entries()) {
        p.setFloat64(offset, time, true);
        p.setFloat32(offset + 8, PERIOD, true);
        p.setUint32(offset + 12, id, true);
        if (i < history.length) {
            p.setUint32(offset + 16, e, true);
            p.setFloat64(offset + 24, p.getFloat32(16, true), true);
        }
        offset += i < history.length ? 32 : 16;
    }
    return frame;
}

function settleCorrections(plugin) {
    plugin.timelineChangeTime = -Infinity;
    plugin.eventCorrectionTime.fill(-Infinity);
}

function paintedBeats(plugin) {
    settleCorrections(plugin);
    const ctx = fakeContext();
    const { views } = drawOnce(plugin, 900, 600, ctx);
    return ctx.segments.filter(line => line.color === '#111' && line.x0 === line.x1 && line.x0 <= views[0].width).map(line => {
        const view = views.find(v => v.top === line.y0);
        return Number((view.startTime + (line.x0 - view.left) * (view.endTime - view.startTime) / view.width).toFixed(6));
    }).sort((a, b) => a - b);
}

test('timeline lanes paint only received beats, revise timing and preserve the hit at its original time', async () => {
    const { plugin } = await loadPlugin();
    const onset = { band: 1, frame: 101, x: 0.8 };
    const pending = [[0.5, 1], [1.54, 2]];
    plugin.handleTelemetry(timelineFrame({ pending, events: [onset] }));
    same(paintedBeats(plugin), [0.5, 1.54]);
    assert.equal(plugin.ledBeat, null);
    assert.equal(plugin.eventTimed[0], 0, 'the older clock cannot finalize a timeline hit');
    const move = time => plugin.handleTelemetry(timelineFrame({ pending: [pending[0], [time, 3], pending[1]] }));
    move(1);
    same(paintedBeats(plugin), [0.5, 1, 1.54]);
    same(plugin.timelineBeats.map(b => b.id), [1, 3, 2]);
    assert.ok(Math.abs(plugin.eventDeviation[0] - 10) < 1e-6);
    move(1.02);
    same(paintedBeats(plugin), [0.5, 1.02, 1.54]);
    assert.ok(Math.abs(plugin.eventDeviation[0] + 10) < 1e-6);
    const view = plugin._readoutFrame.views[0];
    const point = plugin._eventPoint(0, view);
    assert.ok(Math.abs(view.startTime + point.x / view.width * (view.endTime - view.startTime) - 1.01) < 1e-8);
    assert.match(plugin._readRhythm(view.width, point.y).cursor, /ahead/);
    plugin.handleTelemetry(timelineFrame({ pending }));
    same(paintedBeats(plugin), [0.5, 1.54], 'a withdrawn insertion leaves no line behind');
    const history = [pending[0], [1.02, 4], pending[1]];
    plugin.handleTelemetry(timelineFrame({ history, frameCount: 400, events: [onset] }));
    same(paintedBeats(plugin), [0.5, 1.02, 1.54]);
    assert.equal(plugin.eventTimed[0], 1);
    assert.equal(plugin.eventSerial, 1);
    assert.equal(plugin.pendingOnsets.size, 0);
    plugin.handleTelemetry(timelineFrame({ history, frameCount: 401, end: true }));
    assert.equal(plugin.timelineSerial, 3);
    assert.ok(Math.abs(plugin.eventDeviation[0] + 10) < 1e-6);
    const { x, y } = plugin._eventPoint(0, drawOnce(plugin, 900, 600).views[0]);
    assert.equal(plugin._readRhythm(x, y).rows[0].value, '−10.0 ms');
});

test('timeline corrections move the lanes, beats and hits smoothly to the corrected position', async () => {
    const { plugin, clock } = await loadPlugin();
    const beats = second => [[0.5, 1], [second, 2], [1.5, 3]];
    plugin.handleTelemetry(timelineFrame({ pending: beats(1), events: [{ band: 1, frame: 101, x: 0.8 }] }));
    const drawn = () => {
        const ctx = fakeContext();
        const view = drawOnce(plugin, 900, 600, ctx).views[0];
        const lines = ctx.segments.filter(line => line.color === '#111' && line.x0 === line.x1 && line.y0 === view.top)
            .map(line => line.x0).sort((a, b) => a - b);
        const { x, y } = plugin._eventPoint(0, view);
        return { line: lines.at(-2), x, y, now: view.now };
    };
    const before = drawn();
    plugin.handleTelemetry(timelineFrame({ pending: beats(0.98), frameCount: 152 }));
    const start = drawn();
    const keys = Object.keys(start);
    for (const key of keys) {
        assert.ok(Math.abs(start[key] - before[key]) < 1e-6, `${key} does not jump when a correction arrives`);
    }
    // Hold the audio clock, so only the correction moves the drawing.
    const audioNow = plugin.audioNow(clock.now);
    plugin.audioNow = () => audioNow;
    const states = [start];
    for (let i = 0; i < 60; i++) {
        clock.now += 1000 / 60;
        states.push(drawn());
    }
    settleCorrections(plugin);
    const target = drawn();
    for (const key of keys) {
        const gaps = states.map(state => Math.abs(state[key] - target[key]));
        assert.ok(gaps[0] > 0 && gaps.every((gap, i) => i === 0 || gap <= gaps[i - 1] + 1e-9),
            `${key} approaches the corrected position`);
        assert.ok(gaps.at(-1) < gaps[0] * 1e-3 + 1e-9, `${key} reaches the corrected position`);
    }
});

test('timeline preserves immutable history across missing packets, silence, source changes and MIDI override', async () => {
    const { plugin, clock } = await loadPlugin();
    plugin.setParameters({ sp: 4, ve: true });
    const history = [[0.5, 1, 7], [1, 2, 7]];
    plugin.handleTelemetry(timelineFrame({ pending: [[0.5, 1], [1, 2], [1.5, 3]] }));
    plugin.handleTelemetry(buildFrame({ frameCount: 151 }));
    same(paintedBeats(plugin), [0.5, 1, 1.5]);
    plugin.handleTelemetry(timelineFrame({ frameCount: 201, epoch: 8, history }));
    same(paintedBeats(plugin), [0.5, 1]);
    plugin.handleTelemetry(timelineFrame({ frameCount: 302, epoch: 8, history, pending: [[2.5, 1], [3, 2]] }));
    same(paintedBeats(plugin), [0.5, 1, 2.5, 3]);
    assert.equal(plugin.timelineBeats[2].breakBefore, true);
    plugin.handleMidiSnapshot(midiSnapshot({}, 2));
    assert.equal(drawOnce(plugin, 900, 600).views[0].startTime, undefined);
    plugin.handleMidiSnapshot(null);
    same(paintedBeats(plugin), [0.5, 1, 2.5, 3]);
    plugin.handleTelemetry(timelineFrame({ frameCount: 50, generation: 2, pending: [[0.25, 1]] }));
    same(paintedBeats(plugin), [0.5, 1, 3.27]);
    plugin.handleTelemetry(timelineFrame({ frameCount: 304, generation: 1 }));
    same(paintedBeats(plugin), [0.5, 1, 3.27]);
    clock.now += 60000;
    same(paintedBeats(plugin), []);
    plugin.handleTelemetry(timelineFrame({ frameCount: 51, generation: 2, pending: [[0.25, 1]] }));
    same(paintedBeats(plugin), []);
    plugin.handleTelemetry({ ...timelineFrame({ generation: 1, pending: [[0.25, 1]] }), source: {} });
    same(paintedBeats(plugin), [0.25]);
    plugin.beginTelemetryEpoch();
    assert.equal(plugin.timelineBeats, null);
});

test('the first timeline replaces legacy timing of hits received during an extension backlog', async () => {
    const { plugin } = await loadPlugin();
    // The legacy display was offset in beat units before a complete timeline arrived.
    plugin.displayTimelineOffset = 2;
    const events = [{ band: 0, frame: 25, x: .25 }, { band: 1, frame: 101, x: 1.25 }];
    plugin.handleTelemetry(buildFrame({ frameCount: 150, anchorIndex: 3, events }));
    assert.equal(plugin.timelineBeats, null);
    same(Array.from(plugin.eventTimed.subarray(0, 2)), [1, 1]);
    same(Array.from(plugin.eventTimelineOffset.subarray(0, 2)), [2, 2]);
    plugin.handleTelemetry(timelineFrame({ frameCount: 200, history: [[.5, 1], [1, 2], [1.5, 3]], events }));
    assert.equal(plugin.eventSerial, 2, 'the repeated onset preserves its identity');
    same(Array.from(plugin.eventTimelineOffset.subarray(0, 2)), [0, 0]);
    same(Array.from(plugin.eventLocated.subarray(0, 2)), [0, 1]);
    same(Array.from(plugin.eventTimed.subarray(0, 2)), [0, 1]);
    assert.equal(plugin.eventEpoch[1], 7);
    assert.equal(plugin.eventSlot[1], 0);
    assert.ok(Math.abs(plugin.eventDeviation[1] - 10) < 1e-6);
    const point = plugin._eventPoint(1, drawOnce(plugin, 900, 600).views[0]);
    const view = plugin._readoutFrame.views[0];
    assert.ok(Math.abs(view.startTime + point.x / view.width * (view.endTime - view.startTime) - 1.01) < 1e-8);
});

test('an invalid optional timeline cannot suppress the original v5 events', async () => {
    const { plugin } = await loadPlugin();
    const events = [{ frame: 140, x: 3, band: 0, shown: true }];
    const overflow = timelineFrame({ events });
    overflow.payload.setUint32(1992 + 20, 13, true);
    for (const frame of [overflow, timelineFrame({ events, pending: [[0.2, 1], [0.1, 2]] }),
        timelineFrame({ events, pending: [[0.2, 1], [0.5, 1]] })]) {
        const snapshot = plugin.parseTelemetryFrame(frame);
        assert.equal(snapshot.timeline, null);
        assert.equal(snapshot.shownBeats.length, 1);
    }
});

test('the lens uses the same committed timeline as the grid, including when it arrives beside drum hits', async () => {
    const { plugin } = await loadPlugin();
    const beats = Array.from({ length: 6 }, (_, i) => [0.5 * (i + 1), i + 1]);
    const events = beats.slice(0, -1).map(([time]) => ({ band: 0, frame: time * 100 + 1, x: 0.25 }));
    plugin.handleTelemetry(timelineFrame({ frameCount: 310, events, pending: beats }));
    assert.equal(plugin.lensSummary(), null);
    plugin.handleTelemetry(timelineFrame({ frameCount: 500, history: beats }));
    const [row] = plugin.lensSummary().rows;
    assert.equal(row.slot, 0, 'onsets near the beat use the timeline, not the older 16th-note slot');
    assert.equal(row.count, 5);
    plugin.setParameters({ dm: 'drums' });
    const drum = timelineFrame({ frameCount: 510, automaticAnchor: false, total: 6, pending: [[5, 7]] });
    const p = drum.payload;
    // The drum event leaves the band array as the emptier one.
    new Uint8Array(p.buffer).copyWithin(1296, 1976);
    new Uint8Array(p.buffer).fill(0, 1976);
    p.setUint32(1496, 1, true);
    p.setUint32(1500, 1, true);
    p.setUint8(1512 + 29, 1);
    plugin.handleTelemetry(drum);
    assert.equal(plugin.eventSerial, 1);
    assert.equal(plugin.timelineBeats.at(-1).time, 5);
});

test('the first new beat survives an overlapping end forecast, and a range reset excludes old commits', async () => {
    const { plugin } = await loadPlugin();
    plugin.handleTelemetry(timelineFrame({ frameCount: 150, history: [[1.54, 1]], end: true }));
    plugin.handleTelemetry(timelineFrame({ generation: 2, frameCount: 50, history: [[0.01, 1]] }));
    const beats = plugin.timelineBeats;
    assert.equal(beats.length, 2);
    assert.equal(beats[0].time, 1.54);
    assert.ok(beats[1].time > beats[0].time && beats[1].breakBefore);
    plugin.setParameters({ mn: 60 });
    for (const frameCount of [51, 52]) {
        plugin.handleTelemetry(timelineFrame({ generation: 2, frameCount, epoch: 8,
            history: [[0.01, 1, 7]], pending: [[0.5, 1]] }));
        same(paintedBeats(plugin), [0.5]);
    }
});

test('parseTelemetryFrame accepts the contract layout and rejects malformed frames once', async () => {
    const { plugin, warnings } = await loadPlugin();
    const snapshot = plugin.parseTelemetryFrame(buildFrame({
        frameCount: 10, events: [{ band: 1, x: 3.02, frame: 7.25 }]
    }));
    assert.equal(snapshot.events.length, 1);
    assert.equal(snapshot.events[0].position.toFixed(4), '3.0200');
    assert.equal(snapshot.events[0].beatFraction.toFixed(4), '0.0200');
    assert.ok(Math.abs(snapshot.events[0].time - 0.0725) < 1e-9);
    assert.equal(plugin.parseTelemetryFrame(buildFrame({ frameCount: 10, size: 1340 })), null);
    const badBand = buildFrame({ frameCount: 10, events: [{ band: 1, x: 1 }] });
    badBand.payload.setUint8(832 + 28, 3);
    assert.equal(plugin.parseTelemetryFrame(badBand), null);
    assert.equal(plugin.parseTelemetryFrame({ ...badBand, frameType: 26 }), null);
    assert.equal(warnings.length, 1);
});

test('timing is relative to the recent beats and the lens reports offset, swing and jitter', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(16, BACKBEAT));
    assert.ok(Math.abs(plugin.eventDeviation[eventAt(plugin, 1, 61.02)] - 10) < 0.01);
    assert.ok(Math.abs(plugin.eventDeviation[eventAt(plugin, 0, 62)]) < 0.01);
    assert.equal(plugin.eventSlot[eventAt(plugin, 2, 61.5)], 3);
    const lens = plugin.lensSummary();
    const mid = lens.rows.filter(row => row.band === 1);
    assert.equal(mid.length, 1);
    assert.equal(mid[0].slot, 0);
    assert.ok(Math.abs(mid[0].offset - 10) < 0.01);
    for (const row of lens.rows.filter(entry => entry.band !== 1)) assert.ok(Math.abs(row.offset) < 0.01);
    assert.ok(lens.jitter < 0.01, `jitter ${lens.jitter}`);
    assert.ok(Math.abs(lens.swing - 1) < 1e-4);
});

test('a common late offset is treated as latency, not groove', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(8, [[0, 0.04], [2, 0.54]]));
    assert.ok(Math.abs(plugin.eventRawDeviation[eventAt(plugin, 0, 28.04)] - 20) < 0.01);
    assert.ok(Math.abs(plugin.eventDeviation[eventAt(plugin, 0, 28.04)]) < 0.01);
    assert.ok(Math.abs(plugin.eventDeviation[eventAt(plugin, 0, 0.04)] - 20) < 0.01, 'no reference before 4 onsets');
});

test('an epoch whose onsets sit on thirds switches to the triplet grid', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(4, [[2, 0], [2, 1 / 3], [2, 2 / 3], [2, 1], [2, 4 / 3], [2, 5 / 3]]));
    const segment = plugin.segments.get(1);
    assert.ok(segment.triplet > segment.straight);
    assert.equal(plugin.eventSlot[eventAt(plugin, 2, 12 + 2 / 3)], 4);
    assert.ok(Math.abs(plugin.eventDeviation[eventAt(plugin, 2, 12 + 2 / 3)]) < 0.01);
});

test('onsets absent one and two spans earlier are marked new, and the span is re-evaluated', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, [...pattern(8, BACKBEAT), ...pattern(4, [[0, 0], [0, 1.5], [1, 1], [1, 3]], 8)]);
    assert.equal(plugin.eventNovel[eventAt(plugin, 0, 4)], 0, 'no ring within one span of the lock');
    assert.equal(plugin.eventNovel[eventAt(plugin, 0, 28)], 0);
    assert.equal(plugin.eventNovel[eventAt(plugin, 0, 33.5)], 1);
    assert.equal(plugin.eventNovel[eventAt(plugin, 0, 37.5)], 1);
    assert.equal(plugin.eventNovel[eventAt(plugin, 0, 36)], 0);
    plugin.setParameters({ sp: 4 });
    assert.equal(plugin.eventNovel[eventAt(plugin, 0, 33.5)], 1);
    assert.equal(plugin.eventNovel[eventAt(plugin, 0, 37.5)], 0);
});

test('lens marks and spread ease toward updated values between telemetry frames and match the readout', async () => {
    const { plugin, clock } = await loadPlugin();
    let summary = { rows: [{ band: 1, slot: 3, offset: 0, sd: 4, count: 20 }], swing: 1, jitter: 4 };
    plugin.lensSummary = () => summary;
    drawOnce(plugin, 900, 600);
    summary = { rows: [{ band: 1, slot: 3, offset: 20, sd: 10, count: 20 }], swing: 1, jitter: 10 };
    assert.equal(drawOnce(plugin, 900, 600).lensSummary.rows[0].offset, 0, 'a new value does not jump at the same time');
    clock.now += 100;
    const context = fakeContext();
    const frame = drawOnce(plugin, 900, 600, context);
    const row = frame.lensSummary.rows[0];
    const weight = 1 - Math.exp(-0.5);
    assert.ok(Math.abs(row.offset - 20 * weight) < 1e-10);
    assert.ok(Math.abs(row.sd - (4 + 6 * weight)) < 1e-10);
    const { lens } = frame;
    const x = lens.left + 3.5 * lens.width / 6 + row.offset * 0.42 * lens.width / 6 / 30;
    assert.ok(context.segments.some(line => line.lineWidth === 2 && line.x0 === x && line.x1 === x), 'the tick uses the eased offset');
    const readout = plugin._readRhythm(lens.left + 3.5 * lens.width / 6, lens.top + lens.height / 2);
    assert.equal(readout.rows[0].value.map(part => typeof part === 'string' ? part : part.text).join(''), `+${row.offset.toFixed(1)} ms ± ${row.sd.toFixed(1)} ms`);
    assert.equal(summary.rows[0].offset, 20, 'drawing leaves the analysis untouched');
    assert.equal(summary.rows[0].sd, 10);
    // A changing target starts from the current display, without restarting from the old target.
    summary = { ...summary, rows: [{ ...summary.rows[0], offset: -10, sd: 2 }] };
    clock.now += 100;
    const next = drawOnce(plugin, 900, 600).lensSummary.rows[0];
    assert.ok(Math.abs(next.offset - (row.offset + weight * (-10 - row.offset))) < 1e-10);
    assert.ok(Math.abs(next.sd - (row.sd + weight * (2 - row.sd))) < 1e-10);
});

test('lens easing has the same settling time at different drawing rates', async () => {
    for (const frames of [12, 36, 86]) {
        const { plugin, clock } = await loadPlugin();
        let offset = -20;
        plugin.lensSummary = () => ({ rows: [{ band: 2, slot: 0, offset, sd: 3, count: 10 }], swing: 1, jitter: 3 });
        drawOnce(plugin, 900, 600);
        offset = 20;
        let previous = -20;
        for (let step = 1; step <= frames; step++) {
            clock.now = 1000 + 600 * step / frames;
            const current = drawOnce(plugin, 900, 600).lensSummary.rows[0].offset;
            assert.ok(current > previous && current < offset, 'the mark approaches without overshooting');
            previous = current;
        }
        assert.ok(Math.abs(previous - (20 - 40 * Math.exp(-3))) < 1e-10);
    }
});

test('lens easing discards old cells after missing data, a new epoch or a reset', async () => {
    const { plugin, clock } = await loadPlugin();
    plugin.handleTelemetry(buildFrame({ frameCount: 10 }));
    let summary = { rows: [{ band: 1, slot: 0, offset: -20, sd: 5, count: 10 }], swing: 1, jitter: 5 };
    plugin.lensSummary = () => summary;
    drawOnce(plugin, 900, 600);
    summary = { rows: [], swing: NaN, jitter: NaN };
    same(drawOnce(plugin, 900, 600).lensSummary.rows, []);
    summary = { rows: [{ band: 1, slot: 0, offset: 20, sd: 2, count: 10 }], swing: 1, jitter: 2 };
    assert.equal(drawOnce(plugin, 900, 600).lensSummary.rows[0].offset, 20);
    summary = null;
    assert.equal(drawOnce(plugin, 900, 600).lensSummary, null);
    summary = { rows: [{ band: 1, slot: 0, offset: -10, sd: 6, count: 10 }], swing: 1, jitter: 6 };
    assert.equal(drawOnce(plugin, 900, 600).lensSummary.rows[0].offset, -10);
    plugin.handleTelemetry(buildFrame({ frameCount: 20, analysisEpoch: 2 }));
    summary.rows[0].offset = 15;
    clock.now += 10;
    assert.equal(drawOnce(plugin, 900, 600).lensSummary.rows[0].offset, 15, 'a new lock starts fresh');
    plugin.clearHistory();
    summary.rows[0].offset = -15;
    assert.equal(drawOnce(plugin, 900, 600).lensSummary.rows[0].offset, -15);
});

test('a new lock epoch re-aligns without moving the beat clock back and restarts the lens', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(16, BACKBEAT));
    const before = plugin.beatClock;
    const oldEnd = plugin.segments.get(1).endU;
    // The new epoch counts beats from 100 and is a quarter beat later.
    feed(plugin, pattern(1, [[0, 0.25], [1, 1.25]], 25), { analysisEpoch: 2 });
    const segment = plugin.segments.get(2);
    assert.equal(segment.reanchor, true);
    assert.equal(segment.startU, oldEnd);
    assert.ok(plugin.beatClock >= before);
    same(plugin.lensSummary().rows, []);
    assert.equal(drawOnce(plugin, 900, 600).valid, true);
    const clock = plugin.beatClock;
    drawOnce(plugin, 900, 600);
    assert.equal(plugin.beatClock, clock, 'drawing never advances the clock');
});

test('a closed tick gate preserves committed analysis, while digital silence clears only current readings', async () => {
    const { plugin } = await loadPlugin();
    const palette = { label: '#000', strongGrid: '#111' };
    assert.equal(plugin._headerItems(null, palette, () => '#333')[0][1].suffix.trim(), 'BPM  searching');
    feed(plugin, pattern(4, BACKBEAT));
    const previous = plugin.beatClock;
    feed(plugin, pattern(2, BACKBEAT, 4), { gateOpen: false, confidence: 0.2 });
    assert.ok(plugin.beatClock > previous);
    assert.ok(plugin.openSegment);
    assert.ok(plugin.lensSummary());
    const header = plugin._headerItems(null, palette, () => '#333')[0][1];
    assert.equal(header.text + header.suffix, '120.0 BPM  searching');
    assert.equal(plugin._headerItems(null, palette, () => '#333')[0][1].opacity, Math.fround(0.2));
    const clock = plugin.beatClock;
    plugin.handleTelemetry(buildFrame({ frameCount: plugin.testFrame + 100, period: 0, confidence: 0, strongestBpm: 0, gateOpen: false }));
    assert.equal(plugin.beatClock, clock);
    assert.equal(plugin.openSegment, null);
    assert.equal(plugin.lensSummary(), null);
    assert.equal(drawOnce(plugin, 375, 500).valid, true);
});

test('idle lanes keep scrolling through silence and missing telemetry without bringing old hits back on resume', async () => {
    for (const silencePackets of [true, false]) {
        const { plugin, clock } = await loadPlugin();
        plugin.setParameters(ALL_PANELS);
        feed(plugin, pattern(16, BACKBEAT));
        const rawEvents = Array.from(plugin.eventU);
        const rawTimes = Array.from(plugin.eventTime);
        const lens = JSON.stringify(plugin.lensSummary());
        const initial = drawOnce(plugin, 900, 650);
        const lastFrame = plugin.lastFrameCount;
        const lastU = plugin.beatClock;
        const oldestNew = plugin.eventSerial;
        if (silencePackets) plugin.handleTelemetry(buildFrame({ frameCount: lastFrame + 1,
            period: 0, confidence: 0, strongestBpm: 0, gateOpen: false }));
        clock.now += 100;
        const first = drawOnce(plugin, 900, 650);
        clock.now += 100;
        const second = drawOnce(plugin, 900, 650);
        assert.ok(first.displayU > initial.displayU && second.displayU > first.displayU,
            'visible origins move on successive idle frames');
        for (const frame of [first, second]) frame.views.forEach((view, row) => {
            assert.equal(view.uRight, frame.displayU - row * plugin.sp, 'all rows share one advancing origin');
        });
        clock.now += 60000;
        const idle = drawOnce(plugin, 900, 650);
        assert.ok(idle.views.at(-1).uRight - plugin.sp > lastU, 'old hits leave even the last echo window');
        same(Array.from(plugin.eventU), rawEvents);
        same(Array.from(plugin.eventTime), rawTimes);
        assert.equal(plugin.beatClock, lastU, 'idle rendering does not alter committed statistics');
        if (!silencePackets) assert.equal(JSON.stringify(plugin.lensSummary()), lens);
        plugin.handleTelemetry(buildFrame({ frameCount: lastFrame + 2, analysisEpoch: 2,
            period: 0, confidence: 0.3, strongestBpm: 120, gateOpen: false,
            events: [{ band: 1, frame: lastFrame + 1, x: 0, unlocked: true }] }));
        const unlocated = drawOnce(plugin, 900, 650);
        const immediate = plugin._eventPoint(oldestNew % plugin.eventU.length, unlocated.views[0]);
        assert.equal(immediate.x, unlocated.views[0].left + unlocated.views[0].width,
            'a first resumed hit appears immediately even before a beat clock becomes available');
        plugin.handleTelemetry(buildFrame({ frameCount: lastFrame + 2, analysisEpoch: 2,
            anchorIndex: 0, events: [{ band: 1, frame: lastFrame + 1, x: 0.2, provisional: true }] }));
        const resumed = drawOnce(plugin, 900, 650);
        assert.equal(resumed.displayU, idle.displayU, 'the first resumed receipt never steps backward');
        clock.now += 1000;
        const settled = drawOnce(plugin, 900, 650);
        assert.ok(settled.displayU > idle.displayU, 'the resumed clock keeps the idle interval after correction settles');
        let oldVisible = 0;
        for (const view of settled.views) plugin.forEachEvent(view.uRight - view.span, view.uRight,
            index => { if (index < oldestNew) oldVisible++; }, oldestNew, true);
        assert.equal(oldVisible, 0, 'ancient results do not reappear after resumed telemetry');
        const point = plugin._eventPoint(oldestNew % plugin.eventU.length, settled.views[0]);
        assert.ok(point.x >= settled.views[0].left && point.x <= settled.views[0].left + settled.views[0].width,
            'new hits appear in the current timeline');
        plugin.handleTelemetry(buildFrame({ frameCount: lastFrame + 102, analysisEpoch: 2,
            anchorIndex: 2, events: [{ band: 1, frame: lastFrame + 1, x: 0.4 }] }));
        const committed = drawOnce(plugin, 900, 650);
        const corrected = plugin._eventPoint(oldestNew % plugin.eventU.length, committed.views[0]);
        assert.equal(corrected.x, point.x, 'the resumed provisional point retains its displayed identity at commit');
        assert.equal(corrected.y, point.y);
        assert.equal(plugin.eventSerial, oldestNew + 1);
        assert.equal(plugin.eventTime[oldestNew % plugin.eventU.length], (lastFrame + 1) * 0.01);
    }
});

test('span snaps to the nearest supported value', async () => {
    const { plugin } = await loadPlugin();
    assert.equal(plugin.sp, 8);
    for (const [input, expected] of [['12', 12], [13, 12], [100, 16], [1, 4], [10, 8], ['x', 8]]) {
        plugin.setParameters({ sp: input });
        assert.equal(plugin.sp, expected, `sp ${input}`);
        plugin.setParameters({ sp: 8 });
    }
    same(Object.keys(plugin.getParameters()), ['type', 'enabled', 'mn', 'mx', 'ck', 'dm', 'sp', 'vt', 'vm', 've', 'vl']);
});

test('Max BPM stays at least 1.25 x Min BPM and only a changed range restarts the analysis', async () => {
    const { plugin } = await loadPlugin();
    let restarts = 0;
    const begin = plugin.beginTelemetryEpoch;
    plugin.beginTelemetryEpoch = function () {
        restarts++;
        return begin.call(this);
    };
    const range = () => [plugin.mn, plugin.mx];
    plugin.setParameters({ mn: 100, mx: 110 });
    assert.deepEqual(range(), [100, 125]);
    plugin.setParameters({ mn: 160 });
    assert.deepEqual(range(), [160, 200], 'a Min BPM edit raises Max BPM');
    plugin.setParameters({ mx: 150 });
    assert.deepEqual(range(), [120, 150], 'an in-range Max BPM edit lowers Min BPM');
    plugin.setParameters({ mn: 60, mx: 240 });
    restarts = 0;
    // The number box sends every typed prefix of '180'; clamped prefixes raise Max BPM and keep Min BPM.
    assert.deepEqual(['1', '18', '180'].map(value => {
        plugin.setParameters({ mx: value });
        return range();
    }), [[60, 75], [60, 75], [60, 180]]);
    assert.equal(restarts, 2, 'the unchanged pair after "18" does not restart');
    plugin.setParameters({ mn: 60, sp: 4 });
    assert.equal(restarts, 2, 'a span change keeps the analysis');
});

test('a newer generation keeps the history and continues its frames and epochs, and an older one is ignored', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(16, BACKBEAT), { generation: 5 });
    const stored = plugin.eventSerial;
    plugin.handleTelemetry(buildFrame({ generation: 4, frameCount: plugin.testFrame + 10 }));
    assert.equal(plugin.eventSerial, stored);
    const lastFrame = plugin.lastFrameCount;
    const clock = plugin.beatClock;
    // The kernel restarts its frames and lock epochs; epoch 1 of the new generation is a new segment.
    plugin.handleTelemetry(buildFrame({ generation: 6, frameCount: 3, events: [{ band: 0, x: 0.5, frame: 1 }] }));
    assert.equal(plugin.activeGeneration, 6);
    assert.equal(plugin.eventSerial, stored + 1);
    assert.equal(plugin.lastFrameCount, lastFrame + 3);
    assert.ok(plugin.beatClock >= clock);
    assert.equal(plugin.segments.size, 2);
    const index = stored % plugin.eventU.length;
    assert.equal(plugin.eventEpoch[index], 2 ** 32 + 1);
    assert.equal(plugin.eventTimed[index], 1);
});

test('a new telemetry source restarts the generation fence', async () => {
    const { plugin } = await loadPlugin();
    const first = {};
    plugin.handleTelemetry({ ...buildFrame({ generation: 9, frameCount: 5 }), source: first });
    plugin.handleTelemetry({ ...buildFrame({ generation: 9, frameCount: 55, events: [{ band: 0, x: 0 }] }), source: first });
    assert.equal(plugin.eventSerial, 1);
    plugin.handleTelemetry({ ...buildFrame({ generation: 1, frameCount: 3 }), source: {} });
    assert.equal(plugin.activeGeneration, 1);
    assert.equal(plugin.eventSerial, 0);
});

test('the click and the panel toggles default as specified and keep the history', async () => {
    const { plugin } = await loadPlugin();
    same(plugin.getParameters(), {
        type: 'RhythmAnalyzerPlugin', enabled: true, mn: 40, mx: 240, ck: false, dm: 'band', sp: 8, vt: false, vm: true, ve: false, vl: true
    });
    const bare = Object.create(Object.getPrototypeOf(plugin));
    bare.initializeDisplayState();
    same({ ck: bare.ck, vt: bare.vt, vm: bare.vm, ve: bare.ve, vl: bare.vl }, { ck: false, vt: false, vm: true, ve: false, vl: true });
    feed(plugin, pattern(8, BACKBEAT));
    const stored = plugin.eventSerial;
    plugin.setParameters({ ck: 1, vt: 0, vm: false, ve: '', vl: false });
    same({ ck: plugin.ck, vt: plugin.vt, vm: plugin.vm, ve: plugin.ve, vl: plugin.vl },
        { ck: true, vt: false, vm: false, ve: false, vl: false });
    assert.equal(plugin.eventSerial, stored);
    assert.ok(plugin.lensSummary());
});

test('only enabled panels are laid out and read out, reflowed below the header', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(8, BACKBEAT));
    const names = [['strip', 'vt'], ['main', 'vm'], ['echo', 've'], ['lens', 'vl']];
    for (const [width, height] of [[900, 600], [375, 700]]) {
        for (let mask = 0; mask < 16; mask++) {
            const label = `${width}x${height} mask ${mask}`;
            const enabled = Object.fromEntries(names.map(([, key], bit) => [key, Boolean(mask & (1 << bit))]));
            plugin.setParameters(enabled);
            const frame = drawOnce(plugin, width, height);
            assert.equal(frame.valid, true, label);
            same(names.map(([name]) => Boolean(frame[name])), names.map(([, key]) => enabled[key]));
            const headerBottom = Math.max(...frame.header.map(rect => rect.top + rect.height));
            frame.panels.forEach((panel, index) => {
                assert.ok(panel.left >= 0 && panel.top >= headerBottom, label);
                assert.ok(panel.left + panel.width <= width && panel.top + panel.height <= height + 1e-6, label);
                for (const other of frame.panels.slice(index + 1)) {
                    assert.ok(panel.left + panel.width <= other.left || other.left + other.width <= panel.left ||
                        panel.top + panel.height <= other.top || other.top + other.height <= panel.top, `${label} overlap`);
                }
            });
            assert.equal(frame.views.length > 0, enabled.vm || enabled.ve, label);
            if (!mask) assert.equal(plugin._readRhythm(width / 2, height - 10), null, 'header only');
        }
    }
    plugin.setParameters({ vt: true, vm: true, ve: true, vl: true });
    assert.equal(drawOnce(plugin, 375, 700).strip.height, 90, 'a narrow canvas keeps the tempogram tall enough for its labels');
    plugin.setParameters({ vt: false, vm: false, ve: false, vl: true });
    assert.ok(drawOnce(plugin, 900, 600).lens.width > 800, 'the lens takes the full width without the lanes');
    plugin.setParameters({ vt: true, vm: true, ve: true, vl: true });
    const full = drawOnce(plugin, 900, 600);
    assert.equal(full.lens.top, full.main.top, 'the landscape lens sits beside the lanes');
    plugin.setParameters({ vt: false, ve: false });
    const aligned = drawOnce(plugin, 900, 600);
    assert.ok(aligned.lens.top === aligned.main.top && aligned.lens.height === aligned.main.height,
        'beside the lanes alone the lens rows line up with the lane rows');
    plugin.setParameters({ vt: true, ve: true });
    // The lanes show the newest window, so the echo rows then start one window back.
    assert.equal(full.views.find(view => view.echo).uRight, full.displayU - plugin.sp);
    plugin.setParameters({ vm: false });
    const withoutLanes = drawOnce(plugin, 900, 600);
    assert.equal(withoutLanes.views[0].uRight, withoutLanes.displayU, 'without the lanes the newest window stays');
});

test('on a narrow canvas the lens band labels and offset values stay clear of the marks', async () => {
    const { plugin } = await loadPlugin();
    plugin.setParameters(ALL_PANELS);
    feed(plugin, pattern(8, BACKBEAT));
    plugin.lensSummary = () => ({ rows: LENS_ROWS, swing: 1, jitter: 5 });
    // A 359x479 item on a 359- and a 434-px canvas: at the second scale the lens floor is not an exact float sum.
    for (const [vm, canvasWidth] of [[true, 359], [false, 359], [true, 434]]) {
        plugin.setParameters({ vm });
        const dpr = canvasWidth / 359;
        Object.assign(plugin, { graphCssWidth: 359, graphDpr: dpr });
        const context = fakeContext();
        const { lens } = drawOnce(plugin, canvasWidth, Math.round(479 * dpr), context);
        const inLens = (x, y) => x >= lens.left && x <= lens.left + lens.width && y >= lens.top && y <= lens.top + lens.height;
        const boxes = context.texts.filter(text => inLens(text.x, text.y) && /^(High|Mid|Low|[+−]\d+)$/.test(text.value)).map(textBox);
        const marks = context.segments.filter(segment => segment.lineWidth === 2 * dpr && segment.x0 === segment.x1 && inLens(segment.x0, segment.y0));
        assert.equal(marks.length, LENS_ROWS.length, `vm ${vm} canvas ${canvasWidth}`);
        assert.equal(boxes.filter(box => /^[HML]/.test(box.value)).length, 3, `vm ${vm} canvas ${canvasWidth}`);
        assert.ok(boxes.some(box => /\d/.test(box.value)), `vm ${vm} canvas ${canvasWidth} draws offset values`);
        for (const box of boxes) {
            for (const mark of marks) {
                const clear = box.right <= mark.x0 - mark.lineWidth / 2 || box.left >= mark.x0 + mark.lineWidth / 2 ||
                    box.bottom <= Math.min(mark.y0, mark.y1) || box.top >= Math.max(mark.y0, mark.y1);
                assert.ok(clear, `vm ${vm} canvas ${canvasWidth}: '${box.value}' touches the mark at x ${mark.x0.toFixed(1)}`);
            }
        }
    }
});

test('the timing lanes show their guide values beside the band names in an ordinary item', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(8, BACKBEAT));
    const context = fakeContext();
    const { main } = drawOnce(plugin, 900, 500, context);
    // The band names and guide values drawn over the lanes.
    const boxes = context.texts.filter(text => text.y >= main.top && text.y <= main.top + main.height && /^(High|Mid|Low|[+−]20)$/.test(text.value))
        .map(textBox);
    same(['+20', '−20'].map(value => boxes.filter(box => box.value === value).length), [3, 3]);
    boxes.forEach((box, index) => {
        for (const other of boxes.slice(index + 1)) assert.ok(clearOf(box, other), `'${box.value}' overlaps '${other.value}'`);
    });
});

test('a timing lane shows both its guide values or neither, also in small items', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(8, BACKBEAT));
    for (const [width, height, panels] of [[900, 500, {}], [240, 240, { ve: false }], [160, 600, {}]]) {
        plugin.setParameters({ ve: true, ...panels });
        const context = fakeContext();
        const { main } = drawOnce(plugin, width, height, context);
        const item = `${width}x${height} ${JSON.stringify(panels)}`;
        const guides = context.texts.filter(text => text.y >= main.top && text.y <= main.top + main.height && /^[+−]20$/.test(text.value));
        // The lane a value belongs to: the three lanes share the main panel's height.
        for (let lane = 0; lane < 3; lane++) {
            const inLane = guides.filter(text => Math.floor((text.y - main.top) / (main.height / 3)) === lane).map(text => text.value).sort();
            assert.ok(inLane.length === 0 || (inLane.length === 2 && inLane[0] !== inLane[1]), `${item} lane ${lane}: ${inLane.join(' ')}`);
        }
    }
});

test('in small items every text over the graph is legible and clear of the other texts', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(8, BACKBEAT));
    plugin.lensSummary = () => ({ rows: LENS_ROWS, swing: 1, jitter: 5 });
    for (const [width, height, panels] of [[240, 240, {}], [240, 240, { vt: false, ve: false }], [260, 200, {}], [320, 180, {}], [200, 300, {}]]) {
        plugin.setParameters({ vt: true, ve: true, ...panels });
        const context = fakeContext();
        drawOnce(plugin, width, height, context);
        const item = `${width}x${height} ${JSON.stringify(panels)}`;
        // The header is laid out on its own; every other text is drawn over the graph, at 11 px or more.
        const texts = context.texts.filter(text => text.baseline !== 'top');
        for (const text of texts) assert.ok(text.size >= 0.8 * 11, `${item}: '${text.value}' at ${text.size.toFixed(1)} px`);
        const boxes = texts.map(textBox);
        boxes.forEach((box, index) => {
            for (const other of boxes.slice(index + 1)) assert.ok(clearOf(box, other), `${item}: '${box.value}' overlaps '${other.value}'`);
        });
    }
});

test('a lens too short for its text rows drops them and never draws outside its rect', async () => {
    const { plugin } = await loadPlugin();
    feed(plugin, pattern(8, BACKBEAT));
    plugin.lensSummary = () => ({ rows: LENS_ROWS, swing: 1, jitter: 5 });
    const context = fakeContext();
    const drawLens = plugin._drawLens;
    let drawn;
    plugin._drawLens = (target, rect, ...rest) => {
        const before = { texts: context.texts.length, segments: context.segments.length };
        drawLens.call(plugin, target, rect, ...rest);
        drawn = { rect, texts: context.texts.slice(before.texts), segments: context.segments.slice(before.segments) };
    };
    for (const [width, height, vt] of [[240, 140, true], [160, 240, true], [120, 200, true], [120, 200, false]]) {
        context.texts.length = context.segments.length = 0;
        plugin.setParameters({ vt, vm: true, ve: true, vl: true });
        drawOnce(plugin, width, height, context);
        const { rect, texts, segments } = drawn;
        const item = `${width}x${height} vt ${vt}`;
        assert.ok(segments.length > 0, `${item} still draws the lens`);
        const inside = (x, y) => x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height;
        for (const { x0, y0, x1, y1 } of segments) assert.ok(inside(x0, y0) && inside(x1, y1), `${item}: line outside the lens`);
        for (const text of texts) assert.ok(inside(text.x, text.y), `${item}: '${text.value}' outside the lens`);
    }
});

test('the header layout does not move as its values change width', async () => {
    const { plugin } = await loadPlugin();
    const layout = () => JSON.parse(JSON.stringify(drawOnce(plugin, 900, 600).header));
    const searching = layout();
    feed(plugin, pattern(8, BACKBEAT), { strongestBpm: 69 });
    same(layout(), searching);
    feed(plugin, pattern(1, BACKBEAT, 8), { strongestBpm: 216 });
    same(layout(), searching);
});

test('compact MIDI headers leave room for the plots and fit wider tempos to the numeric fields', async () => {
    const { plugin } = await loadPlugin();
    const context = fakeContext();
    const stack = [], labels = new Map();
    context.measureText = value => ({ width: String(value).length * parseFloat(context.font) * 0.5 });
    let scaleX = 1;
    context.save = () => stack.push(scaleX);
    context.restore = () => { scaleX = stack.pop(); };
    context.scale = x => { scaleX *= x; };
    plugin.canvas = { width: 400, height: 75 };
    plugin.ctx = context;
    plugin.displayOptions = { showBeat: false, textContext: {
        strokeText() {},
        fillText(value, x, y, centerOffset) {
            labels.set(value, { anchor: x * scaleX, center: (x + centerOffset) * scaleX,
                width: context.measureText(value).width * scaleX, scaleX });
        }
    } };
    plugin.midiSnapshot = midiSnapshot({}, 0);
    plugin.drawVisualizerRhythm();
    assert.ok(plugin._readoutFrame.main?.height > 0 && plugin._readoutFrame.lens?.height > 0);
    const half = labels.get('60'), double = labels.get('240');
    assert.equal(half.scaleX, 1);
    assert.equal(double.scaleX, 1);

    plugin.midiSnapshot = { ...plugin.midiSnapshot, beat: { quarter: 0, bpm: 60000000 }, speed: 4 };
    plugin.drawVisualizerRhythm();
    for (const [label, prefix, ordinary] of [
        ['120000000', '×½ ', half], ['480000000', '×2 ', double]
    ]) {
        const wide = labels.get(label);
        const caption = labels.get(prefix);
        assert.ok(Math.abs(wide.anchor - ordinary.anchor) < 1e-9);
        assert.ok(Math.abs(wide.center - caption.center) < 1e-9);
        assert.ok(Math.abs((wide.anchor - wide.width) - (caption.anchor + caption.width)) < 1e-9);
        assert.equal(caption.scaleX, 1);
    }
});

test('High is on top in lanes, echo rows, lens and readout', async () => {
    const { plugin } = await loadPlugin();
    plugin.setParameters(ALL_PANELS);
    feed(plugin, pattern(16, BACKBEAT));
    const frame = drawOnce(plugin, 900, 600);
    const main = frame.views.find(view => !view.echo);
    for (const view of [main, frame.views.find(view => view.echo)]) {
        const high = plugin._eventPoint(eventAt(plugin, 2, 62), view).y;
        const mid = plugin._eventPoint(eventAt(plugin, 1, 61.02), view).y;
        const low = plugin._eventPoint(eventAt(plugin, 0, 62), view).y;
        assert.ok(high < mid && mid < low, `${high} ${mid} ${low}`);
    }
    const point = plugin._eventPoint(eventAt(plugin, 2, 62), main);
    assert.equal(plugin._readRhythm(point.x, point.y).rows[0].label, 'High');
    const lens = plugin._readRhythm(frame.lens.left + 1, frame.lens.top + frame.lens.height / 2);
    same(lens.rows.map(row => row.label), ['High', 'Mid', 'Low']);
});

test('a received beat lights on the nearest draw without moving its timestamp or exceeding its strength', async () => {
    const { plugin, clock } = await loadPlugin();
    const beat = { shown: true, band: 0, x: 1, frame: 54, strength: .75 };
    plugin.handleTelemetry(buildFrame({ frameCount: 50, events: [beat] }));
    clock.now += 16;
    drawOnce(plugin, 900, 600);
    assert.equal(plugin.ledBeat, null, 'the beat is still more than one draw away');
    clock.now += 16;
    drawOnce(plugin, 900, 600);
    assert.equal(plugin.ledBeat, .54);
    assert.equal(plugin.ledLevel, .75, 'the early frame starts at full event strength');
    assert.equal(plugin.pendingBeats.length, 0);
    clock.now += 16;
    drawOnce(plugin, 900, 600);
    assert.ok(Math.abs(plugin.ledLevel - .75 * (1 - 8 / 90)) < 1e-6, 'fade uses elapsed audio time');
});

test('shown beats flash once at their time, retain pending events when the gate closes, and shade by confidence', async () => {
    const { plugin, clock } = await loadPlugin();
    const event = { shown: true, band: 0, x: 7, frame: 60, strength: 0.8, epoch: 3 };
    const at = (frameCount, events = [], options = {}) => plugin.handleTelemetry(buildFrame({ frameCount, events, ...options }));
    at(55, [event]);
    assert.equal(plugin.eventSerial, 0, 'beat slots never enter the onset lanes');
    assert.equal(plugin.ledLevel, 0, 'a future beat is queued without flashing');
    at(57, [event], { gateOpen: false, analysisEpoch: 2 });
    assert.equal(plugin.pendingBeats.length, 1, 'event identity survives gate closure and analysis epochs');
    clock.now += 30;
    drawOnce(plugin, 900, 600);
    assert.ok(Math.abs(plugin.ledLevel - 0.8) < 1e-6, 'a queued event flashes between telemetry frames');
    clock.now += 45;
    drawOnce(plugin, 900, 600);
    assert.ok(Math.abs(plugin.ledLevel - 0.4) < 1e-6);
    at(70, [event], { gateOpen: false });
    assert.equal(plugin.ledLevel, 0, 'the same shown identity cannot flash again');
    const palette = { label: '#000', strongGrid: '#111' };
    assert.equal(plugin._headerItems(null, palette, () => '#333')[0][0].level, null);
});

test('late and zero-confidence shown beats preserve event identity and never arm predicted flashes', async () => {
    const { plugin } = await loadPlugin();
    const shown = { shown: true, band: 0, x: 2, frame: 10, strength: 0.6, epoch: 4 };
    plugin.handleTelemetry(buildFrame({ frameCount: 80, events: [shown] }));
    assert.equal(plugin.ledBeat, 0.8, 'a past beat starts its pulse when received');
    assert.ok(Math.abs(plugin.ledLevel - 0.6) < 1e-6);
    plugin.handleTelemetry(buildFrame({ frameCount: 81, events: [shown] }));
    assert.equal(plugin.ledBeat, 0.8);
    assert.ok(plugin.ledLevel < 0.6);
    plugin.handleTelemetry(buildFrame({ frameCount: 100, anchorIndex: 20 }));
    assert.equal(plugin.ledLevel, 0, 'analysis anchors never arm a lamp beat');
    const zero = { ...shown, x: 3, frame: 100, strength: 0 };
    assert.equal(plugin.parseTelemetryFrame(buildFrame({ frameCount: 100, events: [zero] })).shownBeats.length, 1);
    plugin.handleTelemetry(buildFrame({ frameCount: 100, events: [zero] }));
    assert.equal(plugin.ledLevel, 0);
    assert.equal(plugin.shownBeatIndices.get(4), 3);
    plugin.handleTelemetry(buildFrame({ frameCount: 100, anchorFrame: 100, anchorIndex: 20,
        events: [{ ...shown, x: 4, frame: 150 }] }));
    assert.equal(plugin.pendingBeats.length, 1);
    const historySize = plugin.clockCount;
    plugin.handleTelemetry(buildFrame({ frameCount: 101, anchorFrame: 100, anchorIndex: 20,
        confidence: 0, strongestBpm: 0, gateOpen: false }));
    assert.equal(plugin.pendingBeats.length, 0, 'digital silence clears queued shown beats');
    assert.equal(plugin.shownBeatIndices.size, 0, 'digital silence resets event identities');
    assert.equal(plugin.clockCount, historySize, 'lamp clearing leaves committed history intact');
});

test('the beat clock keeps committed anchors and advances its newest region at the current period', async () => {
    const { plugin } = await loadPlugin();
    plugin.handleTelemetry(buildFrame({ frameCount: 200, anchorFrame: 50, anchorIndex: 1 }));
    plugin.handleTelemetry(buildFrame({ frameCount: 250, anchorFrame: 100, anchorIndex: 2 }));
    assert.equal(plugin.clockAt(0), 0);
    assert.equal(plugin.clockAt(0.75), 0.5);
    assert.equal(plugin.clockAt(20), 39);
    plugin.handleTelemetry(buildFrame({ frameCount: 300, anchorFrame: 100, anchorIndex: 2 }));
    assert.equal(plugin.clockCount, 2, 'an unchanged committed anchor is stored once');
    assert.equal(plugin.beatClock, 1);
    assert.equal(plugin.tempogramAdopted[plugin.tempogramHead], 0, 'the adopted line is not extrapolated to the current audio');
    assert.ok(Array.from(plugin.tempogramAdopted).some(value => value === 120));
});

test('the v3 clock shares the producer boundary, tie, reset and duplicate-time cases', async () => {
    const { plugin } = await loadPlugin();
    const set = (anchor, forward, epoch = 1, forwardEpoch = 1) => {
        plugin.advanceClock({ analysisValid: false, analysisEpoch: epoch,
            analysisBeats: anchor ? [{ time: anchor[0], periodSeconds: anchor[1], index: anchor[2], epoch }] : [],
            forwardBeats: forward.map(([time, periodSeconds, index]) => ({ time, periodSeconds, index, epoch: forwardEpoch })) });
        for (const segment of plugin.segments.values()) segment.offset = 0;
    };
    const near = (time, position, period) => {
        const actual = plugin.clockPosition(time);
        assert.ok(Math.abs(actual.position - position) < 1e-12, `${time}: U ${actual.position} vs ${position}`);
        if (period !== undefined) assert.ok(Math.abs(actual.period - period) < 1e-12, `${time}: period ${actual.period} vs ${period}`);
    };
    assert.equal(plugin.clockPosition(0).period, 0);
    set(null, [[1, .5, 7], [1.6, .6, 8]]);
    near(.75, 6.5, .5); near(1.3, 7.5, .6); near(2.2, 9, .6);
    plugin.clearHistory();
    set([1.02, .5, 10], [[1, .5, 7], [1.6, .6, 8], [2.1, .5, 9]]);
    near(1.31, 10.5, .58); near(2.35, 12.5, .5);
    plugin.clearHistory();
    set([1, .5, 10], [[1.02, .5, 7], [1.5, .5, 8]]);
    near(1.25, 10.5, .5);
    set([1, .5, 0], [], 2);
    near(1.25, .5, .5);
    set(null, [[3, .5, 0]], 2, 2);
    near(3.25, .5, .5);
    plugin.clearHistory();
    set([1, 1, 10], [[.75, 1, 7], [1.25, 1, 8]]);
    near(1.25, 11, .25);
    plugin.clearHistory();
    set([1, .2, 10], [[1.15, .5, 7]]);
    near(1.15, 11, .15);
    plugin.clearHistory();
    set([1, 0, 0], [[1.02, .5, 7], [1.5, .5, 8]]);
    near(1.25, .5, .5);
    plugin.clearHistory();
    set(null, [[1, .5, 0], [1, .5, 1], [1.5, .5, 2]]);
    near(1.25, .5, .5);
    const history = plugin.forwardBeats.length;
    set(null, []);
    assert.equal(plugin.forwardBeats.length, history, 'a short-zero presentation change does not reset the target');
    plugin.clearHistory();
    assert.equal(plugin.clockPosition(2).period, 0);
});

test('hidden forward slots advance U and signed first committed beats accept zero period and confidence', async () => {
    const { plugin } = await loadPlugin();
    const packet = buildFrame({ frameCount: 100, period: 0, automaticAnchor: false, events: [
        { hidden: true, band: 0, frame: 100, x: 7, period: .5, strength: 0 },
        { committedBeat: true, band: 0, frame: -1, x: 0, period: 0, strength: 0 }
    ] });
    const snapshot = plugin.parseTelemetryFrame(packet);
    assert.equal(snapshot.forwardBeats.length, 1);
    assert.equal(snapshot.shownBeats.length, 0);
    assert.equal(snapshot.analysisBeats[0].time, -.01);
    plugin.handleTelemetry(packet);
    assert.equal(plugin.eventSerial, 0);
    assert.equal(plugin.ledLevel, 0);
    assert.ok(plugin.clockAt(1.25) > plugin.clockAt(1));
});

test('provisional onsets appear immediately and a committed resend corrects the same point smoothly', async () => {
    const { plugin, clock } = await loadPlugin();
    plugin.setParameters(ALL_PANELS);
    const onset = { band: 1, frame: 100, x: 1.02, provisional: true };
    plugin.handleTelemetry(buildFrame({ frameCount: 100, anchorFrame: 50, anchorIndex: 0, events: [onset] }));
    assert.equal(plugin.eventSerial, 1);
    assert.equal(plugin.eventTimed[0], 0);
    assert.equal(plugin.eventLocated[0], 1);
    assert.equal(plugin.lensSummary().rows.length, 0, 'provisional timing is excluded from the lens');
    clock.now += 1000;
    const before = drawOnce(plugin, 900, 600);
    const point = plugin.displayedEvent(0);
    plugin.handleTelemetry(buildFrame({ frameCount: 200, anchorFrame: 150, anchorIndex: 2,
        events: [{ ...onset, provisional: false, x: .98 }] }));
    const after = drawOnce(plugin, 900, 600);
    assert.equal(plugin.eventSerial, 1, 'the committed resend does not add a second onset');
    assert.equal(plugin.eventTime[0], 1, 'the audio timestamp stays unchanged');
    assert.equal(plugin.eventTimed[0], 1);
    assert.equal(after.displayU, before.displayU, 'the scroll origin is continuous at commit');
    assert.equal(plugin.displayedEvent(0).u, point.u);
    assert.equal(plugin.displayedEvent(0).deviation, point.deviation);
    const raw = plugin.eventU[0];
    const deviation = plugin.eventDeviation[0];
    clock.now += 100;
    const moving = drawOnce(plugin, 900, 600);
    assert.ok(moving.views.every((view, index) => Math.abs(view.uRight - (moving.displayU - index * plugin.sp)) < 1e-12));
    assert.ok(Math.abs(plugin.displayedEvent(0).u - raw) < Math.abs(point.u - raw));
    assert.ok(Math.abs(plugin.displayedEvent(0).deviation - deviation) < Math.abs(point.deviation - deviation));
    clock.now += 1000;
    drawOnce(plugin, 900, 600);
    assert.ok(Math.abs(plugin.displayedEvent(0).u - raw) < 1e-6);
    plugin.handleTelemetry(buildFrame({ frameCount: 200, anchorFrame: 150, anchorIndex: 2,
        events: [{ ...onset, provisional: false, x: .8 }] }));
    assert.equal(plugin.eventU[0], raw, 'a committed point is immutable');
    assert.equal(plugin.eventDeviation[0], deviation);
});

test('fresh best paths correct a pending onset before commit and preserve its identity and final history', async () => {
    const { plugin, clock } = await loadPlugin();
    const onset = { band: 1, frame: 100, x: 1, provisional: true };
    const frame = (middle, events = []) => buildFrame({ frameCount: 150, anchorFrame: 50, anchorIndex: 0,
        events, preview: [{ frame: 50, index: 0 }, { frame: middle, index: 1 }, { frame: middle + 50, index: 2 }] });
    plugin.handleTelemetry(frame(100, [onset]));
    const original = plugin.displayedEvent(0, clock.now);
    clock.now += 17;
    plugin.handleTelemetry(frame(120));
    const target = plugin.eventU[0];
    assert.ok(Math.abs(target - 5 / 7) < 1e-7, 'the path corrects a point without an onset resend or committed beat');
    assert.equal(plugin.displayedEvent(0, clock.now).u, original.u, 'the correction begins continuously');
    assert.equal(plugin.eventSerial, 1);
    assert.equal(plugin.eventTime[0], 1);
    assert.equal(plugin.eventTimed[0], 0);
    clock.now += 100;
    assert.ok(Math.abs(plugin.displayedEvent(0, clock.now).u - target) < Math.abs(original.u - target));
    plugin.handleTelemetry(frame(110));
    assert.ok(plugin.eventU[0] > target, 'the next path revises the same pending point');
    plugin.handleTelemetry(buildFrame({ frameCount: 200, anchorFrame: 150, anchorIndex: 2,
        events: [{ ...onset, provisional: false }], preview: [{ frame: 150, index: 2 }, { frame: 200, index: 3 }] }));
    assert.equal(plugin.eventTimed[0], 1);
    assert.equal(plugin.pendingOnsets.size, 0);
    const committed = plugin.eventU[0];
    plugin.handleTelemetry(buildFrame({ frameCount: 210, anchorFrame: 150, anchorIndex: 2,
        preview: [{ frame: 150, index: 2 }, { frame: 210, index: 3 }] }));
    assert.equal(plugin.eventU[0], committed);
    assert.equal(plugin.eventSerial, 1);
});

test('generation rebasing keeps initially unlocated onsets available for live path corrections', async () => {
    const { plugin, clock } = await loadPlugin();
    plugin.handleTelemetry(buildFrame({ frameCount: 100 }));
    const frame = (frameCount, right, events = []) => buildFrame({ generation: 2, frameCount, period: 0,
        previewPeriod: .5, automaticAnchor: false, events,
        preview: [{ frame: 0, index: 0 }, { frame: right, index: 1 }] });
    plugin.handleTelemetry(frame(40, 50, [{ band: 0, frame: 25, x: 0, epoch: 0, unlocked: true }]));
    assert.equal(plugin.pendingOnsets.size, 1);
    assert.equal(plugin.eventLocated[0], 1);
    assert.equal(plugin.eventEpoch[0], plugin.snapshot.analysisEpoch);
    const position = plugin.eventU[0];
    const time = plugin.eventTime[0];
    clock.now += 17;
    plugin.handleTelemetry(frame(50, 60));
    assert.ok(plugin.eventU[0] < position, 'the next path corrects the same initially unlocated point');
    assert.equal(plugin.eventTime[0], time);
    assert.equal(plugin.eventSerial, 1);
});

test('reference medians are reused for identical members and recalculated only when the window changes', async () => {
    const { plugin, context } = await loadPlugin();
    plugin.segments.set(1, { epoch: 1, offset: 0, startU: 0, straight: 0, triplet: 0 });
    for (let i = 1; i <= 5; i++) plugin.storeEvent({ identity: String(i), time: i / 2, position: i + i * .001,
        beatFraction: i * .001, periodSeconds: .5, epoch: 1, band: 0, strength: 1, annotated: true });
    let calculations = 0;
    const median = context.rhythmAnalyzerMedian;
    context.rhythmAnalyzerMedian = values => { calculations++; return median(values); };
    plugin.storeEvent({ identity: 'pending', time: 3.5, position: 7, beatFraction: 0,
        periodSeconds: .5, epoch: 1, band: 0, strength: 1, provisional: true });
    const reference = plugin.referenceDeviation(5, 7, 1);
    assert.equal(calculations, 1);
    assert.equal(plugin.referenceDeviation(5, 7.2, 1), reference);
    assert.equal(calculations, 1, 'moving inside the same membership interval reuses the median');
    plugin.storeEvent({ identity: 'later', time: 4, position: 8, beatFraction: 0,
        periodSeconds: .5, epoch: 1, band: 0, strength: 1, annotated: true });
    assert.equal(plugin.referenceDeviation(5, 7.2, 1), reference);
    assert.equal(calculations, 2, 'only the later point computed a new median; the pending point keeps its identical members');
    const changed = plugin.referenceDeviation(5, 17.002, 1);
    assert.ok(changed > reference);
    assert.equal(calculations, 3);
    assert.equal(plugin.referenceDeviation(5, 17.003, 1), changed);
    assert.equal(calculations, 3);
    plugin.beginTelemetryEpoch();
    assert.equal(plugin.pendingOnsets.size, 0);
    assert.ok(plugin.eventReference.every(value => value === null));
});

test('invalid preview counts and non-monotonic paths are rejected', async () => {
    const { plugin } = await loadPlugin();
    const valid = buildFrame({ frameCount: 100, preview: [{ frame: 50, index: 0 }, { frame: 100, index: 1 }] });
    assert.ok(plugin.parseTelemetryFrame(valid));
    valid.payload.setUint32(1344, 13, true);
    assert.equal(plugin.parseTelemetryFrame(valid), null);
    valid.payload.setUint32(1344, 2, true);
    valid.payload.setInt32(1364, 40, true);
    assert.equal(plugin.parseTelemetryFrame(valid), null);
});

test('delayed adopted history uses the original audio-time bucket and its right-edge extension never writes history', async () => {
    const { plugin } = await loadPlugin();
    plugin.setParameters({ vt: true });
    for (let frame = 10; frame <= 197; frame++) plugin.handleTelemetry(buildFrame({
        frameCount: frame, hop: 512, period: frame === 197 ? .5 : 0, anchorFrame: 90, automaticAnchor: false
    }));
    assert.equal(plugin.tempogramHead, 15);
    assert.equal(plugin.tempogramAdopted[6], 120, 'frame90 belongs to bucket6 relative to first frame10');
    assert.equal(plugin.tempogramAdopted[5], 0, 'the neighboring earlier bucket is untouched');
    assert.equal(plugin.tempogramAdopted[15], 0, 'the current uncommitted column is not filled');
    const stored = Array.from(plugin.tempogramAdopted);
    const context = fakeContext();
    const frame = drawOnce(plugin, 900, 600, context);
    const right = frame.strip.left + frame.strip.width;
    assert.equal(context.segments.filter(line => line.x1 === right && line.y0 === line.y1 && [2, .8].includes(line.lineWidth)).length, 3);
    assert.ok(context.texts.filter(text => ['adopted', '×2', '×½'].includes(text.value)).every(text => text.x === right - 6));
    same(Array.from(plugin.tempogramAdopted), stored);
});

test('the tempogram scrolls smoothly between frames, stops after two columns and reads out as drawn', async () => {
    // A canvas for the tempogram image, so its draw calls are made.
    const document = {
        addEventListener() {},
        removeEventListener() {},
        createElement: () => ({
            getContext: () => ({ createImageData: (width, height) => ({ data: new Uint8ClampedArray(width * height * 4) }), putImageData() {} })
        })
    };
    const { plugin, clock } = await loadPlugin({ document });
    plugin.setParameters(ALL_PANELS);
    // A frame every 30 ms carrying 3 hops (0.24 column), each with its own tempo.
    const send = index => {
        clock.now = 1000 + 30 * index;
        plugin.handleTelemetry(buildFrame({ frameCount: 1 + 3 * index, period: 0.5 + 0.01 * index }));
    };
    for (let index = 0; index < 5; index++) send(index);
    const width = 900;
    const read = frame => {
        const { strip } = frame;
        const x = strip.left + 158.3 / 160 * strip.width;
        const readout = plugin._readRhythm(x, strip.top + strip.height / 2);
        return { adopted: readout.rows[1].value, time: Number(readout.cursor.split(' · ')[1]) };
    };
    // Just before the next frame the newest column has aged 0.96 + 0.24 columns.
    clock.now = 1150;
    const before = drawOnce(plugin, width, 600);
    assert.ok(Math.abs(before.scroll - 1.2) < 1e-4, `scroll ${before.scroll}`);
    const early = read(before);
    // That frame advances the head one column; the same point shows the same column at the same time.
    send(5);
    const context = fakeContext();
    const images = [];
    const rects = [];
    context.drawImage = (...args) => images.push(args);
    context.rect = (...args) => rects.push(args);
    const after = drawOnce(plugin, width, 600, context);
    assert.ok(Math.abs(after.scroll - 0.2) < 1e-4, `scroll ${after.scroll}`);
    const late = read(after);
    assert.equal(late.adopted, early.adopted);
    assert.ok(Math.abs(late.time - early.time) < 1e-3 && Math.abs(early.time + 150) < 1e-3, `${early.time} -> ${late.time}`);
    const xOf = step => after.strip.left + (step + 0.5 - after.scroll) / 160 * after.strip.width;
    assert.ok(context.segments.some(({ x0, x1 }) => Math.abs(x0 - xOf(158)) < 1e-6 && Math.abs(x1 - xOf(159)) < 1e-6),
        'the adopted line is drawn with the same scroll');
    // The marginal image holds its latest column; committed analysis lines stop at their latest point.
    const right = after.strip.left + after.strip.width;
    const hold = images.find(args => args.length === 9);
    assert.ok(hold && hold[1] === 159 && hold[3] === 1, 'the newest image column is stretched');
    // The hold starts where the history is clipped, at the whole pixel under the newest column's right edge, so the
    // newest column is never drawn twice.
    const holdLeft = Math.floor(xOf(159) + after.strip.width / 320);
    assert.ok(hold[5] === holdLeft && Math.abs(hold[5] + hold[7] - right) < 1e-6, `held image ${hold[5]} + ${hold[7]}`);
    assert.ok(rects.some(([x, , w]) => x === after.strip.left && x + w === holdLeft), 'the history is clipped at the hold');
    assert.ok(context.segments.some(({ x0, y0, x1, y1, lineWidth }) =>
        lineWidth === 2 && Math.abs(x0 - xOf(159)) < 1e-6 && x1 === right && y0 === y1), 'the latest adopted line reaches the right edge at draw time');
    // Without telemetry the scroll stops two columns (0.25 s) after the last frame.
    clock.now = 5000;
    const stalled = drawOnce(plugin, width, 600);
    assert.ok(Math.abs(stalled.scroll - 2.2) < 1e-4, `scroll ${stalled.scroll}`);
    // The held area right of the newest column reads as that column.
    const { strip } = stalled;
    const edge = plugin._readRhythm(strip.left + strip.width, strip.top + strip.height / 2);
    assert.ok(Math.abs(Number(edge.cursor.split(' · ')[1]) + stalled.scroll * 125) < 1e-3, edge.cursor);
});

test('in a small portrait item the narrow panel minimums leave the timing lanes and echo rows a real share', async () => {
    const { plugin } = await loadPlugin();
    plugin.setParameters(ALL_PANELS);
    feed(plugin, pattern(8, BACKBEAT));
    const { main, echo, views } = drawOnce(plugin, 240, 320);
    const echoRows = views.filter(view => view.echo);
    assert.ok(main.height >= 20, `timing lanes ${main.height.toFixed(1)} px`);
    assert.ok(echoRows.length >= 4 && echo.height / echoRows.length >= 6, `echo rows ${(echo.height / echoRows.length).toFixed(1)} px`);
    // The tempogram's minimum is only for its labels, so without them it keeps just its share.
    const { strip } = drawOnce(plugin, 240, 320, fakeContext(), false);
    assert.ok(strip.height < 60, `unlabelled tempogram ${strip.height.toFixed(1)} px`);
});


function buildDrumFrame(events, options = {}) {
    const frame = buildFrame({ frameCount: 100, confidence: 0, period: 0,
        strongestBpm: 0, automaticAnchor: false, ...options });
    frame.payload.setUint32(1496, 1, true);
    frame.payload.setUint32(1500, events.length, true);
    frame.payload.setFloat32(1504, 0.07, true);
    events.forEach((event, i) => {
        const base = 1512 + i * 32;
        frame.payload.setUint32(base, event.frame ?? 90, true);
        frame.payload.setUint32(base + 8, 1, true);
        frame.payload.setInt32(base + 12, event.index ?? 0, true);
        frame.payload.setFloat32(base + 20, event.period ?? 0, true);
        frame.payload.setFloat32(base + 24, event.logit ?? 0, true);
        frame.payload.setUint8(base + 28, event.band);
        frame.payload.setUint8(base + 29, event.flags ?? 1);
    });
    return frame;
}

test('Drum telemetry retains five classes while Rhythm displays four without beat confidence', async () => {
    const { plugin } = await loadPlugin();
    plugin.setParameters({ dm: 'drums' });
    const frame = buildDrumFrame([0, 1, 2, 3, 4].map(band => ({ band, logit: band - 1 })));
    const snapshot = plugin.parseTelemetryFrame(frame);
    same(snapshot.events.map(event => event.band), [0, 1, 2, 3, 4]);
    assert.equal(snapshot.displayMode, 'drums');
    assert.equal(snapshot.events[1].strength, 0.5);
    assert.equal(snapshot.events[0].logit, -1);
    plugin.handleTelemetry(frame);
    assert.equal(plugin.eventSerial, 4);
    assert.equal(plugin.onsetOpacity, 1);
    same(Array.from(plugin.eventTime.slice(0, 4)), [0.96, 0.96, 0.96, 0.96]);
    same(plugin.lanes.names, ['Kick', 'Snare', 'Hi-hat', 'Cymbals']);
    const view = { left: 0, top: 0, width: 400, height: 400, uRight: 2, span: 4, dpr: 1 };
    const points = [0, 1, 2, 3].map(index => plugin._eventPoint(index, view));
    same(points.map(point => point.y), [350, 250, 150, 50]);
    const beat = plugin.beatClock;
    plugin.setParameters({ dm: 'band' });
    assert.equal(plugin.getParameters().dm, 'band');
    assert.equal(plugin.eventSerial, 0);
    assert.equal(plugin.beatClock, beat);
    assert.equal(plugin.activeGeneration, 1);
    plugin.handleTelemetry(frame);
    assert.equal(plugin.eventSerial, 0, 'A delayed drum frame cannot repopulate band lanes');
});

test('Drum telemetry rejects malformed modes, lanes, logits and annotations', async () => {
    const { plugin } = await loadPlugin();
    for (const [offset, type, value] of [[1496, 'Uint32', 2], [1500, 'Uint32', 17],
        [1504, 'Float32', -1], [1508, 'Uint32', 1], [1540, 'Uint8', 5],
        [1541, 'Uint8', 2], [1536, 'Float32', NaN]]) {
        const frame = buildDrumFrame([{ band: 0 }]);
        frame.payload[`set${type}`](offset, value, true);
        assert.equal(plugin.parseTelemetryFrame(frame), null, String(offset));
    }
});

test('Drum lane layouts use four rows across landscape and portrait panels', async () => {
    const { plugin } = await loadPlugin();
    plugin.setParameters({ ...ALL_PANELS, dm: 'drums' });
    plugin.handleTelemetry(buildDrumFrame([0, 1, 2, 3].map(band => ({ band }))));
    for (const [width, height] of [[900, 600], [375, 700]]) {
        const context = fakeContext();
        const frame = drawOnce(plugin, width, height, context);
        for (const panel of frame.panels) {
            assert.ok(panel.left >= 0 && panel.top >= 0 && panel.left + panel.width <= width &&
                panel.top + panel.height <= height);
        }
        const topToBottom = ['Cymbals', 'Hi-hat', 'Snare', 'Kick'];
        const labels = context.texts.filter(text => topToBottom.includes(text.value) &&
            text.x <= frame.main.left + frame.main.width && text.y >= frame.main.top && text.y <= frame.main.top + frame.main.height);
        same(topToBottom.map(name => labels.find(text => text.value === name)).sort((a, b) => a.y - b.y).map(text => text.value), topToBottom);
        for (const view of frame.views) {
            const points = [3, 2, 1, 0].map(index => plugin._eventPoint(index, view));
            assert.ok(points.every((point, i) => i === 0 || points[i - 1].y < point.y),
                view.echo ? 'echo class order' : 'timing class order');
        }
        plugin.setParameters({ vt: false, vm: false, ve: false });
        const lensContext = fakeContext();
        const lensFrame = drawOnce(plugin, width, height, lensContext);
        const lensLabels = lensContext.texts.filter(text => topToBottom.includes(text.value) &&
            text.y >= lensFrame.lens.top && text.y <= lensFrame.lens.top + lensFrame.lens.height);
        same(topToBottom.map(name => lensLabels.find(text => text.value === name)).sort((a, b) => a.y - b.y).map(text => text.value), topToBottom);
        plugin.setParameters(ALL_PANELS);
        assert.ok(!context.texts.some(text => /^(TT|Toms|High|Mid|Low)$/.test(text.value)));
    }
});


test('Drum wire time uses the fixed tick across unsupported band rates and annotation replacements', async () => {
    const { plugin } = await loadPlugin();
    const first = buildDrumFrame([{ band: 3, frame: 90, logit: -0.2 }], { sampleRate: 44100, hop: 470 });
    const original = plugin.parseTelemetryFrame(first).events[0];
    const replacement = buildDrumFrame([{ band: 3, frame: 90, logit: -0.2, flags: 0, period: 0.5, index: 2 }],
        { sampleRate: 44100, hop: 470, period: 0.5 });
    const annotated = plugin.parseTelemetryFrame(replacement).events[0];
    assert.equal(original.time, 0.96);
    assert.equal(annotated.time, original.time);
    assert.equal(annotated.band, original.band);
    assert.equal(annotated.identity, original.identity);
    assert.equal(annotated.logit, original.logit);
    assert.equal(annotated.annotated, true);
});
