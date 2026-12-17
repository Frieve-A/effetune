import { getAndroidBridge, isAndroidHost } from '../../../js/android/bridge.js';
import { holdMobileScreenOn } from '../../../js/mobile/host.js';
import { createVibrationPCM, recordingTime, VIBRATION_CYCLE_SECONDS, VIBRATION_SCHEDULE } from '../vibration-schedule.js';
import { prepareMeasurementOutputRoute, releaseMeasurementOutputRoute } from './output-routing.js';

// Start at the top of the descending run so the first tones are easier to hear
// on small speakers. Both players keep the same cycle used by the recorder.
const { pairs, step, fade } = VIBRATION_SCHEDULE;
const startOffset = pairs.at(-1)[2];
let active;
let recording = false;

// Query the selected Web Audio device, independently of the native audio engine.
export async function maxChannels(deviceId) {
    // The media element fallback in output-routing only supports stereo.
    if (deviceId && !AudioContext.prototype.setSinkId) return 2;
    const context = new AudioContext();
    let route;
    try {
        route = await prepareMeasurementOutputRoute(context, deviceId, 'both');
        return context.destination.maxChannelCount || 2;
    } finally {
        releaseMeasurementOutputRoute(route);
        await context.close();
    }
}

export function setLevel(db) {
    const session = active;
    if (!session) return;
    session.levelDb = db;
    if (session.gain) session.gain.gain.value = 10 ** (db / 20);
    if (session.bridge) {
        void session.bridge.request('vibration.level', { levelDb: db }).catch(error => {
            if (active !== session) return;
            console.error('Could not adjust vibration playback', error);
            stopPlayback('interrupted');
        });
    }
}

export function setRecording(value) {
    recording = value;
    if (!recording && active?.expired) stopPlayback();
}

export function stopPlayback(reason) {
    if (!active) return;
    const { context, source, route, bridge, detach, releaseScreen, timer, onStop } = active;
    active = null;
    clearTimeout(timer);
    detach?.();
    try {
        source?.stop();
        if (bridge) {
            void bridge.request('vibration.stop').catch(error => console.warn('Could not stop vibration playback', error));
        }
    } finally {
        releaseMeasurementOutputRoute(route);
        void context?.close().catch(error => console.warn('Could not close vibration playback', error));
        releaseScreen();
        onStop?.(reason);
    }
}

function playAndroid(session, deviceId, channel, channelCount) {
    const bridge = session.bridge = getAndroidBridge();
    session.detach = bridge.on('vibration-interrupted', () => stopPlayback('interrupted'));
    const frequencies = Array(VIBRATION_CYCLE_SECONDS / step).fill(0);
    for (const [frequency, a, b] of pairs) {
        frequencies[recordingTime(a, -startOffset) / step] = frequency;
        frequencies[recordingTime(b, -startOffset) / step] = frequency;
    }
    return bridge.request('vibration.play', {
        outputDeviceId: Number(deviceId), channelCount, channel: channel === 'both' ? -1 : Number(channel),
        levelDb: session.levelDb, step, fade, frequencies
    });
}

async function playWeb(session, deviceId, channel, channelCount) {
    const context = session.context = new AudioContext();
    await context.resume();
    if (active !== session) return;
    // Ch 4 in a 5.1 layout must stay on that layout, even when only one channel plays.
    const route = await prepareMeasurementOutputRoute(context, deviceId, channel, {}, channelCount);
    if (active !== session) {
        releaseMeasurementOutputRoute(route);
        return;
    }
    session.route = route;
    // A device can change after the picker was populated. Never send a bass
    // signal to every output on a multichannel device.
    if (channel === 'both' && route.mode === 'direct' && context.destination.maxChannelCount > 2) {
        throw new Error('Select a single output for vibration playback');
    }
    const pcm = createVibrationPCM(context.sampleRate);
    const source = context.createBufferSource();
    source.buffer = context.createBuffer(1, pcm.length, context.sampleRate);
    source.buffer.getChannelData(0).set(pcm);
    source.loop = true;
    const gain = session.gain = context.createGain();
    setLevel(session.levelDb);
    source.connect(gain);
    const merger = context.createChannelMerger(route.outputChannels);
    if (channel === 'both') {
        gain.connect(merger, 0, 0);
        gain.connect(merger, 0, 1);
    } else {
        gain.connect(merger, 0, Number(channel));
    }
    merger.connect(route.destination);
    source.start(0, startOffset);
    session.source = source;
}

export async function play({ deviceId, channel, channelCount, levelDb, onStop }) {
    stopPlayback();
    const session = { levelDb, onStop, releaseScreen: holdMobileScreenOn() };
    active = session;
    try {
        if (isAndroidHost()) await playAndroid(session, deviceId, channel, channelCount);
        else await playWeb(session, deviceId, channel, channelCount);
        if (active !== session) return;
        session.timer = setTimeout(() => {
            session.expired = true;
            if (!recording && active === session) stopPlayback('timeout');
        }, 3 * VIBRATION_CYCLE_SECONDS * 1000);
    } catch (error) {
        // A stopped request no longer owns the controls, even if sink selection fails later.
        if (active !== session) return;
        stopPlayback();
        throw error;
    }
}
