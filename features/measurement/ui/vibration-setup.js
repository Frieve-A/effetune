import { getAndroidBridge, isAndroidHost } from '../../../js/android/bridge.js';
import { getIOSBridge, isIOSHost } from '../../../js/ios/bridge.js';
import { updateRangeFill } from '../../../js/ui/range-fill.js';
import { channelDisplayLabel } from '../audio-utils/channel-selection.js';
import { getMeasurementOutputChannelCount, SUPPORTED_OUTPUT_CHANNEL_COUNTS } from '../audio-utils/output-routing.js';
import * as playback from '../audio-utils/vibration-playback.js';
import { runVibrationMeasurement } from '../measurement-controller/vibration-measurement.js';
import { createVibrationMonitor } from './vibration-live.js';
import { uiText } from './speaker-distortion-panel.js';

const byId = id => document.getElementById(id);
let manager;
let run = null;
let playing = false;
let deviceRequest = 0;
let refreshAfterStop = false;
let androidChannelCounts;
let iosOutputIds;
let outputWidth;

export const getVibrationRun = () => run;

export function stopVibration() {
    deviceRequest++;
    refreshAfterStop = false;
    run?.controller.abort();
    playback.stopPlayback();
}

function showPlaybackError(error) {
    console.error('Vibration test tones unavailable:', error);
    manager.showNotification(uiText('error:vibrationPlayback'), 'error');
}

async function refreshChannels(previousChannel = '') {
    const request = ++deviceRequest;
    const select = byId('vibrationChannel');
    const button = byId('vibrationPlay');
    button.disabled = select.disabled = true;
    try {
        const id = byId('vibrationDevice').value;
        const counts = androidChannelCounts?.get(id);
        const max = counts ? Math.max(...counts) : await playback.maxChannels(id);
        if (request !== deviceRequest) return;
        outputWidth = counts ? SUPPORTED_OUTPUT_CHANNEL_COUNTS.findLast(n => counts.includes(n))
            : getMeasurementOutputChannelCount('both', max);
        if (!outputWidth) throw new Error('Unsupported vibration output channel count');
        const first = max > 2 ? new Option(uiText('option:vibrationChannel'), '')
            : new Option(uiText('option:bothSimple'), 'both');
        const options = [first, ...Array.from({ length: outputWidth }, (_, i) =>
            new Option(channelDisplayLabel(String(i)), String(i)))];
        select.replaceChildren(...options);
        // The system default can now be a different multichannel device with different speaker wiring.
        if ((id || max <= 2) && options.some(option => option.value === previousChannel)) select.value = previousChannel;
        select.disabled = false;
        button.disabled = !select.value;
    } catch (error) {
        if (request !== deviceRequest) return;
        select.replaceChildren();
        showPlaybackError(error);
    }
}

function updateIOSRoute({ outputs }) {
    iosOutputIds = JSON.stringify(outputs.map(output => output.id).sort());
    const name = outputs.map(output => output.label).join(', ') || uiText('label:systemDefaultAudioDevice');
    return new Option(name, '');
}

export async function openVibrationSetup() {
    manager.showScreen('vibrationSetupScreen');
    byId('vibrationRecorder').hidden = Boolean(window.electronAPI);
    byId('vibrationPhone').open = Boolean(window.electronAPI);
    byId('vibrationOutputRoute').hidden = !isIOSHost();
    await refreshDevices(false);
}

function devicesChanged() {
    if (manager.currentScreen !== 'vibrationSetupScreen') return;
    if (playing) refreshAfterStop = true;
    else void refreshDevices(true);
}

async function refreshDevices(preserve) {
    const request = ++deviceRequest;
    const device = byId('vibrationDevice');
    const previousId = preserve ? device.value : '';
    const previousChannel = preserve ? byId('vibrationChannel').value : '';
    const options = [new Option(uiText('label:systemDefaultAudioDevice'), '')];
    device.disabled = byId('vibrationPlay').disabled = byId('vibrationChannel').disabled = true;
    androidChannelCounts = null;
    try {
        if (isAndroidHost()) {
            const { outputs, defaultOutputChannelCounts = [2] } = await getAndroidBridge()
                .request('audio.devices', { includeAllChannelCounts: true });
            if (request !== deviceRequest) return;
            androidChannelCounts = new Map([['', defaultOutputChannelCounts]]);
            for (const output of outputs) {
                const id = String(output.id);
                androidChannelCounts.set(id, output.channelCounts ?? defaultOutputChannelCounts);
                options.push(new Option(output.label, id));
            }
        } else if (isIOSHost()) {
            iosOutputIds = undefined;
            const route = await getIOSBridge().request('audio.routes');
            if (request !== deviceRequest) return;
            options[0] = updateIOSRoute(route);
        } else if ((globalThis.AudioContext?.prototype.setSinkId || globalThis.HTMLMediaElement?.prototype.setSinkId)
            && navigator.mediaDevices?.enumerateDevices) {
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (request !== deviceRequest) return;
            const outputs = devices.filter(d => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.label);
            options.push(...outputs.map(d => new Option(d.label, d.deviceId)));
        }
    } catch (error) {
        if (request !== deviceRequest) return;
        if (isAndroidHost()) return showPlaybackError(error);
        console.warn('Using default vibration output:', error);
    }
    device.replaceChildren(...options);
    if (options.some(option => option.value === previousId)) device.value = previousId;
    device.disabled = isIOSHost();
    byId('vibrationDeviceRow').hidden = !isIOSHost() && !isAndroidHost() && options.length === 1;
    await refreshChannels(device.value === previousId ? previousChannel : '');
}

function setPlaying(active) {
    playing = active;
    byId('vibrationDevice').disabled = active || isIOSHost();
    byId('vibrationOutputRoute').disabled = byId('vibrationChannel').disabled = active;
    const button = byId('vibrationPlay');
    button.dataset.i18n = active ? 'button:stopTestSignal' : 'button:vibrationPlay';
    button.textContent = uiText(button.dataset.i18n);
    if (!active && refreshAfterStop) {
        refreshAfterStop = false;
        devicesChanged();
    }
}

async function togglePlayback() {
    if (playing) return playback.stopPlayback();
    const channel = byId('vibrationChannel').value;
    if (!channel) return;
    setPlaying(true);
    try {
        await playback.play({
            deviceId: byId('vibrationDevice').value, channel, channelCount: outputWidth,
            levelDb: Number(byId('vibrationVolume').value),
            onStop: reason => {
                setPlaying(false);
                // During a permission prompt the tones can expire before recording starts.
                if (reason === 'timeout' || reason === 'interrupted') run?.controller.abort();
                if (reason === 'interrupted') showPlaybackError(reason);
            }
        });
    } catch (error) {
        run?.controller.abort();
        if (playing) setPlaying(false);
        showPlaybackError(error);
    }
}

export function startVibrationRun(dependencies) {
    if (run || window.electronAPI) return;
    run = { controller: new AbortController() };
    run.completion = performRun(run.controller.signal, dependencies);
    return run.completion;
}

async function performRun(signal, dependencies) {
    const status = byId('vibrationStatus');
    const progress = byId('vibrationProgress');
    const live = byId('vibrationLive');
    const updateMonitor = createVibrationMonitor(live, byId('vibrationLiveGraph'), byId('vibrationLiveValue'));
    byId('vibrationSettings').hidden = true;
    byId('vibrationRunning').hidden = false;
    progress.value = 0;
    status.textContent = uiText('status:waiting');
    let result;
    try {
        result = await runVibrationMeasurement({
            ...dependencies, signal,
            onCountdown: seconds => { status.textContent = uiText('message:vibrationCountdown', { seconds }); },
            onProgress: (elapsed, total, rows) => {
                progress.max = total;
                progress.value = elapsed;
                const seconds = Math.max(0, Math.ceil(total - elapsed));
                status.textContent = uiText('message:vibrationProgress', { seconds });
                updateMonitor(rows, total);
            }
        });
    } catch (error) {
        if (!signal.aborted) {
            console.error('Vibration recording failed:', error);
            const key = error.code === 'hidden' ? 'error:vibrationHidden'
                : error.code === 'timing' ? 'error:vibrationTiming' : 'error:vibrationSensor';
            if (key === 'error:vibrationSensor') byId('vibrationPhone').open = true;
            manager.showNotification(uiText(key), 'error');
        }
    } finally {
        run = null;
        byId('vibrationSettings').hidden = false;
        byId('vibrationRunning').hidden = true;
        live.hidden = true;
    }
    if (result && !signal.aborted) manager.showSpeakerDistortionResult(result);
}

export function initializeVibrationSetup(uiManager, back) {
    manager = uiManager;
    byId('measureVibrationBtn').addEventListener('click', openVibrationSetup);
    byId('vibrationBack').addEventListener('click', back);
    byId('vibrationDevice').addEventListener('change', () => refreshChannels());
    if (isAndroidHost()) {
        // Android's audio device callbacks publish a fresh service snapshot.
        getAndroidBridge().on('snapshot', devicesChanged);
    } else if (isIOSHost()) {
        const bridge = getIOSBridge();
        byId('vibrationOutputRoute').addEventListener('click', () =>
            bridge.request('audio.showRoutes').catch(showPlaybackError));
        bridge.on('audio.routeChanged', route => {
            if (manager.currentScreen !== 'vibrationSetupScreen') return;
            const previous = iosOutputIds;
            byId('vibrationDevice').replaceChildren(updateIOSRoute(route));
            if (playing) {
                refreshAfterStop = true;
                if (previous !== undefined && previous !== iosOutputIds) playback.stopPlayback('interrupted');
            } else void refreshChannels(byId('vibrationChannel').value);
        });
        bridge.on('audio.interruption', state => {
            if (playing && state.began) playback.stopPlayback('interrupted');
        });
    } else navigator.mediaDevices?.addEventListener?.('devicechange', devicesChanged);
    byId('vibrationChannel').addEventListener('change', event => {
        byId('vibrationPlay').disabled = !event.target.value;
    });
    byId('vibrationVolume').addEventListener('input', event => {
        updateRangeFill(event.target);
        byId('vibrationVolumeValue').textContent = `${event.target.value} dB`;
        playback.setLevel(Number(event.target.value));
    });
    byId('vibrationPlay').addEventListener('click', togglePlayback);
    byId('vibrationStart').addEventListener('click', () => startVibrationRun());
    byId('vibrationCancel').addEventListener('click', () => run?.controller.abort());
}
