import { analyzeVibration } from '../vibration-analysis.js';
import { VIBRATION_RECORD_SECONDS } from '../vibration-schedule.js';
import { createVibrationSensor } from '../vibration-sensor.js';
import * as vibrationPlayback from '../audio-utils/vibration-playback.js';

function waitForStillness(seconds, signal, onCountdown) {
    return new Promise((resolve, reject) => {
        onCountdown(seconds);
        const timer = setInterval(() => {
            if (--seconds > 0) return onCountdown(seconds);
            clearInterval(timer);
            signal.removeEventListener('abort', cancel);
            resolve();
        }, 1000);
        function cancel() {
            clearInterval(timer);
            reject(signal.reason);
        }
        signal.addEventListener('abort', cancel, { once: true });
    });
}

export async function runVibrationMeasurement({
    signal, onCountdown, onProgress, sensor = createVibrationSensor(), playback = vibrationPlayback, countdown = 3
}) {
    let samples, timer;
    try {
        // Safari requires permission to be requested directly from the start button.
        if (!await sensor.requestPermission(signal)) throw new Error('Motion permission unavailable');
        signal.throwIfAborted();
        playback.setRecording(true);
        if (countdown) await waitForStillness(countdown, signal, onCountdown);
        const start = performance.now();
        // Read the growing recording on the progress timer, outside the sensor callbacks.
        const rows = [];
        const report = () => onProgress((performance.now() - start) / 1000, VIBRATION_RECORD_SECONDS, rows);
        report();
        timer = setInterval(report, 250);
        samples = await sensor.record(VIBRATION_RECORD_SECONDS, signal, rows);
    } finally {
        clearInterval(timer);
        playback.stopPlayback();
        playback.setRecording(false);
    }
    signal.throwIfAborted();
    const vibration = analyzeVibration(samples, sensor.source);
    if (!vibration) throw Object.assign(new Error('Ambiguous vibration timing'), { code: 'timing' });
    return { name: '', timestamp: new Date().toISOString(), points: [], vibration };
}

export function saveVibrationRecord(record, { name, untitled, store }) {
    return store.addMeasurement({ ...record, name: name.trim() || untitled, savedAt: Date.now() });
}
