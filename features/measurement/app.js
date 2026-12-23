/**
 * Main application entry point
 * Initializes and connects all components
 */

import audioUtils from './audio-utils/index.js';
import { getAndroidBridge, isAndroidHost } from '../../js/android/bridge.js';
import { getIOSBridge, isIOSHost } from '../../js/ios/bridge.js';
import { installAndroidFileDownloads } from '../../js/android/file-downloads.js';
import dataStorage from './dataStorage.js';
installAndroidFileDownloads(window, () =>
    uiManager.showNotification(i18n.t('error:measurementExportFailed'), 'error'),
    key => i18n.t(key) ?? undefined);
import uiManager from './ui/ui-manager.js';
import measurementController, {
    MeasurementSetupError
} from './measurement-controller/index.js';
import i18n from './i18n.js'; // Import the i18n module
import { startRendererWatchdogHeartbeat } from '../../js/electron-watchdog.js';
import { copyTextToClipboard } from '../../js/utils/clipboard-utils.js';
import { installRangePrecisionControl } from '../../js/ui/range-precision-controller.js';
import { updateRangeFill } from '../../js/ui/range-fill.js';
import { computeChannelAlignment } from './channel-alignment.js';
import {
    buildMultiChannelPanelClipboardPayload,
    buildRoomEqClipboardPayload,
    copyPEQClipboardPayload
} from './ui/peq-clipboard.js';
import {
    channelDisplayLabel,
    INDIVIDUAL_CHANNELS,
    normalizeOutputChannelSelection,
    resolveCheckboxToggle
} from './audio-utils/channel-selection.js';
import { SUPPORTED_OUTPUT_CHANNEL_COUNTS } from './audio-utils/output-routing.js';
import { getNativeMeasurementDriver, nativeMeasurementDevice } from './audio-utils/native-measurement.js';
import { inputAvailableWithOutput, inputFollowingOutput } from '../../js/electron/audio-drivers.js';
import { essFrequencyLimit, measurementKind } from './measurement-model.js';
import { openVibrationSetup } from './ui/vibration-setup.js';
import { takePipelineHandoffOnce } from '../../js/pipeline-analyzer/pipeline-handoff-store.js';
import { returnToEffeTune, takeFeatureContext } from './return-to-effetune.js';
import { cancelSpeakerDistortionAudio, openSpeakerDistortionSetup, refreshSpeakerDistortionChannels }
    from './ui/speaker-distortion-setup.js';

let isAudioInitialized = false;
let audioInitializationPromise = null;
let configSubmissionPromise = null;
let backFromSweepTransitionPromise = null;
const sweepBandChannelValues = new Map();
const roomTuningContext=takeFeatureContext('measurement');
let roomMeasurementId;

export function returnFromMeasurement() {
    const feature=roomTuningContext?{page:'room-tuning',projectId:roomTuningContext.projectId,measurementId:roomMeasurementId}:null;
    return returnToEffeTune('../../effetune.html',{feature});
}

function getOutputChannelCount() {
    const count = Number(document.getElementById('outputChannelCount').value);
    if ((audioUtils.nativeMeasurement || isAndroidHost()) && Number.isInteger(count) && count >= 1 && count <= 16) return count;
    return SUPPORTED_OUTPUT_CHANNEL_COUNTS.includes(count) ? count : 2;
}

// The speaker distortion setup screen borrows the editor and measures any channel up to the
// count, so it lists them all there regardless of the frequency response selection.
function getSweepBandEditorChannels(selection = getOutputChannelSelection()) {
    const speakerSetup = document.getElementById('sweepBandChannel').closest('#speakerDistortionSetupScreen');
    if (!speakerSetup && !selection.includes('all')) return selection;
    return INDIVIDUAL_CHANNELS.slice(0, getOutputChannelCount());
}

function getOutputChannelSelection() {
    return normalizeOutputChannelSelection(
        [...document.querySelectorAll('#outputChannel input:checked')]
            .filter(input => !input.disabled).map(input => input.value)
    );
}

function applyOutputChannelSelection(selection) {
    const available = new Set(['all', ...INDIVIDUAL_CHANNELS.slice(0, getOutputChannelCount())]);
    const selected = new Set(normalizeOutputChannelSelection(
        normalizeOutputChannelSelection(selection).filter(channel => available.has(channel))
    ));
    document.querySelectorAll('#outputChannel input[type="checkbox"]').forEach(input => {
        input.disabled = !available.has(input.value);
        input.closest('label').hidden = input.disabled;
        input.checked = selected.has(input.value);
    });
    syncMultichannelControls([...selected]);
    refreshSpeakerDistortionChannels();
}

function syncMultichannelControls(selection = getOutputChannelSelection()) {
    const multi = selection.length > 1;
    const calibrationControls = document.getElementById('calibrationAssignmentControls');
    if (calibrationControls) calibrationControls.hidden = !multi;
    const noiseControls = document.getElementById('noiseChannelControls');
    if (noiseControls) noiseControls.hidden = !multi;
    for (const id of ['redoChannelSelect']) {
        const select = document.getElementById(id);
        if (!select) continue;
        const current = select.value;
        select.replaceChildren(...selection.map(channel => {
            const option = document.createElement('option');
            option.value = channel;
            option.textContent = channelDisplayLabel(channel);
            return option;
        }));
        select.value = selection.includes(current) ? current : selection[0];
    }
    syncNoiseChannelChoices(selection, multi);
    syncSweepBandChannelChoices(selection);
    rebuildPerChannelCalibrationRows(selection);
}

function syncNoiseChannelChoices(selection) {
    const container = document.getElementById('noiseChannel');
    if (!container) return;
    const current = container.querySelector('input:checked')?.value;
    const selectedChannel = selection.includes(current) ? current : selection[0];
    container.replaceChildren(...selection.map(channel => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'noiseChannel';
        input.value = channel;
        input.checked = channel === selectedChannel;
        const text = document.createElement('span');
        text.textContent = channelDisplayLabel(channel);
        label.append(input, text);
        return label;
    }));
    measurementController.currentNoiseChannel = selectedChannel;
}

function sweepBandDefaultValues() {
    return {
        minFreq: Number(document.getElementById('sweepMinFreq')?.value) || 20,
        maxFreq: Number(document.getElementById('sweepMaxFreq')?.value) || 20000
    };
}

function saveSweepBandChannelEditor() {
    const container = document.getElementById('sweepBandChannel');
    const channel = container?.dataset.editingChannel;
    if (!channel) return;
    sweepBandChannelValues.set(channel, {
        minFreq: Number(document.getElementById('sweepBandChannelMinFreq').value),
        maxFreq: Number(document.getElementById('sweepBandChannelMaxFreq').value)
    });
}

function loadSweepBandChannelEditor(channel) {
    if (!channel) return;
    const values = sweepBandChannelValues.get(channel) || sweepBandDefaultValues();
    document.getElementById('sweepBandChannel').dataset.editingChannel = channel;
    document.getElementById('sweepBandChannelMinFreq').value = values.minFreq;
    document.getElementById('sweepBandChannelMaxFreq').value = values.maxFreq;
}

function syncSweepBandChannelChoices(selection = getOutputChannelSelection()) {
    const container = document.getElementById('sweepBandChannel');
    if (!container) return;
    saveSweepBandChannelEditor();
    const channels = getSweepBandEditorChannels(selection);
    const current = container.querySelector('input:checked')?.value;
    const selectedChannel = channels.includes(current) ? current : channels[0];
    container.replaceChildren(...channels.map(channel => {
        const label = document.createElement('label');
        const input = document.createElement('input');
        input.type = 'radio';
        input.name = 'sweepBandChannel';
        input.value = channel;
        input.checked = channel === selectedChannel;
        const text = document.createElement('span');
        text.textContent = channelDisplayLabel(channel);
        label.append(input, text);
        return label;
    }));
    loadSweepBandChannelEditor(selectedChannel);
}

function getSweepBandMode() {
    return document.querySelector('#sweepBandMode input:checked')?.value || 'common';
}

function getSweepBandConfiguration() {
    saveSweepBandChannelEditor();
    const common = {
        minFreq: Number(document.getElementById('sweepMinFreq').value),
        maxFreq: Number(document.getElementById('sweepMaxFreq').value)
    };
    return {
        mode: getSweepBandMode(),
        common,
        perChannel: INDIVIDUAL_CHANNELS.slice(0, getOutputChannelCount()).map(channel => {
            const values = sweepBandChannelValues.get(channel) || common;
            return { channel, minFreq: values.minFreq, maxFreq: values.maxFreq };
        })
    };
}

function loadSweepBandConfiguration(sweepBand) {
    if (!sweepBand) return;
    const mode = ['off', 'common', 'perChannel'].includes(sweepBand.mode) ? sweepBand.mode : 'common';
    const modeInput = document.querySelector(`#sweepBandMode input[value="${mode}"]`);
    if (modeInput) modeInput.checked = true;
    if (sweepBand.common) {
        document.getElementById('sweepMinFreq').value = sweepBand.common.minFreq;
        document.getElementById('sweepMaxFreq').value = sweepBand.common.maxFreq;
    }
    document.getElementById('sweepBandChannel').dataset.editingChannel = '';
    sweepBandChannelValues.clear();
    for (const values of sweepBand.perChannel || []) {
        if (!INDIVIDUAL_CHANNELS.includes(values.channel)) continue;
        sweepBandChannelValues.set(values.channel, {
            minFreq: Number(values.minFreq),
            maxFreq: Number(values.maxFreq)
        });
    }
    syncSweepBandChannelChoices();
}

function rebuildPerChannelCalibrationRows(selection = getOutputChannelSelection()) {
    const rows = document.getElementById('perChannelCalibrationRows');
    const common = document.getElementById('interfaceCalibration');
    if (!rows || !common) return;
    const previous = new Map([...rows.querySelectorAll('select')].map(select => [select.dataset.channel, select.value]));
    rows.replaceChildren();
    for (const channel of selection) {
        const row = document.createElement('div');
        row.className = 'per-channel-calibration-row parameter-row';
        const label = document.createElement('label');
        const text = document.createElement('span'); text.className = 'parameter-label-text';
        text.textContent = `${channelDisplayLabel(channel)}:`;
        label.append(text); label.title = text.textContent;
        const select = common.cloneNode(true);
        select.hidden = false;
        select.id = `channelCalibration-${channel}`;
        label.htmlFor = select.id;
        select.className = 'channel-calibration-select';
        select.dataset.channel = channel;
        select.value = previous.get(channel) || '';
        row.append(label, select);
        rows.appendChild(row);
    }
    const perChannel = selection.length > 1 &&
        document.getElementById('calibrationAssignMode')?.value === 'perChannel';
    rows.hidden = !perChannel;
    if (common) common.hidden = perChannel;
}

function parseCalibrationValue(value) {
    if (!value) return null;
    const [sourceMeasurementId, sourcePointId, sourceChannel] = JSON.parse(value);
    return {
        sourceMeasurementId,
        sourcePointId,
        ...(typeof sourceChannel === 'string' ? { sourceChannel } : {})
    };
}

startRendererWatchdogHeartbeat('measurement-page');

/** Acts on the request the Distortion Correction effect handed over with the pipeline. */
async function openSpeakerDistortionRequest(request) {
    if (!request) return;
    if (request.view === 'speakerDistortionSetup') {
        await openSpeakerDistortionSetup({ openedBySetupRequest: true });
    } else if (request.view === 'checkAgain') {
        const measurement = dataStorage.getMeasurementById(request.measurementId);
        if (measurementKind(measurement) !== 'distortion') {
            uiManager.showNotification(i18n.t('message:speakerDistortionMeasurementMissing'), 'error');
            return;
        }
        if (!await uiManager.selectMeasurement(measurement.id)) return;
        uiManager.analysisController.selectTab('distortion');
        uiManager.analysisController.speakerPanel.openCheckAgain(measurement,
            { channels: request.channels, oddChannels: request.oddChannels, configurations: request.configurations,
                length: request.length, currentDv: request.dv });
    } else {
        console.warn('Unknown speaker distortion request:', request.view);
    }
}

/**
 * Initialize all application components
 */
async function initializeApp() {
    try {
        if(roomTuningContext)document.querySelector('#back-button [data-i18n]').dataset.i18n='button:returnToRoomTuning';
        // Initialize internationalization first
        await i18n.initI18n();
        
        // Initialize data storage first
        await dataStorage.initialize();
        
        // Check browser audio support and limitations
        checkBrowserAudioSupport();

        // Take the effect pipeline handed over by the main app; a reload finds none.
        try {
            const handoff = await takePipelineHandoffOnce();
            // Room Tuning can assign only measurements made without the effect pipeline.
            measurementController.pipelineHandoff = roomTuningContext ? null : handoff;
        } catch (error) {
            console.warn('Effect pipeline hand-off could not be read:', error);
        }

        // Initialize UI last (after data is loaded)
        await uiManager.initialize();
        
        // Connect UI events to measurement controller
        setupEventConnections();

        if (window.location.hash === '#vibration') openVibrationSetup();
        else await openSpeakerDistortionRequest(measurementController.pipelineHandoff?.speakerDistortion);
    } catch (error) {
        console.error('Error initializing application:', error);
        uiManager.showNotification(
            i18n.t('error:measurementSetupFailed') ||
                'The measurement tool could not be prepared. Reload the page and try again.',
            'error'
        );
    } finally {
        // Reveal the page only after translations and the initial UI are ready.
        document.body.style.removeProperty('visibility');
    }
}

/**
 * Initialize audio components on user gesture
 */
async function initializeAudio() {
    if (isAudioInitialized) {
        return;
    }

    if (!audioInitializationPromise) {
        audioInitializationPromise = (async () => {
            try {
                if (isAndroidHost()) {
                    const options = await getAndroidBridge().request('measurement.options');
                    if (!roomTuningContext) {
                        measurementController.pipelineHandoff = { ...measurementController.pipelineHandoff,
                            snapshot: options.pipeline, pluginNames: options.pluginNames };
                    }
                    showAndroidMeasurementRates(options);
                }
                await measurementController.initialize();
                isAudioInitialized = true;
            } catch (error) {
                console.error('Error initializing audio:', error);
                throw error;
            } finally {
                audioInitializationPromise = null;
            }
        })();
    }

    return audioInitializationPromise;
}

function showAndroidMeasurementRates({ sampleRate, supportedSampleRates }) {
    const select = document.getElementById('sampleRate');
    const saved = Number(select.value);
    for (const option of [...select.options]) {
        if (!supportedSampleRates.includes(Number(option.value))) option.remove();
    }
    select.value = String(supportedSampleRates.includes(saved) ? saved : sampleRate);
    // Refresh the sweep limits directly; the corrected rate is saved with the next settings save.
    updateSweepFreqLimits();
}

/**
 * Check browser audio support and limitations
 */
function checkBrowserAudioSupport() {
    if (getNativeMeasurementDriver()) return;
    // Check if AudioContext is supported
    if (!(window.AudioContext || window.webkitAudioContext)) {
        console.error('AudioContext is not supported in this browser');
        uiManager.showNotification(
            i18n.t('error:audioUnsupported') ||
                'This browser cannot run audio measurements. Use the latest Chrome or Edge.',
            'error'
        );
        return;
    }
    
    // Check if AudioWorklet is supported
    const tempContext = new (window.AudioContext || window.webkitAudioContext)();
    if (!tempContext.audioWorklet) {
        console.warn('AudioWorklet is not supported in this browser, will use fallback');
    }
    
    // Suspend the temporary context to avoid resource leak
    tempContext.close().catch(e => console.error('Error closing temp context:', e));
}

/**
 * Connect UI events to measurement controller functions
 */
function setupEventConnections() {
    // Configuration form submission
    document.getElementById('configForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (configSubmissionPromise) return;
        if (audioUtils.nativeMeasurement && (!document.getElementById('audioInput').value ||
            !document.getElementById('audioOutput').value)) {
            uiManager.showNotification(i18n.t('error:measurementDevicesUnavailable'), 'error');
            return;
        }

        const outputChannels = getOutputChannelSelection();
        const calibrationSelect = document.getElementById('interfaceCalibration');
        let interfaceCalibration = null;
        let interfaceCalibrations = null;
        const perChannelCalibration = outputChannels.length > 1 &&
            document.getElementById('calibrationAssignMode')?.value === 'perChannel';
        if (perChannelCalibration) {
            try {
                interfaceCalibrations = [...document.querySelectorAll('.channel-calibration-select')]
                    .map(select => {
                        const calibration = parseCalibrationValue(select.value);
                        return calibration ? { channel: select.dataset.channel, ...calibration } : null;
                    })
                    .filter(Boolean);
            } catch (error) {
                console.error('Invalid per-channel calibration selection:', error);
                uiManager.showNotification(i18n.t('error:interfaceCalibrationUnavailable') ||
                    'The selected calibration is no longer available. Choose another measurement point.', 'error');
                return;
            }
        } else if (calibrationSelect?.value) {
            try {
                interfaceCalibration = parseCalibrationValue(calibrationSelect.value);
            } catch (error) {
                console.error('Invalid interface calibration selection:', error);
                uiManager.showNotification(
                    i18n.t('error:interfaceCalibrationUnavailable') ||
                    'The selected calibration is no longer available. Choose another measurement point.',
                    'error'
                );
                return;
            }
        }
        
        // Get form values
        const config = {
            name: document.getElementById('measurementName').value.trim(),
            audioInput: document.getElementById('audioInput').options[document.getElementById('audioInput').selectedIndex].text,
            audioInputId: document.getElementById('audioInput').value,
            audioOutput: document.getElementById('audioOutput').options[document.getElementById('audioOutput').selectedIndex].text,
            audioOutputId: document.getElementById('audioOutput').value,
            outputChannelCount: getOutputChannelCount(),
            sampleRate: parseInt(document.getElementById('sampleRate').value),
            sweepLength: document.getElementById('sweepLength').value,
            sweepBand: getSweepBandConfiguration(),
            averaging: parseInt(document.getElementById('averaging').value),
            inputChannel: document.getElementById('inputChannel').value,
            outputChannel: outputChannels.length > 1 ? 'multi' : outputChannels[0],
            ...(outputChannels.length > 1 ? { outputChannels } : {}),
            ...(document.getElementById('effectPipeline')?.value === 'current' ? { effectPipeline: true } : {}),
            ...(interfaceCalibration ? { interfaceCalibration } : {}),
            ...(interfaceCalibrations?.length ? { interfaceCalibrations } : {})
        };

        // Validate form
        if (!config.name) {
            uiManager.showNotification(
                i18n.t('error:measurementNameRequired') ||
                    'Enter a name for this measurement before continuing.',
                'error'
            );
            return;
        }

        // Validate against the same upper frequency used by ESS acquisition.
        const nyquistLimit = essFrequencyLimit(config.sampleRate);
        const sweepRanges = config.sweepBand.mode === 'perChannel'
            ? config.sweepBand.perChannel.filter(({ channel }) =>
                getSweepBandEditorChannels(outputChannels).includes(channel))
            : config.sweepBand.mode === 'common' ? [config.sweepBand.common] : [];
        if (sweepRanges.some(({ minFreq, maxFreq }) =>
            !Number.isFinite(minFreq) || !Number.isFinite(maxFreq) ||
            minFreq < 1 || maxFreq > nyquistLimit || minFreq >= maxFreq)) {
            uiManager.showNotification(
                i18n.t('error:invalidSweepRange', { max: nyquistLimit }) ||
                    `Set the sweep range between 1 Hz and ${nyquistLimit} Hz, with the lower value first.`,
                'error'
            );
            return;
        }
        
        const configForm = e.currentTarget;
        const operation = measurementController.startNewMeasurement(config);
        configSubmissionPromise = operation;
        uiManager.setConfigFormBusy(configForm, true);
        try {
            await operation;
        } catch (error) {
            console.error('Could not start measurement:', error);
            uiManager.showScreen('measurementConfigScreen');
            const errorKey = error instanceof MeasurementSetupError
                ? `error:${error.code}`
                : 'error:measurementSetupFailed';
            uiManager.showNotification(
                i18n.t(errorKey) ||
                'The measurement could not be prepared. Check the audio devices and try again.',
                'error'
            );
        } finally {
            if (configSubmissionPromise === operation) configSubmissionPromise = null;
            uiManager.setConfigFormBusy(configForm, false);
        }
    });
    
    // White noise toggle button
    document.getElementById('noiseToggleBtn').addEventListener('click', async () => {
        try {
            await measurementController.toggleWhiteNoise();
        } catch (error) {
            console.error('Error in noise toggle handler:', error);
            uiManager.showNotification(
                i18n.t('error:testSignalFailed') ||
                    'The test signal could not be controlled. Check the audio output and try again.',
                'error'
            );
        }
    });
    
    // Noise level slider
    document.getElementById('noiseLevel').addEventListener('input', (e) => {
        measurementController.updateNoiseLevel(e.target.value);
    });
    
    // Start measurement button
    document.getElementById('startMeasurementBtn').addEventListener('click', () => {
        measurementController.startSweepMeasurement();
    });
    
    // Redo button
    document.getElementById('redoBtn').addEventListener('click', () => {
        measurementController.redoMeasurement();
    });
    document.getElementById('redoChannelBtn').addEventListener('click', async () => {
        await measurementController.redoChannel(document.getElementById('redoChannelSelect').value);
    });
    document.getElementById('noiseChannel').addEventListener('change', event => {
        if (event.target.matches('input[type="radio"]')) {
            measurementController.setNoiseChannel(event.target.value);
        }
    });
    document.getElementById('noiseChannelMode').addEventListener('change', event => {
        if (!event.target.matches('input[type="radio"]')) return;
        if (event.target.value === 'auto') measurementController.startChannelRotation();
        else {
            measurementController.stopChannelRotation();
            measurementController.syncWhiteNoiseUi();
        }
    });
    document.getElementById('calibrationAssignMode').addEventListener('change', () => {
        rebuildPerChannelCalibrationRows();
    });
    
    // Save and continue button
    document.getElementById('saveAndContinueBtn').addEventListener('click', async () => {
        try {
            const measurementId = await measurementController.saveAndContinueMeasurement();
            if (roomTuningContext && measurementId) roomMeasurementId = measurementId;
        } catch (error) {
            console.error('Error saving measurement progress:', error);
        }
    });
    
    // Save and finish button
    document.getElementById('saveAndFinishBtn').addEventListener('click', async () => {
        try {
            // Call the measurement controller's method to save and finish
            const measurementId = await measurementController.finishMeasurement();
            
            if (measurementId) {
                if(roomTuningContext){
                    roomMeasurementId=measurementId;
                    document.getElementById('room-tuning-return').hidden=false;
                }
                // Navigate to results screen
                uiManager.showScreen('resultsDisplayScreen');
                // Select the newly saved measurement
                await uiManager.selectMeasurement(measurementId);
            }
        } catch (error) {
            console.error('Error finishing measurement:', error);
        }
    });

    // Return to the configuration screen. Screen transitions own audio cleanup.
    document.getElementById('backFromLevelBtn').addEventListener('click', () => {
        uiManager.showScreen('measurementConfigScreen');
    });
    
    const backFromSweepButton = document.getElementById('backFromSweepBtn');
    backFromSweepButton.addEventListener('click', () => {
        if (backFromSweepTransitionPromise) return;

        backFromSweepButton.disabled = true;
        const operation = Promise.resolve().then(async () => {
            try {
                measurementController.cancelMeasurement();
                if (audioUtils.audioContext?.state === 'running') {
                    await audioUtils.audioContext.suspend();
                }
                await measurementController.prepareForLevelAdjustment();
            } catch (error) {
                console.error('Could not return to level adjustment:', error);
                uiManager.showScreen('sweepMeasurementScreen');
                uiManager.showNotification(
                    i18n.t('error:levelAdjustmentFailed') ||
                    'The audio input could not be prepared. Check the input device and try again.',
                    'error'
                );
            } finally {
                if (backFromSweepTransitionPromise === operation) {
                    backFromSweepTransitionPromise = null;
                }
                backFromSweepButton.disabled = false;
            }
        });
        backFromSweepTransitionPromise = operation;
    });
    
    // Stop audio once the page is leaving, after any confirmation.
    window.addEventListener('pagehide', () => {
        cancelSpeakerDistortionAudio();
        uiManager.cleanupAudioBeforeNavigation();
    });
    
    // Copy PEQ settings to clipboard button
    document.getElementById('copyPEQBtn').addEventListener('click', async () => {
        const measurement = window.app.dataStorage.getMeasurementById(window.app.uiManager.selectedMeasurementId);
        if (!measurement || !measurement.peqParameters) {
            // Replace hardcoded message with i18n call
            const errorMessage = i18n.t('error:noPEQSettings') || 'No PEQ settings available for this measurement';
            uiManager.showNotification(errorMessage, 'error');
            return;
        }

        try {
            await copyPEQToClipboard();
            const successMessage = i18n.t('message:peqCopied') ||
                'PEQ settings copied to the clipboard. Paste them into EffeTune\'s Effect Pipeline with Ctrl+V.';
            uiManager.showNotification(successMessage);
        } catch (error) {
            console.error('Could not copy PEQ settings:', error);
            uiManager.showNotification(
                i18n.t('error:clipboardWriteFailed') ||
                    'The PEQ settings could not be copied. Check clipboard access and try again.',
                'error'
            );
        }
    });

    document.getElementById('copyChannelPEQBtn').addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            await uiManager.copyChannelPEQToClipboard();
        } finally {
            button.disabled = false;
        }
    });

    document.getElementById('copyRoomEqBtn').addEventListener('click', async () => {
        const measurement = window.app.dataStorage.getMeasurementById(window.app.uiManager.selectedMeasurementId);
        if (!measurement) return;
        try {
            if (!await copyTextToClipboard(buildRoomEqClipboardPayload(measurement))) {
                throw new Error('Clipboard write was rejected');
            }
            uiManager.showNotification(i18n.t('message:roomEqCopied') ||
                'Room EQ settings copied to the clipboard. Paste them into EffeTune\'s Effect Pipeline with Ctrl+V.');
        } catch (error) {
            console.error('Could not copy Room EQ settings:', error);
            uiManager.showNotification(i18n.t('error:roomEqCopyFailed') ||
                'The Room EQ settings could not be copied. Check clipboard access and try again.', 'error');
        }
    });

    document.getElementById('copyMultiChannelPanelBtn').addEventListener('click', async () => {
        const measurement = dataStorage.getMeasurementById(uiManager.selectedMeasurementId);
        if (!measurement) return;
        let alignment;
        try {
            alignment = computeChannelAlignment(measurement);
        } catch (error) {
            console.error('Could not calculate channel levels:', error);
            uiManager.showNotification(i18n.t('error:channelLevelsUnavailable') ||
                'There is too little data to compare channel levels. Check the frequency range for each channel or measure again.', 'error');
            return;
        }
        const polarity = uiManager.measurementDisplay.panelPolarity;
        const inverted = polarity?.points === measurement.points ? polarity.inverted ?? [] : [];
        try {
            if (!await copyTextToClipboard(buildMultiChannelPanelClipboardPayload(alignment, inverted))) {
                throw new Error('Clipboard write was rejected');
            }
        } catch (error) {
            console.error('Could not copy MultiChannel Panel settings:', error);
            uiManager.showNotification(i18n.t('error:multiChannelPanelCopyFailed') ||
                'The MultiChannel Panel settings could not be copied. Check clipboard access and try again.', 'error');
            return;
        }
        let message = alignment.delayAvailable
            ? i18n.t('message:multiChannelPanelCopied') ||
                'MultiChannel Panel settings copied. Paste them into EffeTune\'s Effect Pipeline with Ctrl+V (⌘V on Mac).'
            : i18n.t('message:multiChannelPanelNoDelay') ||
                'Settings were copied without delays because timing data was missing. For delays, measure again in the desktop app. If your browser offers the system default output, set your device as the system default and remeasure using that option.';
        if (inverted.length) {
            const channels = inverted.map(channelDisplayLabel).join(', ');
            message += ' ' + (i18n.t('message:multiChannelPanelInverted', { channels }) ||
                `The copied settings invert the polarity of ${channels}.`);
        }
        if (alignment.clamped.volume || alignment.clamped.delay) {
            message += ' ' + (i18n.t('message:multiChannelPanelClamped') ||
                'Some settings were limited to the panel’s range (minimum level −20 dB, maximum delay 30 ms).');
        }
        uiManager.showNotification(message);
    });

}

/**
 * Populate audio device select elements
 */
async function populateAudioDevices(refresh = false) {
    try {
        // Wait for audio to be initialized
        if (!audioUtils.initialized) {
            await audioUtils.initialize();
        } else if (refresh && (audioUtils.nativeMeasurement || isAndroidHost() || isIOSHost())) {
            await audioUtils.enumerateDevices();
        }
        
        // Get devices
        const devices = audioUtils.devices;
        
        // Populate output devices
        const outputSelect = document.getElementById('audioOutput');
        const previousOutput = outputSelect.value;
        outputSelect.innerHTML = '';
        
        devices.outputs.forEach(device => {
            const option = document.createElement('option');
            option.value = device.id;
            option.text = device.label;
            outputSelect.appendChild(option);
        });
        if (usesNativeDeviceList()) selectNativeDevice(outputSelect, devices.outputs, previousOutput);
        populateInputDevices();
        if (usesNativeDeviceList()) syncNativeMeasurementChannels();
    } catch (error) {
        console.error('Error populating audio devices:', error);
    }
}

function usesNativeDeviceList() {
    return isAndroidHost() || isIOSHost() || !!audioUtils.nativeMeasurement;
}

// Keep the previous selection when it still exists; otherwise start
// from the system default device instead of the first enumerated one.
function selectNativeDevice(select, devices, previous) {
    select.value = (nativeMeasurementDevice(devices, previous) ?? nativeMeasurementDevice(devices))?.id ?? '';
}

// List the inputs that can be used with the selected output device.
function populateInputDevices() {
    const select = document.getElementById('audioInput');
    const output = document.getElementById('audioOutput').value;
    const previous = inputFollowingOutput(select.value, output);
    const inputs = audioUtils.devices.inputs.filter(device => inputAvailableWithOutput(device.id, output));
    select.innerHTML = '';
    inputs.forEach(device => {
        const option = document.createElement('option');
        option.value = device.id;
        option.text = device.label;
        select.appendChild(option);
    });
    if (usesNativeDeviceList()) selectNativeDevice(select, inputs, previous);
}

function syncNativeMeasurementChannels(settings = {}) {
    if (isAndroidHost()) {
        const id = document.getElementById('audioOutput').value;
        const device = audioUtils.devices.outputs.find(output => String(output.id) === id);
        const counts = device?.channelCounts ?? audioUtils.devices.defaultOutputChannelCounts ?? [2];
        const select = document.getElementById('outputChannelCount');
        const requested = Number(settings.outputChannelCount ?? select.value) || 2;
        select.replaceChildren(...counts.map(count => new Option(String(count), String(count))));
        select.value = String(counts.filter(count => count <= requested).at(-1) ?? counts[0]);
        applyOutputChannelSelection(settings.outputChannels || settings.outputChannel || getOutputChannelSelection());
        return;
    }
    if (!audioUtils.nativeMeasurement) return;
    const input = nativeMeasurementDevice(audioUtils.devices.inputs, document.getElementById('audioInput').value);
    const inputSelect = document.getElementById('inputChannel');
    const inputChannel = settings.inputChannel ?? inputSelect.value;
    for (const option of [...inputSelect.options]) {
        if (option.dataset.nativeChannel) option.remove();
    }
    for (let channel = 2; channel < (input?.channels || 0); channel++) {
        const option = document.createElement('option');
        option.value = String(channel);
        option.textContent = `Ch ${channel + 1}`;
        option.dataset.nativeChannel = 'true';
        inputSelect.appendChild(option);
    }
    inputSelect.value = [...inputSelect.options].some(option => option.value === inputChannel) ? inputChannel : 'both';

    const output = nativeMeasurementDevice(audioUtils.devices.outputs, document.getElementById('audioOutput').value);
    if (!output?.channels) return;
    const outputCount = document.getElementById('outputChannelCount');
    const width = Math.min(output.channels, 16);
    const preferredWidth = Number(settings.outputChannelCount ?? outputCount.value) || 2;
    outputCount.replaceChildren(...Array.from({ length: width }, (_, index) => {
        const option = document.createElement('option');
        option.textContent = option.value = String(index + 1);
        return option;
    }));
    outputCount.value = String(Math.min(width, preferredWidth));
    applyOutputChannelSelection(settings.outputChannels || settings.outputChannel || getOutputChannelSelection());
}

/**
 * Copy PEQ settings to clipboard
 */
async function copyPEQToClipboard() {
    // Get the current measurement
    const measurement = window.app.dataStorage.getMeasurementById(window.app.uiManager.selectedMeasurementId);
    if (!measurement || !measurement.peqParameters) {
        throw new Error('No PEQ settings are available');
    }
    
    // Get the EQ band count
    const bandCount = parseInt(document.getElementById('eqBandCount').value);
    
    await copyPEQClipboardPayload(
        measurement,
        bandCount,
        copyTextToClipboard,
        window.app.uiManager.measurementDisplay?.selectedChannel
    );
}

/**
 * Save current form settings to localStorage
 */
function saveUserSettings(event) {
    if (event?.target?.matches?.('#outputChannel input[type="checkbox"]')) {
        const target = event.target;
        const current = getOutputChannelSelection();
        const previous = target.checked
            ? current.filter(channel => channel !== target.value)
            : [...current, target.value];
        applyOutputChannelSelection(resolveCheckboxToggle(previous, target.value, target.checked));
    }
    const outputChannels = getOutputChannelSelection();
    // Get current settings
    const settings = {
        // The speaker distortion setup choices are stored by their own screen.
        ...Object.fromEntries(Object.entries(window.app.dataStorage.loadUserSettings())
            .filter(([key]) => key.startsWith('speakerDistortion'))),
        // Measurement config settings
        sampleRate: document.getElementById('sampleRate').value,
        inputChannel: document.getElementById('inputChannel').value,
        outputChannelCount: getOutputChannelCount(),
        outputChannel: outputChannels.length > 1 ? 'multi' : outputChannels[0],
        ...(outputChannels.length > 1 ? { outputChannels } : {}),
        sweepLength: document.getElementById('sweepLength').value,
        sweepBand: getSweepBandConfiguration(),
        averaging: document.getElementById('averaging').value,
        // Values locked by the Effect Pipeline selection are not user preferences.
        ...window.app.uiManager?.effectPipelineRestoreValues
    };

    // Save audio devices if available
    const audioInput = document.getElementById('audioInput');
    const audioOutput = document.getElementById('audioOutput');
    
    if (audioInput && audioInput.value) {
        settings.audioInputId = audioInput.value;
        const selectedOption = audioInput.options[audioInput.selectedIndex];
        if (selectedOption) {
            settings.audioInputLabel = selectedOption.text;
        }
    }
    
    if (audioOutput && audioOutput.value) {
        settings.audioOutputId = audioOutput.value;
        const selectedOption = audioOutput.options[audioOutput.selectedIndex];
        if (selectedOption) {
            settings.audioOutputLabel = selectedOption.text;
        }
    }
    
    window.app.dataStorage.saveUserSettings(settings);
}

/**
 * Save current PEQ parameters to global settings
 * These are shared across all measurements
 */
function savePEQSettings() {
    const peqSettings = {
        // PEQ settings
        smoothing: document.getElementById('smoothing').value,
        lowFreq: document.getElementById('targetLowFreqSlider').value,
        highFreq: document.getElementById('targetHighFreqSlider').value,
        eqBandCount: document.getElementById('eqBandCount').value
    };
    
    window.app.dataStorage.savePEQSettings(peqSettings);
}

/**
 * Load user settings from localStorage and apply them
 */
function loadUserSettings() {
    const settings = window.app.dataStorage.loadUserSettings();
    
    // Apply settings if they exist
    if (settings) {
        // Measurement config settings
        if (settings.sampleRate) document.getElementById('sampleRate').value = settings.sampleRate;
        if (settings.inputChannel) document.getElementById('inputChannel').value = settings.inputChannel;
        if (!isAndroidHost() && SUPPORTED_OUTPUT_CHANNEL_COUNTS.includes(settings.outputChannelCount)) {
            document.getElementById('outputChannelCount').value = settings.outputChannelCount;
        }
        applyOutputChannelSelection(settings.outputChannels || settings.outputChannel || 'all');
        if (settings.sweepLength) document.getElementById('sweepLength').value = settings.sweepLength;
        const legacySweepBand = typeof settings.sweepBandLimited === 'boolean' ? {
            mode: settings.sweepBandLimited ? 'common' : 'off',
            common: {
                minFreq: settings.sweepMinFreq,
                maxFreq: settings.sweepMaxFreq
            },
            perChannel: []
        } : null;
        loadSweepBandConfiguration(Object.hasOwn(settings, 'sweepBand')
            ? settings.sweepBand : legacySweepBand);
        if (settings.averaging) document.getElementById('averaging').value = settings.averaging;
    }
}

/**
 * Load PEQ settings and apply them to the UI
 */
function loadPEQSettings() {
    const peqSettings = window.app.dataStorage.loadPEQSettings();
    
    if (peqSettings) {
        // PEQ settings
        if (peqSettings.smoothing) {
            const smoothingSlider = document.getElementById('smoothing');
            const smoothingValue = document.getElementById('smoothingValue');
            if (smoothingSlider && smoothingValue) {
                smoothingSlider.value = peqSettings.smoothing;
                smoothingValue.value = parseFloat(smoothingSlider.value).toFixed(2);
            }
        }
        
        if (peqSettings.lowFreq) {
            const lowFreqSlider = document.getElementById('targetLowFreqSlider');
            const lowFreqValue = document.getElementById('targetLowFreqValue');
            if (lowFreqSlider && lowFreqValue) {
                lowFreqSlider.value = peqSettings.lowFreq;
                lowFreqValue.value = Math.round(window.app.uiManager.logSliderToValue(lowFreqSlider.value, 20, 1000));
                lowFreqSlider.value = window.app.uiManager.valueToLogSlider(Number(lowFreqValue.value), 20, 1000);
            }
        }
        
        if (peqSettings.highFreq) {
            const highFreqSlider = document.getElementById('targetHighFreqSlider');
            const highFreqValue = document.getElementById('targetHighFreqValue');
            if (highFreqSlider && highFreqValue) {
                highFreqSlider.value = peqSettings.highFreq;
                highFreqValue.value = Math.round(window.app.uiManager.logSliderToValue(highFreqSlider.value, 1000, 20000));
                highFreqSlider.value = window.app.uiManager.valueToLogSlider(Number(highFreqValue.value), 1000, 20000);
            }
        }
        
        if (peqSettings.eqBandCount) {
            const eqBandCountSlider = document.getElementById('eqBandCount');
            const eqBandCountValue = document.getElementById('eqBandCountValue');
            if (eqBandCountSlider && eqBandCountValue) {
                eqBandCountSlider.value = peqSettings.eqBandCount;
                eqBandCountValue.value = eqBandCountSlider.value;
            }
        }
        
        for (const id of ['smoothingValue', 'targetLowFreqValue', 'targetHighFreqValue', 'eqBandCountValue']) {
            const input = document.getElementById(id);
            if (input.applied) input.applied.value = Number(input.value);
            updateRangeFill(input.slider);
        }
        // Apply settings to current measurement display if any
        if (window.app.uiManager.selectedMeasurementId) {
            window.app.uiManager.updateResultsGraph();
            window.app.uiManager.correctionHandler.requestCorrectionUpdate();
        }
    }
}

/**
 * Select saved audio devices if available
 */
function selectSavedAudioDevices() {
    const settings = window.app.dataStorage.loadUserSettings();
    
    if (settings) {
        const audioInput = document.getElementById('audioInput');
        const audioOutput = document.getElementById('audioOutput');
        
        // Select saved output device if available
        if (settings.audioOutputId && audioOutput) {
            for (let i = 0; i < audioOutput.options.length; i++) {
                if (audioOutput.options[i].value === settings.audioOutputId) {
                    audioOutput.selectedIndex = i;
                    break;
                }
            }
        }
        if (audioUtils.nativeMeasurement) populateInputDevices();

        // Select saved input device if available
        if (settings.audioInputId && audioInput) {
            for (let i = 0; i < audioInput.options.length; i++) {
                if (audioInput.options[i].value === settings.audioInputId) {
                    audioInput.selectedIndex = i;
                    break;
                }
            }
        }
        syncNativeMeasurementChannels(settings);
    }
}

// Expose necessary functions to the global scope to be called from other modules
window.app = {
    audioUtils,
    dataStorage,
    uiManager,
    measurementController,
    initializeApp,
    initializeAudio,
    populateAudioDevices,
    copyPEQToClipboard,
    loadUserSettings,
    saveUserSettings,
    loadPEQSettings,
    savePEQSettings,
    selectSavedAudioDevices,
    syncMultichannelControls,
    syncSweepBandChannelChoices
};

/**
 * Update min/max attributes of the sweep frequency inputs based on current
 * sampling rate and ESS acquisition limit. Existing values are
 * clamped into range so the UI never presents an invalid configuration.
 */
function updateSweepFreqLimits() {
    const sampleRate = parseInt(document.getElementById('sampleRate').value) || 48000;
    const maxAllowed = Math.floor(essFrequencyLimit(sampleRate));

    saveSweepBandChannelEditor();
    const inputPairs = [
        ['sweepMinFreq', 'sweepMaxFreq'],
        ['sweepBandChannelMinFreq', 'sweepBandChannelMaxFreq']
    ];
    for (const [minId, maxId] of inputPairs) {
        const minInput = document.getElementById(minId);
        const maxInput = document.getElementById(maxId);
        if (!minInput || !maxInput) continue;
        minInput.max = String(maxAllowed - 1);
        maxInput.min = '2'; maxInput.max = String(maxAllowed);
        const currentMax = Number(maxInput.value);
        const currentMin = Number(minInput.value);
        maxInput.value = Math.max(2, Math.min(maxAllowed, Number.isFinite(currentMax) ? Math.round(currentMax) : maxAllowed));
        minInput.value = Math.max(1, Math.min(Number(maxInput.value) - 1, Number.isFinite(currentMin) ? Math.round(currentMin) : 1));
    }
    saveSweepBandChannelEditor();
    const common = sweepBandDefaultValues();
    for (const [channel, values] of sweepBandChannelValues) {
        const maxFreq = Math.max(2, Math.min(maxAllowed, Number.isFinite(values.maxFreq) ? Math.round(values.maxFreq) : maxAllowed));
        const minFreq = Math.max(1, Math.min(maxFreq - 1, Number.isFinite(values.minFreq) ? Math.round(values.minFreq) : 1));
        sweepBandChannelValues.set(channel, { minFreq, maxFreq });
    }
    if (!sweepBandChannelValues.size) {
        for (const channel of INDIVIDUAL_CHANNELS) {
            sweepBandChannelValues.set(channel, { ...common });
        }
    }
    loadSweepBandChannelEditor(document.querySelector('#sweepBandChannel input:checked')?.value);
}

function updateSweepBandLimitControls() {
    const mode = getSweepBandMode();
    const common = document.getElementById('sweepBandCommonInputs');
    const perChannel = document.getElementById('sweepBandChannelInputs');
    if (common) common.hidden = mode !== 'common';
    if (perChannel) perChannel.hidden = mode !== 'perChannel';
    document.querySelectorAll('#sweepBandCommonInputs input').forEach(input => {
        input.disabled = mode !== 'common';
    });
    document.querySelectorAll('#sweepBandChannelInputs input').forEach(input => {
        input.disabled = mode !== 'perChannel';
    });
}

// Initialize the application when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    installRangePrecisionControl(document);
    if (isAndroidHost()) {
        getAndroidBridge();
        syncNativeMeasurementChannels();
    }
    if (isIOSHost()) {
        const bridge = getIOSBridge();
        const picker = document.getElementById('iosMeasurementOutputRoute');
        picker.hidden = false;
        document.getElementById('audioOutput').disabled = true;
        picker.addEventListener('click', () => {
            void bridge.request('audio.showRoutes').catch(error => {
                console.warn('The iOS measurement output picker could not open:', error);
                uiManager.showNotification(i18n.t('error:measurementOutputFailed'), 'error');
            });
        });
        bridge.on('audio.routeChanged', () => { if (audioUtils.initialized) void populateAudioDevices(true); });
    }
    initializeApp();

    // Load user settings when app starts
    loadUserSettings();
    applyOutputChannelSelection(getOutputChannelSelection());

    // Apply Nyquist limits to the sweep frequency inputs based on current sample rate
    updateSweepFreqLimits();
    updateSweepBandLimitControls();

    // Load PEQ settings when app starts
    loadPEQSettings();

    // Save measurement settings when values change
    document.getElementById('sampleRate').addEventListener('change', () => {
        updateSweepFreqLimits();
        saveUserSettings();
    });
    document.getElementById('inputChannel').addEventListener('change', saveUserSettings);
    document.getElementById('outputChannel').addEventListener('change', saveUserSettings);
    document.getElementById('outputChannelCount').addEventListener('change', () => {
        applyOutputChannelSelection(getOutputChannelSelection());
        saveUserSettings();
    });
    document.getElementById('sweepLength').addEventListener('change', saveUserSettings);
    document.getElementById('sweepBandMode').addEventListener('change', () => {
        updateSweepBandLimitControls();
        saveUserSettings();
    });
    for (const id of ['sweepMinFreq', 'sweepMaxFreq']) document.getElementById(id).addEventListener('change', () => {
        updateSweepFreqLimits(); saveUserSettings();
    });
    document.getElementById('sweepBandChannel').addEventListener('change', () => {
        saveSweepBandChannelEditor();
        loadSweepBandChannelEditor(document.querySelector('#sweepBandChannel input:checked')?.value);
        updateSweepFreqLimits();
    });
    for (const id of ['sweepBandChannelMinFreq', 'sweepBandChannelMaxFreq']) {
        document.getElementById(id).addEventListener('change', () => {
            updateSweepFreqLimits();
            saveUserSettings();
        });
    }
    document.getElementById('averaging').addEventListener('change', saveUserSettings);
    for (const id of ['audioInput', 'audioOutput']) {
        document.getElementById(id).addEventListener('change', () => {
            if (id === 'audioOutput' && audioUtils.nativeMeasurement) populateInputDevices();
            syncNativeMeasurementChannels();
            saveUserSettings();
        });
    }
    navigator.mediaDevices?.addEventListener('devicechange', () => {
        if (uiManager.currentScreen === 'vibrationSetupScreen' && !audioUtils.initialized) return;
        if (audioUtils.nativeMeasurement || isAndroidHost()) void populateAudioDevices(true);
    });
    
    // Save PEQ settings when values change
    document.getElementById('smoothing').addEventListener('change', savePEQSettings);
    document.getElementById('targetLowFreqSlider').addEventListener('change', savePEQSettings);
    document.getElementById('targetHighFreqSlider').addEventListener('change', savePEQSettings);
    document.getElementById('eqBandCount').addEventListener('change', savePEQSettings);
    
});

// Handle errors
window.addEventListener('error', (e) => {
    console.error('Global error:', e.error);
});
