import assert from 'node:assert/strict';
import test from 'node:test';
import { maxChannels, play, setLevel, setRecording, stopPlayback } from '../../features/measurement/audio-utils/vibration-playback.js';
import { createVibrationPCM, VIBRATION_CYCLE_SECONDS } from '../../features/measurement/vibration-schedule.js';
import { getVibrationRun, initializeVibrationSetup, startVibrationRun, stopVibration }
    from '../../features/measurement/ui/vibration-setup.js';
import { replaceGlobal } from '../helpers/global-test-utils.mjs';

function mockPlayback(t) {
    const original = globalThis.AudioContext;
    const contexts = [];
    globalThis.AudioContext = class {
        constructor() {
            contexts.push(this);
            this.destination = { maxChannelCount: 2 };
            this.sampleRate = 8000;
            this.connections = [];
        }
        async resume() {}
        async close() { this.closed = true; }
        async setSinkId(id) { this.destination.maxChannelCount = Number(id); }
        createBufferSource() {
            return this.source = { connect() {}, start(...args) { this.startArgs = args; }, stop() { this.stopped = true; } };
        }
        createBuffer(channels, frames, rate) {
            assert.equal(channels, 1);
            assert.equal(rate, this.sampleRate);
            assert.equal(frames, rate * VIBRATION_CYCLE_SECONDS);
            const data = new Float32Array(frames);
            return { getChannelData: () => data };
        }
        createGain() {
            this.gain = {};
            return { gain: this.gain, connect: (_, output, input) => this.connections.push(input) };
        }
        createChannelMerger(width) {
            assert.equal(width, this.destination.channelCount);
            return { connect: destination => assert.equal(destination, this.destination) };
        }
    };
    t.after(() => {
        stopPlayback();
        setRecording(false);
        globalThis.AudioContext = original;
    });
    return contexts;
}

test('the selected web device determines channel count and only the chosen channel receives the loop', async t => {
    const contexts = mockPlayback(t);
    assert.equal(await maxChannels('3'), 3);
    assert.ok(contexts[0].closed);
    await assert.rejects(play({ deviceId: '3', channel: 'both', levelDb: -24 }), /single output/);
    assert.ok(contexts[1].closed && !contexts[1].source);
    await play({ deviceId: '6', channel: '3', channelCount: 6, levelDb: -20 });
    const context = contexts.at(-1);
    assert.equal(context.source.loop, true);
    assert.deepEqual(context.source.startArgs, [0, 46.5]);
    assert.deepEqual(context.source.buffer.getChannelData(0), createVibrationPCM(context.sampleRate));
    assert.equal(context.gain.value, 0.1);
    setLevel(-40);
    assert.equal(context.gain.value, 0.01);
    assert.equal(context.destination.channelCount, 6);
    assert.deepEqual(context.connections, [3]);
    stopPlayback();
    assert.ok(context.closed && context.source.stopped);
});

test('playback stops automatically after three cycles except during a local recording', async t => {
    const contexts = mockPlayback(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const recording of [false, true]) {
        let stopped = false;
        await play({ channel: 'both', levelDb: -36, onStop: () => { stopped = true; } });
        assert.deepEqual(contexts.at(-1).connections, [0, 1]);
        setRecording(recording);
        t.mock.timers.tick(3000 * VIBRATION_CYCLE_SECONDS);
        assert.equal(stopped, !recording);
        setRecording(false);
        assert.ok(stopped && contexts.at(-1).closed);
    }
});

test('a stopped device request cannot report a late failure into a new playback', async t => {
    const contexts = mockPlayback(t);
    const request = Promise.withResolvers();
    const selecting = Promise.withResolvers();
    t.mock.method(AudioContext.prototype, 'setSinkId', () => {
        selecting.resolve();
        return request.promise;
    });
    t.mock.method(console, 'error', () => {});
    const stopped = t.mock.fn();
    const first = play({ deviceId: 'delayed', channel: 'both', levelDb: -24, onStop: stopped });
    await selecting.promise;
    stopPlayback();
    await play({ channel: 'both', levelDb: -24, onStop: stopped });
    request.reject(new Error('Device disconnected'));
    await first;
    assert.equal(stopped.mock.callCount(), 1);
    assert.ok(contexts[0].closed && !contexts[1].closed);
    stopPlayback();
    assert.ok(contexts[1].source.stopped);
    assert.equal(stopped.mock.callCount(), 2);
});

test('motion permission cannot hold playback open or resume a cancelled recording', { timeout: 2000 }, async t => {
    const contexts = mockPlayback(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const permission = Promise.withResolvers();
    const nodes = new Map();
    const el = id => {
        if (!nodes.has(id)) nodes.set(id, { dataset: {}, addEventListener(type, fn) { this[type] = fn; } });
        return nodes.get(id);
    };
    t.after(replaceGlobal('window', {
        isSecureContext: true, DeviceMotionEvent: { requestPermission: () => permission.promise }
    }));
    t.after(replaceGlobal('document', { getElementById: el }));
    const ui = { showNotification: t.mock.fn() };
    initializeVibrationSetup(ui, () => {});
    el('vibrationChannel').value = 'both';
    el('vibrationVolume').value = '-24';
    for (const action of ['timeout', 'cancel', 'leave']) {
        await el('vibrationPlay').click();
        const finished = startVibrationRun();
        if (action === 'timeout') {
            t.mock.timers.tick(3000 * VIBRATION_CYCLE_SECONDS);
            assert.ok(contexts.at(-1).source.stopped);
        } else if (action === 'cancel') el('vibrationCancel').click();
        else stopVibration();
        await finished;
        assert.equal(getVibrationRun(), null);
        assert.equal(el('vibrationSettings').hidden, false);
        assert.equal(el('vibrationPlay').dataset.i18n, 'button:vibrationPlay');
        assert.ok(contexts.at(-1).closed);
    }
    await el('vibrationPlay').click();
    permission.resolve('granted');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.showNotification.mock.callCount(), 0);
    assert.ok(!contexts.at(-1).closed);
    assert.equal(el('vibrationPlay').dataset.i18n, 'button:stopTestSignal');
});
