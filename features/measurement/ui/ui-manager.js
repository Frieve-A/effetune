/**
 * Main UI Manager for handling UI components and interactions
 */

import dataStorage, { MeasurementImportError } from '../dataStorage.js';
import measurementController from '../measurement-controller/index.js';
import audioUtils from '../audio-utils/index.js';
import MeasurementDisplay, { hasDesignableChannelResponses } from './measurement-display.js';
import GraphRenderer from './graph-renderer.js';
import CorrectionHandler from './correction-handler.js';
import DialogController from './dialog-controller.js';
import i18n from '../i18n.js';
import { isAndroidHost, withAndroidScreenOn } from '../../../js/android/bridge.js';
import { copyTextToClipboard } from '../../../js/utils/clipboard-utils.js';
import { copyPerChannelPEQClipboardPayload } from './peq-clipboard.js';
import { importImpulseResponseWav } from '../impulse-response-import.js';
import { channelDisplayLabel } from '../audio-utils/channel-selection.js';
import { collectCalibrationIrCandidates, measurementKind } from '../measurement-model.js';
import AnalysisController from './analysis-controller.js';
import { bindNumberInput, updateRangeFill } from '../../../js/ui/range-fill.js';
import { SUPPORTED_OUTPUT_CHANNEL_COUNTS } from '../audio-utils/output-routing.js';
import { confirmSpeakerDistortionLeave, initializeSpeakerDistortionScreens, restoreBorrowedControls,
    saveUnsavedResult, showNewMeasurementScreen } from './speaker-distortion-setup.js';
import { uiText } from './speaker-distortion-panel.js';
import { startSpeakerResultOperation } from './speaker-distortion-refit.js';
import { initializeVibrationSetup, stopVibration } from './vibration-setup.js';

const AUDIO_ACTIVE_SCREENS = new Set(['levelAdjustmentScreen', 'sweepMeasurementScreen', 'vibrationSetupScreen',
    'speakerDistortionSetupScreen', 'speakerDistortionCheckScreen', 'speakerDistortionRunScreen']);

// Switches an element to another translation key so later language changes keep it.
function setTranslatedText(element, key) {
    if (!element) return;
    element.dataset.i18n = key;
    element.textContent = i18n.t(key) ?? element.textContent;
    if (element.classList.contains('parameter-label-text')) element.parentElement.title = element.textContent;
}

export class UIManager {
    constructor() {
        this.currentScreen = 'resultsDisplayScreen';
        this.selectedMeasurementId = null;
        this.hasUnsavedChanges = false;
        this.doNotWarnOnDelete = false;
        this.pendingAction = null;
        this.pendingDeleteId = null;
        this.pendingDeleteType = null;
        this.measurementStateGeneration = 0;
        this.graphColors = {
            original: '#4e79a7', // theme-allow: Channel and response identity colors.
            correction: '#f28e2b', // theme-allow: Channel and response identity colors.
            corrected: '#59a14f' // theme-allow: Channel and response identity colors.
        };
        
        // Initialize sub-controllers
        this.measurementDisplay = new MeasurementDisplay(this);
        this.graphRenderer = new GraphRenderer(this);
        this.correctionHandler = new CorrectionHandler(this);
        this.dialogController = new DialogController(this);
        this.configControlDisabledStates = new Map();
        // User settings that the Effect Pipeline selection temporarily overrides.
        this.effectPipelineRestoreValues = null;
        // Distortion and vibration results share the save bar and leave confirmation.
        this.unsavedSpeakerResult = null;
        this.vibrationSave = null;
        this.speakerDistortionOpenedBySetupRequest = false;
    }

    /**
     * Initialize the UI manager
     */
    async initialize() {
        this.initializeEventListeners();
        
        // Make sure doNotWarnOnDelete starts as false (show warnings by default)
        this.doNotWarnOnDelete = false;
        
        try {
            // Get the setting asynchronously
            const doNotWarn = await dataStorage.getDoNotWarnSetting();
            this.doNotWarnOnDelete = doNotWarn;
        } catch (error) {
            console.error('Error loading delete warning setting:', error);
            // Keep default value (false) if there's an error
        }
        
        this.showScreen('resultsDisplayScreen');
        this.updateMeasurementList();
        
        // Select latest measurement if available
        const latestMeasurement = dataStorage.getLatestMeasurement();
        if (latestMeasurement) {
            this.selectMeasurement(latestMeasurement.id);
        }
        
        // Set legend colors
        document.querySelector('.original-line').style.backgroundColor = this.graphColors.original;
        document.querySelector('.correction-line').style.backgroundColor = this.graphColors.correction;
        document.querySelector('.corrected-line').style.backgroundColor = this.graphColors.corrected;
    }

    initializeCorrectionControls() {
        const fields = [
            ['targetLowFreqSlider', 'targetLowFreqValue', 20, 1000, 'Hz', true],
            ['targetHighFreqSlider', 'targetHighFreqValue', 1000, 20000, 'Hz', true],
            ['smoothing', 'smoothingValue', 0.01, 1, 'oct.', false],
            ['eqBandCount', 'eqBandCountValue', 3, 15, '', false]
        ];
        for (const [sliderId, numberId, min, max, unit, logarithmic] of fields) {
            const slider = document.getElementById(sliderId); const input = document.getElementById(numberId);
            if (!slider || !input || input.dataset.bound) continue;
            input.dataset.bound = 'true';
            const row = slider.closest('.parameter-row'); const label = row.querySelector('label');
            const text = document.createElement('span'); text.textContent = label.textContent.replace(/[:：]\s*$/, '');
            const key = label.querySelector('[data-i18n]').dataset.i18n;
            // Existing correction translations include punctuation; keep the live translated label separate from its unit.
            text.dataset.i18n = key; text.dataset.i18nLabel = '';
            const colon = document.createElement('span'); colon.className = 'parameter-colon';
            colon.textContent = label.textContent.match(/([:：])\s*$/)?.[1] || ':';
            const suffix = document.createElement('span'); suffix.className = 'parameter-unit'; suffix.textContent = unit ? ` (${unit})` : '';
            const caption = document.createElement('span'); caption.className = 'parameter-label-text';
            caption.append(text, suffix, colon); label.replaceChildren(caption); label.id = `${numberId}-label`;
            label.title = label.textContent;
            input.setAttribute('aria-labelledby', label.id);
            if (logarithmic) slider.step = 'any';
            const format = value => String(Number(Number(value).toFixed(min < 1 ? 2 : 0)));
            const toSlider = value => logarithmic ? this.correctionHandler.valueToLogSlider(value, min, max) : value;
            const applied = bindNumberInput(input, slider, min, max, input.value, () => {
                const typed = input.value;
                slider.dispatchEvent(new Event('input', { bubbles: true }));
                slider.dispatchEvent(new Event('change', { bubbles: true })); updateRangeFill(slider);
                if (document.activeElement === input) input.value = typed;
            }, toSlider, format);
            input.applied = applied; input.slider = slider;
            slider.dataset.rangeFineTarget = input.id;
            slider.dataset.rangeFineStep = input.step;
            const commit = () => {
                input.value = format(logarithmic ? this.logSliderToValue(Number(slider.value), min, max) : Number(slider.value));
                applied.value = Number(input.value);
                slider.value = toSlider(applied.value); updateRangeFill(slider);
            };
            input.addEventListener('blur', commit);
            input.addEventListener('keydown', event => { if (event.key === 'Enter') commit(); });
            slider.addEventListener('input', () => { applied.value = Number(input.value); updateRangeFill(slider); });
            updateRangeFill(slider);
            const group = document.createElement('div'); group.className = 'correction-control';
            const help = row.nextElementSibling; row.before(group); group.append(row);
            if (help?.classList.contains('explanation-text2')) group.append(help);
        }
    }

    logSliderToValue(sliderValue, minValue, maxValue) {
        return this.correctionHandler.logSliderToValue(sliderValue, minValue, maxValue);
    }

    valueToLogSlider(value, minValue, maxValue) {
        return this.correctionHandler.valueToLogSlider(value, minValue, maxValue);
    }

    /**
     * Initialize all event listeners
     */
    initializeEventListeners() {
        this.analysisController = new AnalysisController(this);
        this.analysisController.initialize();

        // Navigation buttons
        document.getElementById('newMeasurementBtn').addEventListener('click', async () => {
            if (!await confirmSpeakerDistortionLeave()) return;
            if (!this.confirmDiscardBeforeNewMeasurement(showNewMeasurementScreen)) showNewMeasurementScreen();
        });
        initializeSpeakerDistortionScreens(this);
        initializeVibrationSetup(this, async () => {
            if (await confirmSpeakerDistortionLeave()) showNewMeasurementScreen();
        });
        document.getElementById('backFromConfigBtn')?.addEventListener('click', () => this.showScreen('newMeasurementScreen'));
        this.initializeResultNameInput();
        this.initializeSpeakerDistortionResultBar();
        document.getElementById('importBtn').addEventListener('click', () => document.getElementById('importInput').click());
        document.getElementById('importInput').addEventListener('change', event =>
            withAndroidScreenOn(() => this.handleImport(event)));
        document.getElementById('effectPipeline')?.addEventListener('change', () => this.syncEffectPipelineControls());

        // Setup data storage event listeners
        document.addEventListener(dataStorage.EVENTS.MEASUREMENT_ADDED, () => {
            this.updateMeasurementList();
        });
        document.addEventListener(dataStorage.EVENTS.MEASUREMENT_UPDATED, () => {
            this.updateMeasurementList();
        });
        document.addEventListener(dataStorage.EVENTS.MEASUREMENT_DELETED, () => {
            this.updateMeasurementList();
        });
        document.addEventListener(dataStorage.EVENTS.MEASUREMENTS_LOADED, () => this.updateMeasurementList());

        // Results screen
        document.getElementById('showOriginal').addEventListener('change', () => this.updateResultsGraph());
        document.getElementById('showCorrection').addEventListener('change', () => this.updateResultsGraph());
        document.getElementById('showCorrected').addEventListener('change', () => this.updateResultsGraph());
        
        // Target frequency range sliders
        document.getElementById('targetLowFreqSlider').addEventListener('input', (e) => {
            // Update slider value display
            const value = e.target.value;
            const freq = Math.round(this.logSliderToValue(value, 20, 1000));
            e.target.value = this.valueToLogSlider(freq, 20, 1000);
            document.getElementById('targetLowFreqValue').value = freq;
            // Show spinner
            document.getElementById('loading-spinner-results').style.display = 'block';
            // Update markers and graph immediately, but don't recalculate PEQ parameters
            this.correctionHandler.updateFrequencyMarkers(true);
            // Hide spinner after graph update
            document.getElementById('loading-spinner-results').style.display = 'none';
        });

        document.getElementById('targetLowFreqSlider').addEventListener('change', () => {
            this.correctionHandler.requestCorrectionUpdate();
        });

        document.getElementById('targetHighFreqSlider').addEventListener('input', (e) => {
            // Update slider value display
            const value = e.target.value;
            const freq = Math.round(this.logSliderToValue(value, 1000, 20000));
            e.target.value = this.valueToLogSlider(freq, 1000, 20000);
            document.getElementById('targetHighFreqValue').value = freq;
            // Show spinner
            document.getElementById('loading-spinner-results').style.display = 'block';
            // Update markers and graph immediately, but don't recalculate PEQ parameters
            this.correctionHandler.updateFrequencyMarkers(true);
            // Hide spinner after graph update
            document.getElementById('loading-spinner-results').style.display = 'none';
        });

        document.getElementById('targetHighFreqSlider').addEventListener('change', () => {
            this.correctionHandler.requestCorrectionUpdate();
        });
        
        // Smoothing slider updates the graph immediately
        document.getElementById('smoothing').addEventListener('input', (e) => {
            document.getElementById('smoothingValue').value = parseFloat(e.target.value).toFixed(2);
            
            // Smoothing changes only affect the visual appearance of the graph
            this.updateResultsGraph();
            
            // Store the smoothing value
            const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
            if (measurement) {
                measurement.smoothing = parseFloat(e.target.value);
            }
        });
        
        document.getElementById('smoothing').addEventListener('change', () => {
            this.correctionHandler.requestCorrectionUpdate();
        });
        
        // Add event listeners for EQ settings
        document.querySelectorAll('input[name="eqType"]').forEach(radio => {
            radio.addEventListener('change', () => {
                this.correctionHandler.requestCorrectionUpdate();
            });
        });
        
        document.getElementById('eqBandCount').addEventListener('input', (e) => {
            document.getElementById('eqBandCountValue').value = e.target.value;
            this.updateResultsGraph();
        });
        
        document.getElementById('eqBandCount').addEventListener('change', () => {
            this.correctionHandler.requestCorrectionUpdate();
        });
        
        this.initializeCorrectionControls();

        document.getElementById('exportCSVBtn').addEventListener('click', () => this.exportCSV());
        document.getElementById('exportTxtBtn').addEventListener('click', () => this.exportTXT());
        
        // Edit actions
        document.getElementById('saveChangesBtn').addEventListener('click', () => this.saveChanges());
        document.getElementById('discardChangesBtn').addEventListener('click', () => this.discardChanges());

        // Confirmation dialog
        document.getElementById('confirmBtn').addEventListener('click', () => this.dialogController.handleConfirmation(true));
        document.getElementById('cancelBtn').addEventListener('click', () => this.dialogController.handleConfirmation(false));
        document.getElementById('doNotWarnAgain').addEventListener('change', (e) => {
            this.doNotWarnOnDelete = e.target.checked;
            dataStorage.setDoNotWarnSetting(this.doNotWarnOnDelete);
        });

        // Notification dialog
        document.getElementById('notificationOkBtn').addEventListener('click', () => this.dialogController.closeNotification());
    }

    handleMeasurementBack() {
        const dialog = Array.from(document.querySelectorAll('.dialog-overlay'))
            .filter(element => element.style.display !== 'none').at(-1);
        if (dialog) {
            dialog.querySelector('#cancelBtn, #notificationOkBtn, [data-dialog-dismiss]')?.click();
            return true;
        }
        const screen = document.getElementById(this.currentScreen);
        const back = screen?.querySelector('.back-btn, button[data-i18n="button:backSimple"], #speakerDistortionRunCancel');
        if (!back) return false;
        back.click();
        return true;
    }

    /**
     * Show a specific screen
     * @param {string} screenId - ID of the screen to show
     */
    showScreen(screenId) {
        if (this.currentScreen !== screenId && AUDIO_ACTIVE_SCREENS.has(this.currentScreen)
            && (this.currentScreen === 'vibrationSetupScreen' || !AUDIO_ACTIVE_SCREENS.has(screenId))) {
            this.cleanupAudioBeforeNavigation();
        }
        if (screenId === 'measurementConfigScreen') restoreBorrowedControls();

        // Show requested screen, hide others
        document.querySelectorAll('.screen').forEach(screen => {
            screen.style.display = screen.id === screenId ? 'block' : 'none';
        });
        
        this.currentScreen = screenId;

        const mainContent = document.querySelector('.main-content');
        // In the stacked mobile layout the active screen sits below the history.
        if (document.body.classList.contains('layout-mobile')) {
            mainContent?.scrollIntoView({ behavior: 'smooth' });
        } else if (mainContent && getComputedStyle(mainContent).overflowY === 'auto') {
            mainContent.scrollTop = 0;
        } else {
            window.scrollTo(0, 0);
        }
    }

    setConfigFormBusy(form, busy) {
        if (busy) {
            if (this.configControlDisabledStates.size > 0) return;
            for (const control of form.elements) {
                this.configControlDisabledStates.set(control, control.disabled);
                control.disabled = true;
            }
            return;
        }

        for (const [control, wasDisabled] of this.configControlDisabledStates) {
            control.disabled = wasDisabled;
        }
        this.configControlDisabledStates.clear();
    }
    
    /**
     * Clean up audio resources before navigation
     */
    cleanupAudioBeforeNavigation() {
        stopVibration();
        if (this.currentScreen === 'vibrationSetupScreen') return;
        if (measurementController.isRunningMeasurement || measurementController.activeSweepOperation) {
            measurementController.cancelMeasurement();
        } else {
            measurementController.cleanup();
        }

        this.resetNoiseToggleButton();
    }

    resetNoiseToggleButton() {
        const button = document.getElementById('noiseToggleBtn');
        if (button) {
            button.textContent = i18n.t('button:playbackTestSignal') ||
                'Playback test signal for checking volume';
        }
    }

    /**
     * Update the measurement list in the left pane
     */
    updateMeasurementList() {
        return this.measurementDisplay.updateMeasurementList();
    }
    
    /**
     * Select a measurement and display its details
     * @param {string} id - Measurement ID to select
     * @returns {boolean} Whether the selection was successful
     */
    async selectMeasurement(id) {
        if (!await confirmSpeakerDistortionLeave()) return false;
        return this.measurementDisplay.selectMeasurement(id);
    }

    /** Shows a finished distortion or vibration run before it is saved. */
    showSpeakerDistortionResult(record) {
        this.unsavedSpeakerResult = record;
        this.selectedMeasurementId = null;
        this.measurementDisplay.updateSelectedMeasurementHighlight();
        this.showScreen('resultsDisplayScreen');
        document.getElementById('noMeasurementMessage').style.display = 'none';
        document.getElementById('measurementResults').style.display = 'block';
        const tab = measurementKind(record);
        if (this.analysisController.activeTab === tab) this.analysisController.refresh();
        else this.analysisController.selectTab(tab);
    }

    /** Renames the shown acoustic measurement; during point edits the name is kept with those edits. */
    initializeResultNameInput() {
        const input = document.getElementById('resultName');
        input.addEventListener('change', async () => {
            const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
            if (!measurement || measurementKind(measurement) !== 'frequency') return;
            const name = input.value.trim() || uiText('label:untitled');
            input.value = name;
            if (this.hasUnsavedChanges) {
                measurement.name = name;
            } else if (!await dataStorage.updateMeasurement(measurement.id, { name })) {
                input.value = measurement.name;
                this.showNotification(i18n.t('message:saveFailed') ||
                    'The measurement could not be saved. Check available storage and try again.', 'error');
                return;
            }
            this.measurementDisplay.showResultTitle({ ...measurement, name });
        });
    }

    initializeSpeakerDistortionResultBar() {
        const nameInput = document.getElementById('speakerDistortionResultName');
        const save = document.getElementById('speakerDistortionResultSave');
        nameInput.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.repeat && !save.hidden) save.click(); });
        save.addEventListener('click', async () => {
            try {
                const id = await saveUnsavedResult(nameInput.value);
                await this.measurementDisplay.selectMeasurement(id);
            } catch (error) {
                console.error('Could not save the measurement:', error);
                this.showNotification(uiText('error:speakerDistortionSaveFailed'), 'error');
            }
        });
        nameInput.addEventListener('change', async () => {
            const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
            const kind = measurementKind(measurement);
            if (kind === 'frequency') return;
            const name = nameInput.value.trim() || uiText('label:untitled');
            if (name === measurement.name) {
                nameInput.value = name;
                return;
            }
            const rename = () => dataStorage.updateMeasurement(measurement.id, { name });
            const operation = kind === 'vibration' ? { completion: rename() }
                : startSpeakerResultOperation('rename', measurement, rename);
            if (!operation) {
                nameInput.value = measurement.name;
                this.showNotification(uiText('message:speakerDistortionWaitForUpdate'));
                return;
            }
            this.analysisController.refresh();
            try {
                if (!await operation.completion) {
                    throw new Error('The renamed measurement was not written to storage.');
                }
            } catch (error) {
                console.error('Could not rename the measurement:', error);
                this.showNotification(uiText('error:speakerDistortionSaveFailed'), 'error');
            } finally {
                if (this.selectedMeasurementId === measurement.id) {
                    nameInput.value = dataStorage.getMeasurementById(measurement.id)?.name ?? measurement.name;
                }
                this.analysisController.refresh();
            }
        });
    }

    /** `button:excludeRattle` of the Distortion Diagnosis tab: refit in the Distortion tab. */
    excludeRattle(measurement, hz) {
        this.analysisController.selectTab('distortion');
        return this.analysisController.speakerPanel?.excludeRattle(measurement, hz);
    }

    /**
     * Update the results graph based on current settings
     * @param {number|string} [pointIndex] - Optional specific point index to display, or 'all' for average
     * @param {boolean} [skipPEQUpdate=false] - If true, don't recalculate PEQ parameters
     */
    updateResultsGraph(pointIndex, skipPEQUpdate = false) {
        return this.analysisController?.refresh();
    }

    /** Keeps the edited result selected until the user confirms discarding the changes. */
    confirmDiscardBeforeNewMeasurement(continueToMeasurement) {
        if (!this.hasUnsavedChanges) return false;
        this.dialogController.showConfirmation(
            i18n.t('confirm:discardChanges') || 'You have unsaved changes. Discard changes and continue?',
            false
        );
        this.pendingAction = () => {
            this.discardChanges();
            continueToMeasurement();
        };
        return true;
    }

    /** Starts a new frequency-response measurement. */
    async startNewMeasurement() {
        if (this.confirmDiscardBeforeNewMeasurement(() => this.startNewMeasurement())) return;

        const noiseChannelMode = document.getElementById('noiseChannelMode');
        const autoNoiseChannelMode = noiseChannelMode?.querySelector('input[value="auto"]');
        if (autoNoiseChannelMode) autoNoiseChannelMode.checked = true;
        const calibrationAssignMode = document.getElementById('calibrationAssignMode');
        if (calibrationAssignMode) calibrationAssignMode.value = 'common';
        const perChannelCalibrationRows = document.getElementById('perChannelCalibrationRows');
        if (perChannelCalibrationRows) {
            perChannelCalibrationRows.replaceChildren();
            perChannelCalibrationRows.hidden = true;
        }
        const commonCalibration = document.getElementById('interfaceCalibration');
        if (commonCalibration) commonCalibration.hidden = false;
        measurementController.stopChannelRotation();

        const sourceScreen = this.currentScreen;
        try {
            // Initialize audio context on first user gesture.
            await window.app.initializeAudio();
            await window.app.populateAudioDevices();
            if (this.currentScreen !== sourceScreen) return;

            // Proceed with measurement setup by preparing the config screen
            this.prepareConfigScreen();
            window.app.selectSavedAudioDevices();
        } catch (error) {
            console.error('Could not start new measurement due to audio initialization failure:', error);
            this.showAudioInitError(error);
        }
    }

    showAudioInitError(error) {
        const microphonePermission = isAndroidHost() && (error?.code === 'permission-denied' || error?.code === 'permission-required');
        const message = microphonePermission
            ? i18n.t('error:androidMicrophonePermission') || 'This measurement needs microphone access. Allow EffeTune to use the microphone in Android settings, then try again.'
            : i18n.t('error:audioInitFailed') || 'The audio devices could not be prepared. Check browser permissions and try again.';
        this.showNotification(message, 'error');
    }

    async copyChannelPEQToClipboard() {
        const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
        if (!hasDesignableChannelResponses(measurement)) {
            this.showNotification(
                i18n.t('error:noPEQSettings') || 'No PEQ settings available for this measurement',
                'error'
            );
            return false;
        }

        try {
            const settings = this.correctionHandler.getTargetSettings();
            const perChannel = [];
            for (const channel of measurement.outputChannels) {
                const response = measurement.channelResponses.find(entry => entry.channel === channel);
                perChannel.push({
                    channel,
                    peqParams: await this.correctionHandler.calculatePEQParametersForResponse(
                        response.averageFrequencyResponse, settings, measurement, channel
                    )
                });
            }
            await copyPerChannelPEQClipboardPayload(
                perChannel,
                parseInt(document.getElementById('eqBandCount').value),
                copyTextToClipboard
            );
            this.showNotification(i18n.t('message:channelPeqCopied') ||
                'Channel PEQ settings copied to the clipboard.');
            return true;
        } catch (error) {
            console.error('Could not copy channel PEQ settings:', error);
            this.showNotification(i18n.t('error:clipboardWriteFailed') ||
                'The PEQ settings could not be copied. Check clipboard access and try again.', 'error');
            return false;
        }
    }

    /**
     * Prepare the measurement configuration screen
     */
    prepareConfigScreen() {
        // Clear previous values
        document.getElementById('measurementName').value = '';

        const calibrationSelect = document.getElementById('interfaceCalibration');
        const calibrationHelp = document.getElementById('interfaceCalibrationHelp');
        const noCalibrationOption = document.createElement('option');
        noCalibrationOption.value = '';
        noCalibrationOption.textContent = i18n.t('option:noInterfaceCalibration') ||
            'None (uncalibrated)';
        calibrationSelect.replaceChildren(noCalibrationOption);

        let candidateCount = 0;
        if (dataStorage.irPersistenceAvailable !== false) {
            for (const measurement of dataStorage.getAllMeasurements()) {
                if (measurement.interfaceCalibration !== undefined ||
                    measurement.interfaceCalibrations !== undefined ||
                    measurement.effectPipeline !== undefined ||
                    typeof measurement.id !== 'string' ||
                    !Number.isFinite(measurement.sampleRate) ||
                    !Array.isArray(measurement.points)) {
                    continue;
                }
                for (const candidate of collectCalibrationIrCandidates(measurement)) {
                    const point = measurement.points[candidate.pointIndex];
                    const option = document.createElement('option');
                    option.value = JSON.stringify(candidate.channel === null
                        ? [measurement.id, candidate.pointId]
                        : [measurement.id, candidate.pointId, candidate.channel]);
                    const timestamp = new Date(measurement.timestamp);
                    const date = Number.isFinite(timestamp.getTime())
                        ? timestamp.toLocaleDateString()
                        : '';
                    const sampleRate = `${measurement.sampleRate / 1000} kHz`;
                    option.textContent = i18n.t('option:interfaceCalibrationPoint', {
                        measurement: measurement.name,
                        point: `${point.name || `Point ${candidate.pointIndex + 1}`}${
                            candidate.channel === null ? '' : ` (${channelDisplayLabel(candidate.channel)})`
                        }`,
                        date,
                        sampleRate
                    }) || `${measurement.name} — ${point.name || `Point ${pointIndex + 1}`} (${date}, ${sampleRate})`;
                    calibrationSelect.appendChild(option);
                    candidateCount += 1;
                }
            }
        }

        calibrationSelect.disabled = candidateCount === 0;
        // Every new measurement starts without the effect pipeline so a corrected
        // response is never measured by leftover selection.
        const effectPipeline = document.getElementById('effectPipeline');
        if (effectPipeline) effectPipeline.value = 'none';
        this.syncEffectPipelineControls();
        globalThis.window?.app?.syncMultichannelControls?.();
        if (dataStorage.irPersistenceAvailable === false) {
            calibrationHelp.textContent = i18n.t('help:interfaceCalibrationUnavailable') ||
                'Audio interface calibration is unavailable because impulse responses cannot be saved in this browser.';
        } else if (candidateCount === 0) {
            calibrationHelp.textContent = i18n.t('help:noInterfaceCalibrationCandidates') ||
                'Save an uncalibrated measurement point with an impulse response before using audio interface calibration.';
        } else {
            calibrationHelp.textContent = i18n.t('help:interfaceCalibration') ||
                'Use a saved loopback measurement to remove the audio interface response. Keep the same interface, input/output channels, sampling rate, and input/output gains, and do not change the gains after the calibration measurement.';
        }
        
        // Show the configuration screen
        this.showScreen('measurementConfigScreen');

        // Set focus on the measurement name field
        document.getElementById('measurementName').focus();
    }

    /**
     * Offer the effect pipeline handed over by the main app and, while it is selected,
     * lock the sampling frequency and output device channels to the pipeline's values.
     */
    syncEffectPipelineControls() {
        const select = document.getElementById('effectPipeline');
        if (!select) return;
        const snapshot = measurementController.pipelineHandoff?.snapshot;
        const available = Boolean(snapshot);
        const currentOption = select.querySelector('option[value="current"]');
        currentOption.hidden = !available;
        currentOption.disabled = !available;
        if (!available) select.value = 'none';
        select.disabled = !available;
        const active = select.value === 'current';
        setTranslatedText(document.getElementById('effectPipelineHelp'), available ? 'help:effectPipeline'
            : 'help:effectPipelineUnavailable');
        // Hosted nodes are passed through: all with the Standard driver (plan 1.3), or the
        // ones the offline engine cannot use (H-23).
        const pluginHostNotice = document.getElementById('effectPipelineVst3Notice');
        const pluginHostNoticeKey = measurementController.pipelineHandoff?.vst3Skipped
            ? 'help:effectPipelineVst3NotIncluded'
            : snapshot?.pluginHostSomeSkipped ? 'help:effectPipelineVst3SomeSkipped' : null;
        if (pluginHostNotice) {
            pluginHostNotice.hidden = !(active && pluginHostNoticeKey);
            if (pluginHostNoticeKey) setTranslatedText(pluginHostNotice, pluginHostNoticeKey);
        }
        setTranslatedText(document.getElementById('outputChannelLabel'),
            active ? 'label:pipelineInputChannel' : 'label:outputChannel');
        setTranslatedText(document.getElementById('outputChannelHelp'),
            active ? 'help:pipelineInputChannel' : 'help:outputChannel');

        const sampleRate = document.getElementById('sampleRate');
        const channelCount = document.getElementById('outputChannelCount');
        let values = null;
        if (active) {
            this.effectPipelineRestoreValues ??= {
                sampleRate: sampleRate.value,
                outputChannelCount: Number(channelCount.value)
            };
            values = [String(snapshot.sampleRate),
                String(SUPPORTED_OUTPUT_CHANNEL_COUNTS.find(count => count >= snapshot.channelCount))];
        } else if (this.effectPipelineRestoreValues) {
            const restore = this.effectPipelineRestoreValues;
            this.effectPipelineRestoreValues = null;
            values = [restore.sampleRate, String(restore.outputChannelCount)];
        }
        sampleRate.disabled = active;
        channelCount.disabled = active;
        if (!values) return;
        // The existing change handlers refresh dependent controls and saved settings.
        [[sampleRate, values[0]], [channelCount, values[1]]].forEach(([control, value]) => {
            if (control.value === value) return;
            control.value = value;
            control.dispatchEvent(new Event('change'));
        });
    }

    /**
     * Handle the import button click
     * @param {Event} event - Change event from the file input
     */
    async handleImport(event) {
        const file = event.target.files[0];
        if (!file) return;
        event.target.value = '';

        if (/\.wav$/i.test(file.name) || file.type === 'audio/wav' || file.type === 'audio/x-wav') {
            return this.importImpulseResponseFile(file);
        }

        try {
            return await this.importMeasurementText(await file.text());
        } catch (error) {
            console.error('Error reading measurement import file:', error);
            this.showNotification(
                i18n.t('error:measurementImportFailed') ||
                    'The measurement file could not be opened. Choose a valid measurement JSON file.',
                'error'
            );
            return null;
        }
    }

    async importImpulseResponseFile(file) {
        try {
            const measurementId = await importImpulseResponseWav(file, dataStorage);
            this.updateMeasurementList();
            await this.selectMeasurement(measurementId);
            return measurementId;
        } catch (error) {
            console.error('Error importing impulse response WAV:', error);
            if (error instanceof MeasurementImportError && error.kind === 'storage') {
                this.showNotification(i18n.t('message:saveFailed') ||
                    'The measurement could not be saved. Check available storage and try again.', 'error');
            } else if (error instanceof MeasurementImportError && error.kind === 'size') {
                this.showNotification(i18n.t('error:impulseResponseImportTooLarge') ||
                    'The impulse-response WAV file is too large. Select a shorter or smaller impulse response.',
                    'error');
            } else {
                this.showNotification(
                    i18n.t('error:impulseResponseImportFailed') ||
                        'The WAV file could not be imported. Choose a valid impulse-response WAV file with 1 to 16 channels.',
                    'error'
                );
            }
            return null;
        }
    }

    async importMeasurementText(jsonString) {
        try {
            const measurementId = await dataStorage.importMeasurementFromJSON(jsonString);
            if (!measurementId) {
                this.showNotification(
                    i18n.t('error:measurementImportFailed') ||
                        'The measurement file is not valid. Choose a measurement JSON file exported by EffeTune.',
                    'error'
                );
                return null;
            }
            this.updateMeasurementList();
            await this.selectMeasurement(measurementId);
            return measurementId;
        } catch (error) {
            console.error('Error importing measurement:', error);
            if (error instanceof MeasurementImportError && error.kind === 'storage') {
                this.showNotification(i18n.t('message:saveFailed') ||
                    'The measurement could not be saved. Check available storage and try again.', 'error');
            } else {
                this.showNotification(
                    i18n.t('error:measurementImportFailed') ||
                        'The measurement file is not valid. Choose a measurement JSON file exported by EffeTune.',
                    'error'
                );
            }
            return null;
        }
    }

    /**
     * Export current PEQ settings as CSV
     */
    exportCSV() {
        const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
        if (!measurement || !measurement.peqParameters) return;
        
        const csvContent = dataStorage.exportPEQtoCSV(measurement.peqParameters);
        const filename = `${measurement.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_peq_${new Date().toISOString().split('T')[0]}.csv`;
        
        this.downloadFile(csvContent, filename, 'text/csv');
    }
    
    /**
     * Export current PEQ settings as txt format text file
     */
    exportTXT() {
        const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
        if (!measurement || !measurement.peqParameters) return;
        
        const txtContent = dataStorage.exportPEQtoTXT(measurement.peqParameters);
        const filename = `${measurement.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_peq_${new Date().toISOString().split('T')[0]}.txt`;
        
        this.downloadFile(txtContent, filename, 'text/plain');
    }

    /**
     * Helper to download a file
     * @param {string} content - File content
     * @param {string} filename - File name
     * @param {string} contentType - Content type
     */
    downloadFile(content, filename, contentType) {
        const blob = new Blob([content], { type: contentType });
        const url = URL.createObjectURL(blob);
        
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        
        document.body.appendChild(a);
        a.click();
        
        setTimeout(() => {
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
        }, 100);
    }

    /**
     * Show a notification message to the user
     * @param {string} message - The message to display
     * @param {string} type - The type of notification (info, error, etc.)
     */
    showNotification(message, type = 'info') {
        this.dialogController.showNotification(message);
    }

    /**
     * Save changes to a measurement
     */
    async saveChanges() {
        const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
        if (!measurement) return;
        
        // Save changes to storage
        const saved = await dataStorage.updateMeasurement(this.selectedMeasurementId, measurement);
        if (!saved) {
            this.showNotification(i18n.t('message:saveFailed') ||
                'The measurement could not be saved. Check available storage and try again.', 'error');
            return;
        }
        
        // Update state
        this.hasUnsavedChanges = false;
        document.getElementById('editActions').style.display = 'none';
    }

    /**
     * Restore the selected measurement without touching the DOM.
     */
    rollbackMeasurementChanges() {
        const measurement = dataStorage.getMeasurementById(this.selectedMeasurementId);
        ++this.measurementStateGeneration;
        if (measurement?._editSnapshot) {
            const snapshot = measurement._editSnapshot;
            for (const key of Object.keys(measurement)) delete measurement[key];
            Object.assign(measurement, structuredClone(snapshot));
        }
        this.hasUnsavedChanges = false;
    }

    /**
     * Discard changes to a measurement
     */
    discardChanges() {
        this.rollbackMeasurementChanges();
        document.getElementById('loading-spinner-results').style.display = 'none';
        // Reload the measurement from storage
        this.measurementDisplay.displayMeasurementDetails(this.selectedMeasurementId);
        
        // Update state
        document.getElementById('editActions').style.display = 'none';
    }
}

// Create and export singleton instance
const uiManager = new UIManager();
export default uiManager;
