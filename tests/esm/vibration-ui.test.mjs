import assert from 'node:assert/strict';
import test from 'node:test';
import { replaceGlobal } from '../helpers/global-test-utils.mjs';
import { UIManager } from '../../features/measurement/ui/ui-manager.js';
import AnalysisController from '../../features/measurement/ui/analysis-controller.js';
import { initializeSpeakerDistortionScreens, confirmSpeakerDistortionLeave, saveUnsavedResult }
    from '../../features/measurement/ui/speaker-distortion-setup.js';
import { initializeVibrationSetup, openVibrationSetup, startVibrationRun, getVibrationRun, stopVibration }
    from '../../features/measurement/ui/vibration-setup.js';
import { compareVibration, comparisonChoices, drawVibrationChart, vibrationHints, VibrationPanel }
    from '../../features/measurement/vibration-chart.js';
import { VIBRATION_SCHEDULE, VIBRATION_CYCLE_SECONDS } from '../../features/measurement/vibration-schedule.js';
import i18n from '../../features/measurement/i18n.js';
import dataStorage from '../../features/measurement/dataStorage.js';

const sample = {
    source: 'browser', sampleRate: 60, aligned: true, repeatabilityDb: 0.5,
    frequencies: [20, 22, 27, 32, 36, 41, 46],
    states: ['measured', 'measured', 'below', 'unavailable', 'measured', 'measured', 'below'],
    amplitudes: [1, 0.5, 0, 0, 1, 0.11, 0], limits: [0.1, 0.1, 0.1, 0, 0.1, 0.1, 0.1]
};

test('vibration comparison defaults to the newest other measurement from the same source', () => {
    const record = (id, month, source = 'browser') => ({
        id, timestamp: `2026-${month}-01`, vibration: { ...sample, source }
    });
    const now = record('now', '05');
    const saved = [record('first', '01'), record('other', '04', 'android'), record('last', '02'), now, { id: 'acoustic' }];
    const { choices, initial } = comparisonChoices(now, saved);
    assert.deepEqual(choices.map(c => c.id), ['other', 'last', 'first']);
    assert.equal(initial, 'last');
    assert.equal(comparisonChoices({ vibration: sample }, saved).initial, 'now');
    assert.equal(comparisonChoices(record('ios', '05', 'ios'), saved).initial, '');
});

test('changes respect repeatability, uncertainty near the limit, one-sided bounds and unreliable points', () => {
    const other = {
        ...sample, states: ['measured', 'measured', 'measured', 'measured', 'below', 'below', 'below'],
        amplitudes: [1.04, 1, 1, 1, 0, 0, 0]
    };
    const { differences, lowerBands, counts, caution } = compareVibration(sample, other);
    assert.equal(caution, false);
    assert.equal(differences[0].marker, 'same');
    assert.equal(differences[1].y.toFixed(2), '-6.02');
    assert.deepEqual(differences[2], { x: 27, y: -20, marker: 'down' });
    assert.deepEqual(differences[4], { x: 36, y: 20, marker: 'up' });
    for (const index of [3, 5, 6]) assert.equal(differences[index], null);
    assert.deepEqual(lowerBands, ['22–27 Hz']);
    assert.deepEqual(counts, { lower: 2, higher: 1, same: 1 });
    for (const change of [{ source: 'android' }, { sampleRate: 100 }, { aligned: false }]) {
        assert.equal(compareVibration(sample, { ...other, ...change }).caution, true);
    }
    assert.deepEqual(vibrationHints(sample), []);
    assert.deepEqual(vibrationHints({ ...sample, states: ['measured', 'below', 'below', 'below'] }),
        ['vibrationWeak', 'vibrationAndroidTip']);
    assert.deepEqual(vibrationHints({ ...sample, aligned: false, states: ['below'] }),
        ['vibrationCheck', 'vibrationWeak', 'vibrationAndroidTip']);
});

test('one-sided changes require the measured level to exceed the other limit in either order', () => {
    const measured = {
        ...sample, frequencies: [20, 22, 27, 32], states: Array(4).fill('measured'),
        amplitudes: [1, 0.02, 0.1, 1], limits: Array(4).fill(0.01)
    };
    const below = {
        ...measured, aligned: false, states: Array(4).fill('below'),
        amplitudes: Array(4).fill(0), limits: [0.1, 0.2, 0.099, 0]
    };
    const down = compareVibration(below, measured);
    const up = compareVibration(measured, below);
    assert.deepEqual(down.differences, [{ x: 20, y: -20, marker: 'down' }, null, null, null]);
    assert.deepEqual(up.differences, [{ x: 20, y: 20, marker: 'up' }, null, null, null]);
    assert.deepEqual(down.counts, { lower: 1, higher: 0, same: 0 });
    assert.deepEqual(up.counts, { lower: 0, higher: 1, same: 0 });
    assert.deepEqual(down.lowerBands, ['20 Hz']);
    assert.deepEqual(up.lowerBands, []);
});

function setup(t, host = {}) {
    const nodes = new Map();
    class Node {
        constructor(tag) {
            this.tag = tag;
            this.children = [];
            this.dataset = {};
            this.style = {};
            this.classList = { toggle() {}, contains: () => false };
            this.ownerDocument = { createElementNS: (_, tag) => new Node(tag) };
            this.listeners = {};
        }
        addEventListener(event, fn) { this.listeners[event] = fn; }
        fire(event) { return this.listeners[event]({ target: this }); }
        append(...nodes) { this.children.push(...nodes); }
        appendChild(node) { this.append(node); }
        replaceChildren(...nodes) { this.children = nodes; this.value = nodes[0]?.value ?? ''; }
        setAttribute(key, value) { this[key] = value; }
        getBoundingClientRect() { return { width: 450, height: 320 }; }
        closest() { return this; }
        remove() {}
    }
    const el = id => {
        if (!nodes.has(id)) nodes.set(id, new Node(id));
        return nodes.get(id);
    };
    t.after(replaceGlobal('document', {
        documentElement: { lang: 'en' }, body: new Node('body'), getElementById: el,
        createElement: tag => new Node(tag), querySelectorAll: () => [], querySelector: el
    }));
    t.after(replaceGlobal('Option', class { constructor(text, value) { Object.assign(this, { text, value }); } }));
    t.after(replaceGlobal('getComputedStyle', () => ({ overflowY: 'auto' })));
    const noAudio = t.mock.fn();
    t.after(replaceGlobal('window', {
        addEventListener() {}, ...host, app: { initializeAudio: noAudio }, scrollTo() {}, GraphReadout: {
            attach() {},
            format: { frequency: String, db: String }
        }
    }));
    t.after(replaceGlobal('navigator', { mediaDevices: Object.assign(new EventTarget(), { getUserMedia: noAudio,
        enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: 'unlabeled', label: '' }] }) }));
    t.mock.method(i18n, 't', key => key);
    const ui = new UIManager();
    ui.analysisController = new AnalysisController(ui);
    ui.showNotification = t.mock.fn();
    initializeSpeakerDistortionScreens(ui);
    initializeVibrationSetup(ui, () => {});
    t.after(stopVibration);
    return { el, ui, noAudio };
}

test('the comparison survives saving and renaming the current result but resets for a different result', t => {
    const { el } = setup(t);
    const panel = new VibrationPanel();
    const select = el('vibrationCompare');
    const first = { id: 'a', timestamp: '2026-01-01', vibration: { ...sample } };
    const latest = { id: 'b', timestamp: '2026-02-01', vibration: { ...sample } };
    const pending = { timestamp: '2026-03-01', vibration: { ...sample } };
    const saved = { ...pending, id: 'c', name: 'Current' };
    panel.show(pending, [first, latest], 'Pending');
    assert.equal(select.value, 'b');
    select.value = 'a';
    select.fire('change');
    panel.show(saved, [first, latest, saved], saved.name);
    assert.equal(select.value, 'a');
    const renamed = { ...saved, name: 'Renamed' };
    panel.show(renamed, [first, latest, renamed], renamed.name);
    assert.equal(select.value, 'a');
    panel.show(first, [first, latest, renamed], 'First');
    assert.equal(select.value, 'c');
    panel.show(renamed, [first, latest, renamed], renamed.name);
    assert.equal(select.value, 'b');
});

test('level plot breaks curves at gaps, marks limits and reads actual steps without interpolation', t => {
    const { el } = setup(t);
    const svg = el('svg');
    const graph = drawVibrationChart(svg, 450, 320, sample);
    assert.equal(graph.elements.filter(e => e.role === 'curve').length, 4);
    assert.equal(svg.children.filter(e => e.tag === 'polygon').length, 2);
    const x = graph.plot.left + graph.plot.width * Math.log(20.9 / 18) / Math.log(450 / 18);
    const reading = graph.read(x, 90);
    assert.equal(reading.cursor, '20');
    assert.ok(Math.abs(graph.frequencyAt(reading.at.x) - 20) < 1e-9);
    assert.equal(reading.at.y, 90);
    assert.equal(reading.rows[0].y, graph.yPixel(0));
    assert.match(graph.read(graph.plot.left + graph.plot.width).rows[0].value, /^≤ /);
    const changes = compareVibration(sample, sample).differences;
    drawVibrationChart(svg, 450, 320, sample, sample, changes);
    assert.equal(svg.children.filter(e => e.tag === 'circle').length, 4);
});

test('multichannel playback requires a channel, unnamed devices stay hidden and desktop only plays', async t => {
    const { el, noAudio } = setup(t);
    let maxChannelCount = 3;
    t.after(replaceGlobal('AudioContext', class {
        destination = { maxChannelCount };
        setSinkId() { assert.fail('expected default output'); }
        close() {}
    }));
    window.electronAPI = {};
    await openVibrationSetup();
    assert.equal(el('vibrationRecorder').hidden, true);
    assert.equal(el('vibrationPhone').open, true);
    assert.equal(el('vibrationDeviceRow').hidden, true);
    assert.equal(el('vibrationPlay').disabled, true);
    assert.deepEqual(el('vibrationChannel').children.map(node => node.value), ['', '0', '1']);
    el('vibrationChannel').value = '0';
    el('vibrationChannel').fire('change');
    assert.equal(el('vibrationPlay').disabled, false);
    maxChannelCount = 2;
    navigator.mediaDevices.enumerateDevices = async () => [
        { kind: 'audiooutput', deviceId: 'unlabeled', label: '' },
        { kind: 'audiooutput', deviceId: 'usb', label: 'USB' }
    ];
    await openVibrationSetup();
    assert.equal(el('vibrationDeviceRow').hidden, false);
    assert.deepEqual(el('vibrationDevice').children.map(option => option.value), ['', 'usb']);
    assert.equal(el('vibrationChannel').value, 'both');
    assert.equal(el('vibrationPlay').disabled, false);
    assert.equal(noAudio.mock.callCount(), 0);
});

test('web device changes update the list, retain a valid choice and recheck its width', async t => {
    const { el, noAudio } = setup(t);
    let width = 6;
    let defaultWidth = 2;
    const outputs = [];
    navigator.mediaDevices.enumerateDevices = async () => outputs;
    t.after(replaceGlobal('AudioContext', class {
        destination = { maxChannelCount: defaultWidth };
        setSinkId(id) { assert.equal(id, 'usb'); this.destination.maxChannelCount = width; }
        close() {}
    }));
    const change = async () => {
        navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
        await new Promise(resolve => setImmediate(resolve));
    };
    await openVibrationSetup();
    const device = el('vibrationDevice');
    const channel = el('vibrationChannel');
    channel.value = '0';
    channel.fire('change');
    assert.equal(el('vibrationPlay').disabled, false);
    outputs.push({ kind: 'audiooutput', deviceId: 'usb', label: 'USB' });
    defaultWidth = 6;
    await change();
    assert.equal(device.value, '');
    assert.equal(channel.value, '');
    assert.equal(el('vibrationPlay').disabled, true);
    assert.equal(el('vibrationDeviceRow').hidden, false);
    device.value = 'usb';
    await device.fire('change');
    channel.value = '5';
    channel.fire('change');
    await change();
    assert.equal(device.value, 'usb');
    assert.equal(channel.value, '5');
    width = 4;
    await change();
    assert.equal(channel.value, '');
    assert.equal(el('vibrationPlay').disabled, true);
    outputs.pop();
    defaultWidth = 2;
    await change();
    assert.equal(device.value, '');
    assert.equal(channel.value, 'both');
    assert.equal(noAudio.mock.callCount(), 0);
});

test('Android sends the same cycle to the selected output without opening a microphone', async t => {
    const commands = [];
    let defaultOutputChannelCounts = [2, 18];
    const outputs = [
        { id: 3, label: 'Speaker', channelCounts: [2] },
        { id: 8, label: 'USB', channelCounts: [2, 6] }
    ];
    const effetuneAndroid = {
        postMessage(text) {
            const { id, command, payload } = JSON.parse(text);
            commands.push([command, payload]);
            const result = command === 'audio.devices' ? { outputs, defaultOutputChannelCounts } : {};
            this.onmessage({ data: JSON.stringify({ version: 1, id, ok: true, result }) });
        }
    };
    const { el, ui, noAudio } = setup(t, { location: { origin: 'https://appassets.androidplatform.net' }, effetuneAndroid });
    await openVibrationSetup();
    assert.deepEqual(commands[0], ['audio.devices', { includeAllChannelCounts: true }]);
    const device = el('vibrationDevice');
    const channel = el('vibrationChannel');
    const play = el('vibrationPlay');
    assert.equal(el('vibrationDeviceRow').hidden, false);
    assert.deepEqual(device.children.map(option => option.value), ['', '3', '8']);
    assert.deepEqual(channel.children.map(option => option.value), ['', '0', '1']);
    assert.equal(play.disabled, true);
    device.value = '3';
    await device.fire('change');
    el('vibrationVolume').value = '-30';
    await play.fire('click');
    assert.equal(device.disabled, true);
    assert.equal(channel.disabled, true);
    const ascending = VIBRATION_SCHEDULE.pairs.map(([hz]) => hz);
    const frequencies = [...ascending.toReversed(), ...ascending, 0, 0, 0, 0, 0];
    assert.equal(frequencies.length * VIBRATION_SCHEDULE.step, VIBRATION_CYCLE_SECONDS);
    assert.deepEqual(commands.at(-1), ['vibration.play', {
        outputDeviceId: 3, channelCount: 2, channel: -1, levelDb: -30, step: 1.5, fade: 0.05, frequencies
    }]);
    el('vibrationVolume').value = '-27';
    el('vibrationVolume').fire('input');
    assert.deepEqual(commands.at(-1), ['vibration.level', { levelDb: -27 }]);
    await play.fire('click');
    assert.equal(device.disabled, false);
    assert.deepEqual(commands.map(([name]) => name), ['audio.devices', 'window.keepScreenOn',
        'vibration.play', 'vibration.level', 'vibration.stop', 'window.keepScreenOn']);
    assert.equal(commands.at(-1)[1].enabled, false);
    device.value = '8';
    await device.fire('change');
    assert.equal(play.disabled, true);
    channel.value = '5';
    channel.fire('change');
    await play.fire('click');
    assert.deepEqual(commands.at(-1), ['vibration.play', {
        outputDeviceId: 8, channelCount: 6, channel: 5, levelDb: -27, step: 1.5, fade: 0.05, frequencies
    }]);
    t.mock.method(console, 'error', () => {});
    outputs[1] = { id: 10, label: 'USB 18', channelCounts: [18] };
    effetuneAndroid.onmessage({ data: JSON.stringify({ version: 1, event: 'snapshot', data: {} }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(device.value, '8');
    assert.equal(device.disabled, true);
    effetuneAndroid.onmessage({ data: JSON.stringify({ version: 1, event: 'vibration-interrupted', data: {} }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(device.disabled, false);
    assert.equal(play.dataset.i18n, 'button:vibrationPlay');
    assert.deepEqual(ui.showNotification.mock.calls[0].arguments, ['error:vibrationPlayback', 'error']);
    assert.deepEqual(device.children.map(option => option.value), ['', '3', '10']);
    assert.equal(device.value, '');
    channel.value = '1';
    channel.fire('change');
    assert.equal(play.disabled, false);
    defaultOutputChannelCounts = [2, 6];
    effetuneAndroid.onmessage({ data: JSON.stringify({ version: 1, event: 'snapshot', data: {} }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(channel.value, '');
    assert.equal(play.disabled, true);
    device.value = '10';
    await device.fire('change');
    assert.equal(channel.disabled, true);
    assert.equal(play.disabled, true);
    assert.equal(noAudio.mock.callCount(), 0);
});

test('iOS updates the route picker and interrupts local tones only on an output change or interruption start', async t => {
    const calls = [];
    const events = new EventTarget();
    const emit = (event, data) => events.dispatchEvent(new CustomEvent('effetune-ios', { detail: { event, data } }));
    let output = { id: 'speaker', label: 'Speaker' };
    const { el, ui, noAudio } = setup(t, {
        location: { origin: 'http://127.0.0.1:18765', pathname: '/features/measurement/measurement.html' },
        webkit: { messageHandlers: { effetuneIOS: { postMessage({ command }) {
            calls.push(command);
            return { outputs: [output] };
        } } } },
        addEventListener: events.addEventListener.bind(events)
    });
    const stop = t.mock.fn();
    t.mock.method(console, 'error', () => {});
    t.after(replaceGlobal('AudioContext', class {
        destination = { maxChannelCount: 2 };
        sampleRate = 8000;
        async close() {}
        async resume() {}
        createBufferSource() { return { connect() {}, start() {}, stop }; }
        createBuffer() { return { getChannelData: () => ({ set() {} }) }; }
        createGain() { return { gain: {}, connect() {} }; }
        createChannelMerger() { return { connect() {} }; }
    }));
    await openVibrationSetup();
    assert.equal(el('vibrationDeviceRow').hidden, false);
    assert.equal(el('vibrationOutputRoute').hidden, false);
    assert.equal(el('vibrationDevice').children[0].text, 'Speaker');
    await el('vibrationOutputRoute').fire('click');
    output = { id: 'receiver', label: 'AirPlay' };
    emit('audio.routeChanged', { outputs: [output] });
    assert.equal(el('vibrationDevice').children[0].text, 'AirPlay');
    assert.deepEqual(calls, ['audio.routes', 'audio.showRoutes']);
    await new Promise(resolve => setImmediate(resolve));
    for (const action of ['route', 'interruption', 'record-only']) {
        if (action !== 'record-only') await el('vibrationPlay').fire('click');
        const finished = startVibrationRun(capture(t, () => assert.fail('Recording should be cancelled before capture')));
        const { signal } = getVibrationRun().controller;
        emit('audio.routeChanged', { outputs: [{ ...output, label: 'Renamed' }] });
        emit('audio.interruption', { began: false });
        assert.equal(signal.aborted, false);
        if (action !== 'interruption') {
            output = { id: action, label: 'AirPlay' };
            emit('audio.routeChanged', { outputs: [output] });
        }
        if (action !== 'route') emit('audio.interruption', { began: true });
        assert.equal(signal.aborted, action !== 'record-only');
        if (action === 'record-only') el('vibrationCancel').fire('click');
        await finished;
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(stop.mock.callCount(), 2);
    assert.equal(ui.showNotification.mock.callCount(), 2);
    assert.equal(noAudio.mock.callCount(), 0);
});

function capture(t, record) {
    const playback = { setRecording: t.mock.fn(), stopPlayback: t.mock.fn() };
    const sensor = { source: 'browser', requestPermission: async () => true, record };
    return { playback, sensor, countdown: 0 };
}

test('live vibration follows combined sine amplitude without gravity, resets and stops on cancel', async t => {
    const { el } = setup(t);
    t.mock.timers.enable({ apis: ['setInterval'] });
    window.ThemePalette = { get: name => name };
    const panel = el('vibrationLive');
    panel.hidden = true;
    const ctx = {
        setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, fillText() {}, stroke: t.mock.fn()
    };
    const canvas = el('vibrationLiveGraph');
    canvas.getBoundingClientRect = () => ({ width: 280, height: 150 });
    canvas.getContext = () => ctx;
    for (const amplitude of [0.1, 0.01]) {
        let samples;
        const finished = startVibrationRun(capture(t, (_, signal, rows) => new Promise((resolve, reject) => {
            samples = rows;
            signal.addEventListener('abort', () => reject(signal.reason));
        })));
        await Promise.resolve();
        t.mock.timers.tick(250);
        assert.equal(panel.hidden, true);
        for (let i = 0; i <= 40; i++) {
            const wave = i < 20 ? 0 : amplitude * Math.sin(i * Math.PI / 2);
            samples.push(Object.freeze([i / 80, 3 + 0.6 * wave, 4, 8 + 0.8 * wave]));
            if (i === 20) {
                t.mock.timers.tick(250);
                assert.equal(panel.hidden, false);
                assert.equal(el('vibrationLiveValue').textContent, '—');
            }
        }
        t.mock.timers.tick(250);
        assert.equal(el('vibrationLiveValue').textContent, amplitude === 0.1 ? '-20.0 dB' : '-40.0 dB');
        assert.equal(samples.length, 41);
        const draws = ctx.stroke.mock.callCount();
        assert.ok(draws > 0);
        el('vibrationCancel').fire('click');
        await finished;
        t.mock.timers.tick(500);
        assert.equal(panel.hidden, true);
        assert.equal(ctx.stroke.mock.callCount(), draws);
    }
});

test('a silent measurement is shown before save and exports only once saved', async t => {
    const { ui, el, noAudio } = setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deps = capture(t, seconds => Array.from({ length: seconds * 60 + 1 }, (_, i) => [i / 60, 0, 0, 9.81]));
    ui.currentScreen = 'vibrationSetupScreen';
    await startVibrationRun(deps);
    assert.equal(deps.playback.stopPlayback.mock.callCount(), 1);
    assert.equal(ui.currentScreen, 'resultsDisplayScreen');
    assert.equal(ui.analysisController.activeTab, 'vibration');
    assert.ok(!el('vibrationLevel').children.some(node => node.tag === 'polygon'));
    const graph = drawVibrationChart(el('svg'), 450, 320, ui.unsavedSpeakerResult.vibration);
    assert.deepEqual(graph.readStep(0).rows.map(row => row.value), ['—', '—']);
    const last = graph.read(graph.plot.left + graph.plot.width);
    assert.equal(last.cursor, '395');
    assert.ok(last.at.x < graph.plot.left + graph.plot.width);
    assert.equal(el('exportAnalysisJson').hidden, true);
    assert.equal(el('speakerDistortionResultSave').hidden, false);
    assert.ok(ui.unsavedSpeakerResult.vibration.states.every(s => s === 'below'));
    let saved;
    t.mock.method(dataStorage, 'addMeasurement', async record => {
        saved = { ...record, id: 'saved' };
        return saved.id;
    });
    const id = await saveUnsavedResult(' Before ');
    assert.equal(id, 'saved');
    assert.equal(saved.name, 'Before');
    assert.equal(ui.unsavedSpeakerResult, null);
    t.mock.method(dataStorage, 'getMeasurementById', () => saved);
    ui.selectedMeasurementId = id;
    ui.analysisController.selectTab('details');
    assert.equal(el('exportAnalysisJson').hidden, false);
    assert.equal(el('speakerDistortionResultSave').hidden, true);
    assert.equal(noAudio.mock.callCount(), 0);
});

test('cancelling or confirming navigation aborts a capture and waits for cleanup', async t => {
    const { el, ui } = setup(t);
    for (const leave of [false, true]) {
        let stopped = false;
        const deps = capture(t, (_, signal) => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => { stopped = true; reject(signal.reason); });
        }));
        const finished = startVibrationRun(deps);
        await Promise.resolve();
        if (leave) {
            const decision = confirmSpeakerDistortionLeave();
            el('speakerDistortionDialogButtons').children[0].fire('click');
            assert.equal(await decision, true);
            assert.equal(getVibrationRun(), null);
        } else el('vibrationCancel').fire('click');
        await finished;
        assert.equal(stopped, true);
        assert.equal(deps.playback.stopPlayback.mock.callCount(), 1);
    }
    assert.equal(ui.unsavedSpeakerResult, null);
    assert.equal(ui.showNotification.mock.callCount(), 0);
});

test('a missing sensor stops playback and offers the phone instructions', async t => {
    const { el, ui } = setup(t);
    const deps = capture(t, () => { throw new Error('No sensor'); });
    t.mock.method(console, 'error', () => {});
    await startVibrationRun(deps);
    assert.equal(deps.playback.stopPlayback.mock.callCount(), 1);
    assert.equal(el('vibrationPhone').open, true);
    assert.deepEqual(ui.showNotification.mock.calls[0].arguments, ['error:vibrationSensor', 'error']);
});
