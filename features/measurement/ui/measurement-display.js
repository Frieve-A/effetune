import { updateRangeFill } from '../../../js/ui/range-fill.js';
import { holdAndroidScreenOn } from '../../../js/android/bridge.js';
/**
 * Handles measurement display and management
 */

import dataStorage from '../dataStorage.js';
import i18n from '../i18n.js';
import { absoluteOnsetMilliseconds, detectInvertedChannels } from '../channel-alignment.js';
import { channelDisplayLabel, INDIVIDUAL_CHANNELS, selectionFromConfig } from '../audio-utils/channel-selection.js';
import {
    collectPointIrKeyIds,
    collectStoredIrKeyIds,
    isMultiChannelMeasurement,
    measurementKind,
    recalculateAverages,
    resolveResponseSweepBand
} from '../measurement-model.js';
import { defaultLength } from '../distortion-diagnosis.js';
import { DISTORTION_FRAME, measuredDistortionCurve } from '../speaker-distortion-chart.js';
import { formatMeasuredAt } from '../speaker-distortion-figures.js';

/**
 * History preview of a speaker distortion measurement: the uncorrected curve of the Distortion
 * Diagnosis chart in 1/3-octave bands, averaged in dB over the channels that show the band
 * (as the frequency response preview averages its channels).
 */
function distortionPreviewCurve(model) {
    const curves = model.channels.map(entry =>
        measuredDistortionCurve(entry, defaultLength(model, entry), model.bands, 'third'));
    return curves[0].map(([frequency], k) => {
        let sum = 0;
        let count = 0;
        for (const curve of curves) {
            if (curve[k][1] === null) continue;
            sum += curve[k][1];
            count++;
        }
        return [frequency, count ? sum / count : null];
    });
}

export function hasDesignableChannelResponses(measurement) {
    if (!isMultiChannelMeasurement(measurement) ||
        !Array.isArray(measurement.points) || measurement.points.length === 0 ||
        !Array.isArray(measurement.channelResponses)) return false;
    return measurement.outputChannels.every(channel => {
        const response = measurement.channelResponses.find(entry => entry?.channel === channel);
        return Array.isArray(response?.averageFrequencyResponse) &&
            response.averageFrequencyResponse.length > 0;
    });
}

class MeasurementDisplay {
    constructor(uiManager) {
        this.uiManager = uiManager;
        this.selectedPointIndex = 'all';
        this.selectedChannel = 'all';
    }

    /**
     * Update the measurement list in the left pane
     */
    updateMeasurementList() {
        const listElement = document.getElementById('measurementList');
        listElement.innerHTML = '';
        
        // Get fresh data from storage
        const measurements = dataStorage.getAllMeasurements();
        const dateLabels = new Map();
        
        // No duplication logic - directly display what's in the database
        measurements.forEach(measurement => {
            const li = document.createElement('li');
            li.className = 'measurement-item';
            li.setAttribute('data-id', measurement.id); // Always set data-id attribute

            if (measurement.id === this.uiManager.selectedMeasurementId) {
                li.classList.add('selected');
            }

            const header = document.createElement('div');
            header.className = 'measurement-item-header';
            
            const nameSpan = document.createElement('span');
            nameSpan.className = 'measurement-item-name';
            nameSpan.textContent = measurement.name;
            // A name cut off with an ellipsis shows in full as a tooltip.
            nameSpan.addEventListener('mouseenter', () => {
                nameSpan.title = nameSpan.scrollWidth > nameSpan.clientWidth ? measurement.name : '';
            });
            
            const dateSpan = document.createElement('span');
            dateSpan.className = 'measurement-item-date';
            const date = new Date(measurement.timestamp);
            
            dateSpan.textContent = `${date.toLocaleDateString()} ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
            dateLabels.set(measurement.id, dateSpan);
            
            const controls = document.createElement('div');
            controls.className = 'measurement-item-controls';
            
            const exportBtn = document.createElement('button');
            exportBtn.className = 'icon-btn save-button';
            exportBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="M15.2 3.5a2 2 0 0 1 1.4.6l3.3 3.3a2 2 0 0 1 .6 1.4V18.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2z"/><path d="M16.5 20.5v-6a1 1 0 0 0-1-1h-7a1 1 0 0 0-1 1v6"/><path d="M8 3.5v3.2a1 1 0 0 0 1 1h5"/></svg>';
            exportBtn.title = 'Export measurement';
            exportBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.exportMeasurement(measurement.id);
            });
            
            const deleteBtn = document.createElement('button');
            deleteBtn.className = 'icon-btn delete-button';
            deleteBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>';
            deleteBtn.title = 'Delete measurement';
            deleteBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.confirmDeleteMeasurement(measurement.id);
            });
            
            controls.appendChild(exportBtn);
            controls.appendChild(deleteBtn);
            
            header.appendChild(nameSpan);
            const kind = measurementKind(measurement);
            const badgeText = kind === 'vibration' ? ['title:vibration', 'Vibration']
                : kind === 'distortion' ? ['label:speakerDistortionBadge', 'Distortion']
                : measurement.effectPipeline ? ['label:effectPipelineBadge', 'Pipeline'] : null;
            if (badgeText) {
                const [key, fallback] = badgeText;
                const badge = document.createElement('span');
                badge.className = 'measurement-item-badge';
                badge.dataset.i18n = key;
                badge.textContent = i18n.t(key) || fallback;
                header.appendChild(badge);
            }
            header.appendChild(controls);
            
            const previewGraph = document.createElement('div');
            previewGraph.className = 'measurement-item-preview';
            
            li.appendChild(header);
            li.appendChild(dateSpan);
            if (kind !== 'vibration') li.appendChild(previewGraph);
            
            li.addEventListener('click', () => {
                this.uiManager.selectMeasurement(measurement.id);
            });
            
            listElement.appendChild(li);
            
            // Draw preview graph if data is available
            if (kind === 'distortion') {
                this.uiManager.graphRenderer.drawPreviewGraph(previewGraph,
                    distortionPreviewCurve(measurement.speakerModel), DISTORTION_FRAME);
            } else if (kind === 'frequency' && measurement.averageFrequencyResponse) {
                this.uiManager.graphRenderer.drawPreviewGraph(previewGraph, measurement.averageFrequencyResponse);
            }
        });
        
        // After updating the list, make sure the selected item has the selected class
        this.updateSelectedMeasurementHighlight();
        return this.updateMeasurementSizes(measurements, dateLabels);
    }
    
    /**
     * Update the UI highlighting for the selected measurement
     */
    updateSelectedMeasurementHighlight() {
        // First remove selected class from all items
        const allItems = document.querySelectorAll('.measurement-item');
        allItems.forEach(item => {
            item.classList.remove('selected');
        });

        if (!this.uiManager.selectedMeasurementId) return;

        // Then add it to the correct item
        const selectedItems = document.querySelectorAll(`.measurement-item[data-id="${this.uiManager.selectedMeasurementId}"]`);
        selectedItems.forEach(item => {
            item.classList.add('selected');
        });
    }

    async updateMeasurementSizes(measurements, dateLabels) {
        this.measurementSizeRequest = dateLabels;
        const usage = document.getElementById('measurementStorageUsage');
        const storageNotice = document.getElementById('impulseResponseStorageNotice');
        if (storageNotice) storageNotice.hidden = dataStorage.irPersistenceAvailable !== false;
        if (usage) usage.textContent = '';
        try {
            const sizes = await dataStorage.getMeasurementStorageSizes(measurements);
            if (this.measurementSizeRequest !== dateLabels) return;
            let totalBytes = 0;
            for (const [id, bytes] of sizes) {
                totalBytes += bytes;
                dateLabels.get(id).textContent += bytes < 1024 * 1024
                    ? ` (${(bytes / 1024).toFixed(1)} KB)`
                    : ` (${(bytes / (1024 * 1024)).toFixed(1)} MB)`;
            }
            const megabytes = totalBytes / (1024 * 1024);
            if (usage) usage.textContent = i18n.t('message:measurementStorageUsage', {
                megabytes: megabytes.toFixed(megabytes >= 10 ? 0 : 1)
            });
        } catch (error) {
            console.error('Could not estimate measurement storage sizes:', error);
        }
    }

    /**
     * Select a measurement and display its details
     * @param {string} id - Measurement ID to select
     * @param {object} [options] - Whether to open the results screen
     * @returns {boolean} Whether the selection was successful
     */
    async selectMeasurement(id, { showResults = true } = {}) {
        // Check for unsaved changes
        if (this.uiManager.hasUnsavedChanges) {
            this.uiManager.dialogController.showConfirmation(
                i18n.t('confirm:discardChanges') || 'You have unsaved changes. Discard changes and continue?',
                false
            );
            this.uiManager.pendingAction = () => {
                this.uiManager.rollbackMeasurementChanges();
                this.selectMeasurement(id, { showResults });
            };
            return false;
        }
        
        // Update selected item
        this.uiManager.selectedMeasurementId = id;
        
        // Update UI to highlight the selected measurement
        this.updateSelectedMeasurementHighlight();
        
        if (showResults) this.uiManager.showScreen('resultsDisplayScreen');
        
        this.displayMeasurementDetails(id);
        
        // Clear unsaved changes flags
        this.uiManager.hasUnsavedChanges = false;
        
        return true;
    }

    /** Restores the saved result view or the empty state after the displayed result is removed. */
    async selectLatestMeasurement(options) {
        const latest = dataStorage.getLatestMeasurement();
        if (latest) return this.selectMeasurement(latest.id, options);
        this.uiManager.selectedMeasurementId = null;
        document.getElementById('noMeasurementMessage').style.display = 'block';
        document.getElementById('measurementResults').style.display = 'none';
        this.uiManager.updateResultsGraph();
    }

    /**
     * Display measurement details in the results screen
     * @param {string} id - Measurement ID to display
     * @param {boolean} [skipGraphUpdate=false] - Whether to skip graph update (for async loading)
     */
    displayMeasurementDetails(id, skipGraphUpdate = false) {
        const measurement = dataStorage.getMeasurementById(id);
        if (!measurement) {
            return;
        }
        
        // Reset UI
        document.getElementById('noMeasurementMessage').style.display = 'none';
        document.getElementById('measurementResults').style.display = 'block';
        document.getElementById('editActions').style.display = 'none';
        if (measurementKind(measurement) !== 'frequency') {
            this.uiManager.updateResultsGraph();
            return;
        }
        
        // Update title
        this.showResultTitle(measurement);
        document.getElementById('resultName').value = measurement.name;

        // Format details
        this.renderMeasurementDetailRows(this.buildMeasurementDetailRows(measurement));

        // Display measurement points
        this.displayMeasurementPoints(measurement);

        // Load global PEQ settings if available
        const peqSettings = dataStorage.loadPEQSettings();

        // Determine values to use, prioritizing global settings over measurement-specific ones
        let lowFreq = (peqSettings && peqSettings.lowFreq) ?
            this.uiManager.correctionHandler.logSliderToValue(peqSettings.lowFreq, 20, 1000) :
            (measurement.correctionLowFreq || 80);

        let highFreq = (peqSettings && peqSettings.highFreq) ?
            this.uiManager.correctionHandler.logSliderToValue(peqSettings.highFreq, 1000, 20000) :
            (measurement.correctionHighFreq || 20000);

        let smoothing = (peqSettings && peqSettings.smoothing) ?
            parseFloat(peqSettings.smoothing) :
            (measurement.smoothing || 0.3);

        let eqBandCount = (peqSettings && peqSettings.eqBandCount) ?
            parseInt(peqSettings.eqBandCount) :
            (measurement.eqBandCount || 5);

        // Ensure smoothing value stays within the valid range
        smoothing = Math.max(0.01, Math.min(1.00, smoothing));

        // Set PEQ control values
        lowFreq = Math.round(Math.max(20, Math.min(1000, lowFreq)));
        highFreq = Math.round(Math.max(1000, Math.min(20000, highFreq)));
        document.getElementById('targetLowFreqSlider').value =
            this.uiManager.correctionHandler.valueToLogSlider(lowFreq, 20, 1000);
        document.getElementById('targetLowFreqValue').value = Math.round(lowFreq);

        document.getElementById('targetHighFreqSlider').value =
            this.uiManager.correctionHandler.valueToLogSlider(highFreq, 1000, 20000);
        document.getElementById('targetHighFreqValue').value = Math.round(highFreq);

        document.getElementById('smoothing').value = smoothing;
        document.getElementById('smoothingValue').value = smoothing.toFixed(2);

        document.getElementById('eqBandCount').value = eqBandCount;
        document.getElementById('eqBandCountValue').value = eqBandCount;
        for (const id of ['targetLowFreqValue', 'targetHighFreqValue', 'smoothingValue', 'eqBandCountValue']) {
            const input = document.getElementById(id);
            if (input.applied) input.applied.value = Number(input.value);
            updateRangeFill(input.slider);
        }

        this.updateChannelFilter(measurement);
        this.uiManager.correctionHandler.syncCorrectionAvailability(measurement);
        this.preparePanelPolarity(measurement);

        // Loading a measurement resets the Frequency target independently of the active analysis tab.
        this.selectedPointIndex = 'all';
        this.uiManager.updateResultsGraph();

        // Update frequency markers
        this.uiManager.correctionHandler.updateFrequencyMarkers();

        // If not skipGraphUpdate, calculate and draw initial correction
        if (!skipGraphUpdate) {
            this.uiManager.correctionHandler.requestCorrectionUpdate();
        }
    }

    /** Result heading "{name} — {date time}", as on the speaker distortion result. */
    showResultTitle(measurement) {
        const measuredAt = new Date(measurement.timestamp);
        document.getElementById('resultTitle').textContent = Number.isNaN(measuredAt.getTime())
            ? measurement.name
            : `${measurement.name} — ${formatMeasuredAt(measuredAt, document.documentElement?.lang || 'en')}`;
    }

    /**
     * Build the label/value rows shown in the measurement details table
     * @param {Object} measurement - Measurement record
     * @returns {Array<[string, string]>} Detail rows
     */
    buildMeasurementDetailRows(measurement) {
        const dateTime = new Date(measurement.timestamp);
        const dateString = dateTime.toLocaleDateString();
        const timeString = dateTime.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        
        // Prepare channel information
        const inputChannelText = this.formatChannelInfo(measurement.inputChannel);
        const outputChannelText = this.formatOutputChannelInfo(
            measurement.outputChannel,
            measurement.outputChannels
        );
        
        // Prepare max signal level information
        const maxSignalLevel = measurement.maxSignalLevel !== undefined 
            ? `${measurement.maxSignalLevel.toFixed(1)} dB` 
            : 'Not recorded';
        
        const details = [
            ['Measurement Date', `${dateString} ${timeString}`],
            ['Input Device', measurement.audioInput || 'Not recorded'],
            ['Input Channel', inputChannelText],
            ['Output Device', measurement.audioOutput || 'Not recorded'],
            ['Output Channel', outputChannelText],
            ['Sampling Frequency', measurement.sampleRate
                ? `${(measurement.sampleRate / 1000).toFixed(1)} kHz` : '48 kHz'],
            ['Sweep Length', `${Number(measurement.sweepLength).toLocaleString()} samples`],
            ['Synchronous Averaging', `${measurement.averaging} times`],
            ['Max Signal Level', maxSignalLevel],
            ['Measurement Points', String(measurement.points.length)]
        ];
        const sweepBandLabel = i18n.t('label:sweepBandMode') || 'Sweep Bandwidth:';
        const band = resolveResponseSweepBand(measurement);
        const mode = measurement.sweepBand?.mode || (band.bandLimited ? 'common' : 'off');
        const modeLabel = mode === 'perChannel'
            ? i18n.t('option:sweepBandPerChannel') || 'Per Channel'
            : mode === 'off' ? i18n.t('option:sweepBandOff') || 'Off'
                : i18n.t('option:sweepBandCommon') || 'Same for All Channels';
        const formatBand = range => `${Number(range.minFreq.toFixed(2)).toLocaleString()}–${Number(range.maxFreq.toFixed(2)).toLocaleString()} Hz`;
        details.push([sweepBandLabel, mode === 'perChannel' ? modeLabel : `${modeLabel} (${formatBand(band)})`]);
        if (mode === 'perChannel') {
            const selectedChannels = selectionFromConfig(measurement);
            const channels = selectedChannels.includes('all')
                ? INDIVIDUAL_CHANNELS.slice(0, measurement.outputChannelCount || 2) : selectedChannels;
            for (const channel of channels) {
                details.push([
                    `${sweepBandLabel} ${channelDisplayLabel(channel)}`,
                    formatBand(resolveResponseSweepBand(measurement, channel))
                ]);
            }
        }
        if (measurement.interfaceCalibration) {
            details.push([
                i18n.t('label:appliedInterfaceCalibration') ||
                    'Audio Interface Calibration',
                `${measurement.interfaceCalibration.sourceMeasurementName} — ` +
                    measurement.interfaceCalibration.sourcePointName
            ]);
        }
        if (Array.isArray(measurement.interfaceCalibrations)) {
            for (const calibration of measurement.interfaceCalibrations) {
                details.push([
                    `${i18n.t('label:appliedInterfaceCalibration') || 'Audio Interface Calibration'} (${channelDisplayLabel(calibration.channel)})`,
                    `${calibration.sourceMeasurementName} — ${calibration.sourcePointName}`
                ]);
            }
        }
        const pluginNames = measurement.effectPipeline?.pluginNames;
        details.push([
            i18n.t('label:appliedEffectPipeline') || 'Effect Pipeline',
            !measurement.effectPipeline
                ? i18n.t('status:effectPipelineNotApplied') || 'Not applied'
                : pluginNames.length
                    ? i18n.t('status:effectPipelineAppliedPlugins', { plugins: pluginNames.join(', ') }) ||
                        `Applied (${pluginNames.join(', ')})`
                    : i18n.t('status:effectPipelineApplied') || 'Applied'
        ]);
        details.push(...this.buildOnsetDetailRows(measurement));
        return details;
    }

    /**
     * Render label/value rows into the measurement details table
     * @param {Array<[string, string]>} rows - Detail rows
     */
    renderMeasurementDetailRows(rows) {
        const detailsElement = document.getElementById('measurementDetails');
        if (!detailsElement) return;
        detailsElement.replaceChildren();
        for (const [label, value] of rows) {
            const row = document.createElement('tr');
            const heading = document.createElement('th');
            const cell = document.createElement('td');
            heading.textContent = label;
            cell.textContent = value;
            row.append(heading, cell);
            detailsElement.appendChild(row);
        }
    }
        
    /**
     * Build the onset rows of the measurement details table
     * @param {Object} measurement - Measurement record
     * @returns {Array<[string, string]>} Onset rows, one per point that has one
     */
    buildOnsetDetailRows(measurement) {
        const label = i18n.t('label:onset') || 'Onset';
        const earliestLabel = i18n.t('label:onsetEarliest') || 'earliest';
        const rows = [];
        (measurement.points || []).forEach((point, index) => {
            const stored = Array.isArray(point.channels)
                ? point.channels
                    .filter(entry => entry?.ir?.stored === true)
                    .map(entry => ({ channel: entry.channel, ir: entry.ir }))
                : point.ir?.stored === true
                    ? [{ channel: null, ir: point.ir }]
                    : [];
            // A measurement without a usable anchor has no onset to report, so it
            // contributes no row rather than a placeholder.
            const entries = stored
                .map(entry => ({ channel: entry.channel, onsetMs: absoluteOnsetMilliseconds(entry.ir) }))
                .filter(entry => entry.onsetMs !== null);
            if (entries.length === 0) return;
            // With several channels the useful figure is which one arrives first
            // and by how much the others trail it, so annotate every channel.
            const earliest = entries.length > 1
                ? Math.min(...entries.map(entry => entry.onsetMs)) : null;
            const texts = entries.map(entry => {
                let text;
                if (earliest === null) {
                    text = `${entry.onsetMs.toFixed(3)} ms`;
                } else if (entry.onsetMs === earliest) {
                    text = `${entry.onsetMs.toFixed(3)} ms (${earliestLabel})`;
                } else {
                    text = `${entry.onsetMs.toFixed(3)} ms (+${(entry.onsetMs - earliest).toFixed(3)} ms)`;
                }
                return entry.channel ? `${channelDisplayLabel(entry.channel)}: ${text}` : text;
            });
            rows.push([`${label} (${point.name || `Point ${index + 1}`})`, texts.join(' / ')]);
        });
        return rows;
    }

    /**
     * Format channel information for display
     * @param {string} channelValue - Channel value from the measurement
     * @returns {string} Formatted channel text
     */
    formatChannelInfo(channelValue) {
        if (!channelValue || channelValue === 'both') {
            return 'Both Channels';
        } else if (channelValue === 'left') {
            return 'Left Channel';
        } else if (channelValue === 'right') {
            return 'Right Channel';
        }
        const index = Number(channelValue);
        if (Number.isInteger(index) && index >= 2) return `Ch ${index + 1}`;
        return channelValue;
    }

    formatOutputChannelInfo(channelValue, outputChannels) {
        if (Array.isArray(outputChannels) && outputChannels.length > 1) {
            return outputChannels.map(channelDisplayLabel).join(', ');
        }
        if (channelValue === 'multi') {
            return i18n.t('option:multiChannel') || 'Multiple Channels';
        }
        if (channelValue === 'all' || channelValue === 'both') {
            return i18n.t('option:all') || 'All Channels';
        }
        const channelIndex = Number.parseInt(channelValue, 10);
        if (String(channelIndex) === String(channelValue) &&
            channelIndex >= 0 && channelIndex <= 15) {
            return `Ch ${channelIndex + 1}`;
        }
        if (channelValue === 'left') return 'Ch 1';
        if (channelValue === 'right') return 'Ch 2';
        return channelValue || i18n.t('option:all') || 'All Channels';
    }

    /**
     * Display measurement points grid
     * @param {Object} measurement - Measurement object
     */
    displayMeasurementPoints(measurement) {
        const pointsGrid = document.getElementById('pointsGrid');
        pointsGrid.innerHTML = '';
        
        if (!measurement.points || measurement.points.length === 0) {
            pointsGrid.innerHTML = '<p>No measurement points available.</p>';
            return;
        }
        
        // Add 'All' option for average of all points
        const allPointElement = document.createElement('div');
        allPointElement.className = 'point-item selected'; // Default selected
        allPointElement.dataset.index = 'all';
        
        const allNameElement = document.createElement('div');
        allNameElement.textContent = 'All (Average)';
        
        allPointElement.appendChild(allNameElement);
        
        allPointElement.addEventListener('click', () => {
            this.selectPoint('all');
        });
        
        pointsGrid.appendChild(allPointElement);
        
        // Add individual measurement points
        measurement.points.forEach((point, index) => {
            const pointElement = document.createElement('div');
            pointElement.className = 'point-item';
            pointElement.dataset.index = index;
            
            const nameElement = document.createElement('div');
            nameElement.textContent = point.name || `Point ${index + 1}`;
            const storedIrKeys = collectStoredIrKeyIds(point);
            const storedIr = point.ir?.stored ? point.ir : point.channels?.find(channel => channel.ir?.stored)?.ir;
            if (storedIrKeys.length > 0 && storedIr) {
                const irBadge = document.createElement('span');
                irBadge.className = 'measurement-ir-badge';
                const partialMultiIr = isMultiChannelMeasurement(measurement) &&
                    storedIrKeys.length < measurement.outputChannels.length;
                irBadge.textContent = partialMultiIr
                    ? i18n.t('message:irSavedChannels', { count: storedIrKeys.length }) ||
                        `IR saved for ${storedIrKeys.length} channels ✓`
                    : i18n.t('message:irSaved', {
                        seconds: (storedIr.length / storedIr.sampleRate).toFixed(2),
                        sampleRate: Math.round(storedIr.sampleRate / 100) / 10
                    }) || `IR saved ✓ (${(storedIr.length / storedIr.sampleRate).toFixed(2)} s @ ${Math.round(storedIr.sampleRate / 100) / 10} kHz)`;
                nameElement.appendChild(irBadge);
                if (point.ir?.sweepLimited || point.channels?.some(channel => channel.ir?.sweepLimited)) {
                    irBadge.title = i18n.t('help:sweepLimited') ||
                        'A longer sweep allows Room EQ to retain a longer impulse response.';
                }
            }
            
            const deleteBtn = document.createElement('button');
            deleteBtn.className = 'delete-point delete-button';
            deleteBtn.innerHTML = '✕';
            deleteBtn.addEventListener('click', () => this.confirmDeletePoint(index));
            
            pointElement.appendChild(nameElement);
            pointElement.appendChild(deleteBtn);
            
            pointElement.addEventListener('click', (e) => {
                if (e.target !== deleteBtn) {
                    this.selectPoint(index);
                }
            });
            
            pointsGrid.appendChild(pointElement);
        });
    }

    /**
     * Select a specific measurement point
     * @param {number|string} index - Index of the point to select, or 'all' for average
     */
    selectPoint(index) {
        const measurement = dataStorage.getMeasurementById(this.uiManager.selectedMeasurementId);
        if (!measurement || !measurement.points || (index !== 'all' && index >= measurement.points.length)) {
            return;
        }
        
        const analysis = this.uiManager.analysisController;
        if (analysis && analysis.activeTab !== 'frequency') {
            if (index === 'all') return;
            analysis.analysisSelection.point = index;
            analysis.refresh();
            return;
        }

        // Update selection in UI
        const pointItems = document.querySelectorAll('.point-item');
        pointItems.forEach(item => item.classList.remove('selected'));
        
        const selectedItem = document.querySelector(`.point-item[data-index="${index}"]`);
        if (selectedItem) {
            selectedItem.classList.add('selected');
        }
        
        // Store selected point index
        this.selectedPointIndex = index;
        
        // Update graph to show selected point or average
        this.uiManager.updateResultsGraph(index);
    }

    // Read saved IRs before the click so browser clipboard writes keep user activation.
    async preparePanelPolarity(measurement) {
        const button = document.getElementById('copyMultiChannelPanelBtn');
        if (!button || button.hidden || measurement.effectPipeline) {
            this.panelPolarity = null;
            return;
        }
        if (this.panelPolarity?.points === measurement.points) {
            button.disabled = this.panelPolarity.inverted === null;
            return;
        }
        const state = { points: measurement.points, inverted: null };
        this.panelPolarity = state;
        button.disabled = true;
        try {
            const records = measurement.points.some(point => collectStoredIrKeyIds(point).length)
                ? await dataStorage.getImpulseResponses(measurement.id) : [];
            if (this.panelPolarity !== state) return;
            state.inverted = detectInvertedChannels(measurement, records);
        } catch (error) {
            console.error('Could not compare channel polarity:', error);
            state.inverted = [];
        } finally {
            if (this.panelPolarity === state) button.disabled = false;
        }
    }

    updateChannelFilter(measurement) {
        const filter = document.getElementById('resultsChannelFilter');
        if (!filter) return;
        filter.replaceChildren();
        const isMultiChannel = isMultiChannelMeasurement(measurement);
        filter.hidden = !isMultiChannel;
        const canCopyChannels = hasDesignableChannelResponses(measurement);
        for (const id of ['copyChannelPEQBtn', 'copyMultiChannelPanelBtn']) {
            const button = document.getElementById(id);
            if (button) button.hidden = !canCopyChannels;
        }
        this.selectedChannel = 'all';
        delete measurement.peqParameters;
        if (!isMultiChannel) return;

        const label = document.createElement('span');
        label.className = 'channel-filter-label';
        label.textContent = i18n.t('label:channelFilter') || 'Channel:';
        filter.appendChild(label);
        const channels = ['all', ...measurement.outputChannels];
        for (const channel of channels) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'channel-filter-button';
            button.dataset.channel = channel;
            button.textContent = channel === 'all'
                ? i18n.t('option:allChannelsAverage') || 'All (Average)'
                : channelDisplayLabel(channel);
            button.classList.toggle('selected', channel === this.selectedChannel);
            button.addEventListener('click', () => this.selectChannel(channel));
            filter.appendChild(button);
        }
    }

    selectChannel(channel) {
        const measurement = dataStorage.getMeasurementById(this.uiManager.selectedMeasurementId);
        if (!measurement) return;
        const available = isMultiChannelMeasurement(measurement)
            ? ['all', ...measurement.outputChannels]
            : ['all'];
        if (!available.includes(channel)) return;
        const analysis = this.uiManager.analysisController;
        if (analysis && analysis.activeTab !== 'frequency') {
            if (channel === 'all') return;
            analysis.analysisSelection.channel = channel;
            analysis.refresh();
            return;
        }
        if (channel === this.selectedChannel) return;
        this.selectedChannel = channel;
        ++this.uiManager.measurementStateGeneration;
        delete measurement.peqParameters;
        document.querySelectorAll('.channel-filter-button').forEach(button => {
            button.classList.toggle('selected', button.dataset.channel === channel);
        });
        this.uiManager.updateResultsGraph(this.selectedPointIndex);
        this.uiManager.correctionHandler.requestCorrectionUpdate();
    }

    /**
     * Export measurement as JSON file
     * @param {string} id - Measurement ID to export
     */
    async exportMeasurement(id) {
        const releaseScreen = holdAndroidScreenOn();
        try {
            const includeImpulseResponses = Boolean(document.getElementById('includeImpulseResponses')?.checked);
            const jsonString = await dataStorage.exportMeasurementToJSON(id, includeImpulseResponses);
            if (!jsonString) return;

            const measurement = dataStorage.getMeasurementById(id);
            const filename = `${measurement.name.replace(/[^a-z0-9]/gi, '_').toLowerCase()}_${new Date().toISOString().split('T')[0]}.json`;

            this.uiManager.downloadFile(jsonString, filename, 'application/json');
        } catch (error) {
            console.error('Measurement export failed:', error);
            this.uiManager.showNotification(
                i18n.t('error:measurementExportFailed') ||
                    'The measurement could not be exported. Please try again.',
                'error'
            );
        } finally {
            releaseScreen();
        }
    }

    /**
     * Confirm deletion of a measurement
     * @param {string} id - Measurement ID to delete
     */
    confirmDeleteMeasurement(id) {
        console.log(`Confirming deletion for measurement ${id}, warning disabled: ${this.uiManager.doNotWarnOnDelete}`);
        
        // If "do not warn" setting is enabled, delete without confirmation
        if (this.uiManager.doNotWarnOnDelete === true) {
            console.log('Skipping confirmation because warnings are disabled');
            this.deleteMeasurement(id);
            return;
        }
        
        // Always show confirmation by default unless explicitly disabled
        // Set up pending delete
        this.uiManager.pendingDeleteId = id;
        this.uiManager.pendingDeleteType = 'measurement';
        
        // Show confirmation dialog
        this.uiManager.dialogController.showConfirmation(
            i18n.t('confirm:deleteMeasurement') || 'Are you sure you want to delete this measurement? This action cannot be undone.',
            true
        );
    }

    /**
     * Delete a measurement
     * @param {string} id - Measurement ID to delete
     */
    async deleteMeasurement(id) {
        const deleted = await dataStorage.deleteMeasurement(id);
        if (!deleted) {
            this.uiManager.showNotification(i18n.t('message:deleteFailed') ||
                'The measurement could not be deleted. Check available storage and try again.', 'error');
            return false;
        }
        this.updateMeasurementList();
        
        if (id === this.uiManager.selectedMeasurementId) {
            await this.selectLatestMeasurement({ showResults: false });
        }
        return true;
    }

    /**
     * Confirm deletion of a measurement point
     * @param {number} index - Point index to delete
     */
    confirmDeletePoint(index) {
        console.log(`Confirming deletion for point ${index}, warning disabled: ${this.uiManager.doNotWarnOnDelete}`);
        
        // If "do not warn" setting is enabled, delete without confirmation
        if (this.uiManager.doNotWarnOnDelete === true) {
            console.log('Skipping confirmation because warnings are disabled');
            this.deletePoint(index);
            return;
        }
        
        // Always show confirmation by default unless explicitly disabled
        // Set up pending delete
        this.uiManager.pendingDeleteId = index;
        this.uiManager.pendingDeleteType = 'point';
        
        // Show confirmation dialog
        this.uiManager.dialogController.showConfirmation(
            i18n.t('confirm:deletePoint') || 'Are you sure you want to delete this measurement point? This action cannot be undone.',
            true
        );
    }

    /**
     * Recalculate average response data from the current measurement points
     * @param {Object} measurement - Measurement object to update
     */
    recalculateAverageResponse(measurement) {
        recalculateAverages(measurement);
    }

    /**
     * Delete a measurement point
     * @param {number} index - Point index to delete
     */
    deletePoint(index) {
        const measurement = dataStorage.getMeasurementById(this.uiManager.selectedMeasurementId);
        if (!measurement || !measurement.points || index < 0 || index >= measurement.points.length) {
            return;
        }
        
        // Snapshot the complete editable state so Discard can restore it as one unit.
        if (!measurement._editSnapshot) measurement._editSnapshot = structuredClone(measurement);
        if (!measurement._deletedPointIds) measurement._deletedPointIds = [];
        measurement._deletedPointIds.push(...collectPointIrKeyIds(measurement.points[index]));
        const updatedPoints = [...measurement.points];
        updatedPoints.splice(index, 1);
        
        // Mark as having unsaved changes
        this.uiManager.hasUnsavedChanges = true;
        const stateGeneration = ++this.uiManager.measurementStateGeneration;
        
        // Update the measurement object temporarily (not saved to storage yet)
        measurement.points = updatedPoints;
        this.recalculateAverageResponse(measurement);

        const hadPEQParameters = measurement.peqParameters && measurement.peqParameters.length > 0;
        delete measurement.peqParameters;

        // Update the UI
        this.displayMeasurementDetails(this.uiManager.selectedMeasurementId, true);

        if (hadPEQParameters && measurement.averageFrequencyResponse.length > 0) {
            this.uiManager.correctionHandler.requestCorrectionUpdate(stateGeneration);
        }
        
        // Show edit actions
        document.getElementById('editActions').style.display = 'flex';
    }

    /**
     * Refresh the measurement display with the latest data
     * This simulates the app startup sequence for measurement display
     * @param {string} [specificMeasurementId] Optional specific measurement ID to display
     * @returns {Promise<void>}
     */
    async refreshMeasurementDisplay(specificMeasurementId = null) {
        try {
            console.log('Refreshing measurement display with latest data');
            
            // Step 1: Refresh the data from database first
            await dataStorage.loadMeasurements();
            
            // Step 2: Update the measurement list in the UI
            this.updateMeasurementList();
            
            // Step 3: Determine which measurement to display
            let targetMeasurementId = specificMeasurementId;
            
            if (!targetMeasurementId) {
                // If no specific ID was provided, use the latest measurement
                const latestMeasurement = dataStorage.getLatestMeasurement();
                if (latestMeasurement) {
                    targetMeasurementId = latestMeasurement.id;
                    console.log(`Using latest measurement ID: ${targetMeasurementId}`);
                } else {
                    console.log('No measurements available');
                    this.uiManager.selectedMeasurementId = null;
                    document.getElementById('noMeasurementMessage').style.display = 'block';
                    document.getElementById('measurementResults').style.display = 'none';
                    return;
                }
            }
            
            // Step 4: Verify the measurement exists
            const measurement = dataStorage.getMeasurementById(targetMeasurementId);
            if (!measurement) {
                console.error(`Could not find measurement with ID: ${targetMeasurementId}`);
                document.getElementById('noMeasurementMessage').style.display = 'block';
                document.getElementById('measurementResults').style.display = 'none';
                return;
            }
            
            console.log(`Displaying measurement: ${measurement.name} (${targetMeasurementId})`);
            
            // Step 5: Set selected measurement and update UI
            this.uiManager.selectedMeasurementId = targetMeasurementId;
            this.updateSelectedMeasurementHighlight();
            
            // Step 6: Show results screen
            this.uiManager.showScreen('resultsDisplayScreen');
            
            // Step 7: Make sure results are visible
            document.getElementById('noMeasurementMessage').style.display = 'none';
            document.getElementById('measurementResults').style.display = 'block';
            
            // Step 8: Display measurement details
            this.displayMeasurementDetails(targetMeasurementId);
            
        } catch (error) {
            console.error('Error refreshing measurement display:', error);
            
            // Show error notification
            this.uiManager.showNotification(
                i18n.t('error:measurementDisplayFailed') ||
                    'The measurement display could not be updated. Try selecting the measurement again.',
                'error'
            );
        }
    }
}

export default MeasurementDisplay;
