import { isAndroidHost } from '../../js/android/bridge.js';
import { isIOSHost } from '../../js/ios/bridge.js';
import { getMobileBridge, withMobileScreenOn } from '../../js/mobile/host.js';
import { forwardAbort } from '../../js/utils/forward-abort.js';

const SENSOR_TIMEOUT_MS = 2500;

async function recordNative(seconds, signal, rows) {
    const bridge = getMobileBridge();
    try {
        await bridge.request('motion.start');
        let lastReading = performance.now();
        while (true) {
            signal.throwIfAborted();
            await new Promise(resolve => setTimeout(resolve, 125));
            signal.throwIfAborted();
            const { samples } = await bridge.request('motion.read');
            signal.throwIfAborted();
            if (samples.length) {
                rows.push(...samples);
                if (rows.at(-1)[0] >= seconds) return rows;
                lastReading = performance.now();
            } else if (performance.now() - lastReading >= SENSOR_TIMEOUT_MS) {
                throw new Error('No accelerometer readings');
            }
        }
    } finally {
        await bridge.request('motion.stop');
    }
}

async function recordBrowser(seconds, signal, rows) {
    const lock = navigator.wakeLock?.request('screen').catch(error => {
        console.warn('Could not keep the screen on during vibration measurement', error);
    });
    let start, timer, onMotion, onAbort;
    try {
        return await new Promise((resolve, reject) => {
            const timeout = () => reject(new Error('No motion events with acceleration'));
            timer = setTimeout(timeout, SENSOR_TIMEOUT_MS);
            onMotion = event => {
                const acceleration = event.accelerationIncludingGravity;
                if (!acceleration) return;
                const { x, y, z } = acceleration;
                if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
                if (!rows.length) {
                    start = event.timeStamp;
                    clearTimeout(timer);
                    timer = setTimeout(timeout, seconds * 1000 + SENSOR_TIMEOUT_MS);
                }
                const time = (event.timeStamp - start) / 1000;
                rows.push([time, x, y, z]);
                if (time >= seconds) resolve(rows);
            };
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort);
            window.addEventListener('devicemotion', onMotion);
        });
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        window.removeEventListener('devicemotion', onMotion);
        void lock?.then(handle => handle?.release()).catch(error => console.warn('Could not release screen lock', error));
    }
}

export function createVibrationSensor() {
    const source = isAndroidHost() ? 'android' : isIOSHost() ? 'ios' : 'browser';
    const acquisitionTime = source !== 'browser';
    return {
        source,
        acquisitionTime,
        async requestPermission(signal) {
            signal?.throwIfAborted();
            if (acquisitionTime) return true;
            if (!window.isSecureContext || !window.DeviceMotionEvent) return false;
            if (!window.DeviceMotionEvent.requestPermission) return true;
            // Safari owns the prompt. Let the capture end without waiting for a late answer.
            let cancel;
            const aborted = new Promise((_, reject) => {
                cancel = () => reject(signal.reason);
                signal?.addEventListener('abort', cancel, { once: true });
            });
            try {
                return await Promise.race([window.DeviceMotionEvent.requestPermission(), aborted]) === 'granted';
            } finally {
                signal?.removeEventListener('abort', cancel);
            }
        },
        async record(seconds, signal, rows = []) {
            const controller = new AbortController();
            const detach = forwardAbort(signal, controller);
            const onVisibility = () => {
                if (document.hidden) controller.abort(Object.assign(new Error('Recording interrupted'), { code: 'hidden' }));
            };
            document.addEventListener('visibilitychange', onVisibility);
            try {
                onVisibility();
                controller.signal.throwIfAborted();
                if (acquisitionTime) return await withMobileScreenOn(() => recordNative(seconds, controller.signal, rows));
                return await recordBrowser(seconds, controller.signal, rows);
            } finally {
                document.removeEventListener('visibilitychange', onVisibility);
                detach();
            }
        }
    };
}
