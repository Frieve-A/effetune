import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { createVibrationSensor } from '../../features/measurement/vibration-sensor.js';

function setup(t) {
    const originals = { window: globalThis.window, document: globalThis.document };
    globalThis.window = new EventTarget();
    globalThis.document = new EventTarget();
    t.after(() => Object.assign(globalThis, originals));
}

for (const source of ['android', 'ios']) {
    test(source + ' drains consecutive batches, stops on abort, and releases the screen in both cases', async t => {
        setup(t);
        const rows = [[0, 1, 2, 9], [0.01, 2, 3, 10], [0.02, 0, 1, 9]];
        const batches = [rows.slice(0, 2), rows.slice(2)];
        const live = [];
        const calls = [];
        function request({ command, payload }) {
            calls.push(command === 'window.keepScreenOn' ? payload.enabled : command);
            if (command === 'motion.read') {
                if (batches.length === 1) assert.deepEqual(live, rows.slice(0, 2));
                return { samples: batches.shift() };
            }
            return {};
        }
        if (source === 'android') {
            window.location = { origin: 'https://appassets.androidplatform.net' };
            window.effetuneAndroid = {
                postMessage(text) {
                    const message = JSON.parse(text);
                    const response = { version: 1, id: message.id, ok: true, result: request(message) };
                    this.onmessage({ data: JSON.stringify(response) });
                }
            };
        } else {
            window.location = { origin: 'http://127.0.0.1:18765', pathname: '/features/measurement/measurement.html' };
            window.webkit = { messageHandlers: { effetuneIOS: { postMessage: request } } };
        }
        const sensor = createVibrationSensor();
        assert.equal(sensor.source, source);
        assert.ok(sensor.acquisitionTime && await sensor.requestPermission());
        const controller = new AbortController();
        assert.equal(await sensor.record(0.02, controller.signal, live), live);
        assert.deepEqual(live, rows);
        assert.deepEqual(calls, [true, 'motion.start', 'motion.read', 'motion.read', 'motion.stop', false]);
        calls.length = 0;
        const pending = sensor.record(10, controller.signal);
        controller.abort();
        await assert.rejects(pending, { name: 'AbortError' });
        assert.deepEqual(calls, [true, 'motion.start', 'motion.stop', false]);
    });
}

test('secure browser capture requests permission, keeps gravity and releases listeners and wake lock', async t => {
    setup(t);
    const sensor = createVibrationSensor();
    assert.equal(sensor.source, 'browser');
    assert.equal(sensor.acquisitionTime, false);
    assert.equal(await sensor.requestPermission(), false);
    window.isSecureContext = true;
    window.DeviceMotionEvent = { requestPermission: async () => 'denied' };
    assert.equal(await sensor.requestPermission(), false);
    window.DeviceMotionEvent.requestPermission = async () => 'granted';
    assert.equal(await sensor.requestPermission(), true);
    let released = false;
    navigator.wakeLock = { request: async () => ({ release() { released = true; } }) };
    t.after(() => { delete navigator.wakeLock; });
    const live = [];
    const result = sensor.record(1, new AbortController().signal, live);
    for (const [timeStamp, x] of [[50, null], [100, 0], [1100, 1]]) {
        const event = new Event('devicemotion');
        Object.defineProperty(event, 'timeStamp', { value: timeStamp });
        event.accelerationIncludingGravity = { x, y: 0, z: 9.8 };
        window.dispatchEvent(event);
        if (timeStamp === 100) assert.deepEqual(live, [[0, 0, 0, 9.8]]);
    }
    assert.deepEqual(await result, [[0, 0, 0, 9.8], [1, 1, 0, 9.8]]);
    assert.ok(released);
    assert.equal(getEventListeners(window, 'devicemotion').length, 0);
    assert.equal(getEventListeners(document, 'visibilitychange').length, 0);
});

test('missing motion data times out and hidden pages interrupt recording with a distinct reason', async t => {
    setup(t);
    const sensor = createVibrationSensor();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = sensor.record(10);
    t.mock.timers.tick(3000);
    await assert.rejects(pending, /No motion events/);
    const hidden = sensor.record(10);
    document.hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await assert.rejects(hidden, { code: 'hidden' });
    assert.equal(getEventListeners(window, 'devicemotion').length, 0);
});
