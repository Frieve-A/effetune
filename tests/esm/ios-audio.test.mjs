import assert from 'node:assert/strict';
import test from 'node:test';
import { getEventListeners } from 'node:events';
import { startMicrophoneInput, stopMicrophoneInput } from '../../features/measurement/audio-utils/devices.js';
import { listenForIOSAudioInterruptions } from '../../js/ios/audio-session.js';
import { IOSMeasurement } from '../../js/ios/measurement.js';

test('the level meter opens, replaces and releases its native microphone without AbortSignal.any', async t => {
    const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { ...original, value: undefined });
    t.after(() => Object.defineProperty(AbortSignal, 'any', original));
    const bridge = {
        async request(command, payload) {
            if (command === 'measurement.openMeasurement') {
                assert.equal(payload.inputDeviceId, 'microphone');
                return { state: 'open', sampleRate: 48000 };
            }
            assert.equal(command, 'measurement.closeMeasurement');
            return { state: 'closed' };
        }
    };
    const mic = { nativeMeasurement: new IOSMeasurement(bridge), audioContext: { sampleRate: 48000 },
        devices: { inputs: [{ id: 'microphone', channels: 1 }], outputs: [{ id: 'default', channels: 2 }] },
        startMicrophoneInput, stopMicrophoneInput };
    const first = new AbortController(), next = new AbortController();
    const level = (signal, channel = 'left') => mic.startMicrophoneInput('microphone', channel, { signal, outputDeviceId: 'default' });
    await level(first.signal);
    assert.equal(mic.microphone.native, true);
    assert.equal(getEventListeners(first.signal, 'abort').length, 1);
    await level(next.signal);
    assert.equal(getEventListeners(first.signal, 'abort').length, 0);
    const selection = mic.nativeMeasurement.selection.signal;
    next.abort(new Error('Level screen closed'));
    assert.equal(selection.reason, next.signal.reason);
    await mic.stopMicrophoneInput();
    assert.equal(mic.microphone, null);
    assert.equal(getEventListeners(next.signal, 'abort').length, 0);
    const failed = new AbortController();
    await assert.rejects(level(failed.signal, 'right'));
    assert.equal(getEventListeners(failed.signal, 'abort').length, 0);
    assert.equal(mic.microphoneRequest, null);
});

test('only the interrupted playing track may resume behind the lock screen', async () => {
    const track = {};
    let state = { currentTrack: track, isPlaying: true };
    let handle, release;
    const resumes = [];
    const requests = [];
    const bridge = {
        on(event, handler) { assert.equal(event, 'audio.interruption'); handle = handler; },
        async request(command, { id }) {
            assert.equal(command, 'audio.resumeAfterInterruption');
            requests.push(id);
            if (id === 4) await new Promise(resolve => { release = resolve; });
            return true;
        }
    };
    listenForIOSAudioInterruptions(bridge, () => state, () => true, background => resumes.push(background));
    const begin = id => handle({ id, began: true });
    const end = (id, shouldResume = true) => handle({ id, began: false, shouldResume });
    await begin(1); await end(1); await end(1);
    await begin(2); state.isPlaying = false; await end(2);
    state.isPlaying = true;
    await begin(3); await end(3, false);
    await begin(4);
    const pending = end(4);
    await begin(5); release(); await pending;
    state = { currentTrack: {}, isPlaying: true };
    await end(5);
    assert.deepEqual(requests, [1, 4]);
    assert.deepEqual(resumes, [true]);
});

test('iOS measurement carries channel-selected float PCM, timing, overload and device close over the host bridge', async () => {
    const calls = [];
    const bridge = {
        async request(command, payload = {}) {
            const type = command.split('.')[1];
            calls.push(type);
            switch (type) {
                case 'devices': return { inputs: [{ channels: 6 }], outputs: [{ channels: 4 }] };
                case 'openMeasurement':
                    assert.deepEqual(payload.inputChannelIndices, [5]);
                    return { state: 'open', outputChannels: 4, sampleRate: 8000 };
                case 'measurementChunk': {
                    const samples = Buffer.from(payload.pcm, 'base64');
                    assert.equal(samples.length, 4 * 2 * 4);
                    assert.deepEqual([...Array(8)].map((_, i) => samples.readFloatLE(i * 4)), [0, 0, 0, 0.5, 0, 0, 0, -0.5]);
                    return {};
                }
                case 'measurementStatus': return { status: 'complete', inputPeak: 0.5, overloadStopped: true };
                case 'measurementRead': {
                    const data = Buffer.alloc(payload.frames * 4);
                    data.writeFloatLE(0.25, 4);
                    return { offset: payload.offset, frames: payload.frames, pcm: data.toString('base64'),
                        playbackStartFrame: 4000, captureStartFrame: 0 };
                }
                default: return {};
            }
        }
    };
    const measurement = new IOSMeasurement(bridge);
    const signal = new AbortController().signal;
    assert.equal((await measurement.listDevices()).inputs[0].channels, 6);
    await measurement.open({ outputChannels: 4, inputChannelIndices: [5] }, signal);
    const buffer = { length: 2, numberOfChannels: 4, sampleRate: 8000,
        getChannelData: channel => new Float32Array(channel === 3 ? [1, -1] : 2) };
    const result = await measurement.record(buffer, 0.5, null, signal);
    assert.equal(result.recording[1], 0.25);
    assert.equal(result.recording.length, 8002);
    assert.equal(result.playbackStartFrame, 4000);
    assert.equal(result.overloadStopped, true);
    await measurement.close();
    assert.deepEqual(calls, ['devices', 'openMeasurement', 'measurementBegin', 'measurementChunk', 'measurementStart',
        'measurementStatus', 'measurementRead', 'measurementCancel', 'closeMeasurement']);
});

for (const action of ['abort', 'close']) {
    test(`iOS setup ${action} sends its own request ID before the queued close and next measurement`, async () => {
        const started = Promise.withResolvers();
        const oldRoute = Promise.withResolvers();
        const calls = [];
        const bridge = {
            async request(command, payload) {
                calls.push([command, payload?.requestId]);
                if (command === 'measurement.openMeasurement' && calls.length === 1) {
                    started.resolve();
                    return oldRoute.promise;
                }
                return { state: command === 'measurement.openMeasurement' ? 'open' : 'closed' };
            }
        };
        const measurement = new IOSMeasurement(bridge);
        const first = new AbortController();
        const result = measurement.open({}, first.signal);
        await started.promise;
        if (action === 'abort') {
            first.abort();
            assert.equal(calls[1]?.[0], 'measurement.abortOpen');
        }
        const closed = measurement.close();
        assert.equal(calls[1]?.[0], 'measurement.abortOpen');
        first.abort();
        const next = measurement.open({}, new AbortController().signal);
        assert.deepEqual(calls.map(([command]) => command), ['measurement.openMeasurement', 'measurement.abortOpen']);
        assert.ok(calls[0][1]);
        assert.equal(calls[1][1], calls[0][1]);
        oldRoute.reject(new Error('cancelled'));
        await assert.rejects(result, { name: 'AbortError' });
        await closed;
        assert.equal((await next).state, 'open');
        assert.notEqual(calls[2][1], calls[0][1]);
        await measurement.close();
        assert.equal(calls.at(-1)[0], 'measurement.closeMeasurement');
    });
}
