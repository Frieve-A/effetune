/**
 * Measurement Controller handles the measurement process workflow
 */

import audioUtils from '../audio-utils/index.js';
import dataStorage from '../dataStorage.js';
import uiManager from '../ui/ui-manager.js';

// Import controller components
import LevelAdjustment from './level-adjustment.js';
import SweepMeasurement from './sweep-measurement.js';
import AudioProcessing from './audio-processing.js';
import GraphUtils from './graph-utils.js';
import {
    channelIndexOf,
    isMultiChannelSelection,
    selectionFromConfig
} from '../audio-utils/channel-selection.js';
import { resolveCalibrationIrCandidate, resolveSweepBand } from '../measurement-model.js';
import {
    SUPPORTED_OUTPUT_CHANNEL_COUNTS,
    prepareMeasurementOutputRoute,
    releaseMeasurementOutputRoute
} from '../audio-utils/output-routing.js';
import { isAndroidHost } from '../../../js/android/bridge.js';
import { getMobileBridge, isMobileHost, withMobileScreenOn } from '../../../js/mobile/host.js';
import { configureAndroidMeasurementOutput } from '../../../js/android/measurement.js';
import { nativeMeasurementDevice } from '../audio-utils/native-measurement.js';

export class MeasurementSetupError extends Error {
    constructor(code) {
        super(code);
        this.name = 'MeasurementSetupError';
        this.code = code;
    }
}

function isValidCalibrationImpulseResponse(record) {
    return record &&
        record.data instanceof Float32Array &&
        record.data.length > 0 &&
        record.data.every(sample => Number.isFinite(sample)) &&
        Number.isFinite(record.sampleRate) &&
        record.sampleRate > 0 &&
        Number.isSafeInteger(record.onsetIndex) &&
        record.onsetIndex >= 0 &&
        record.onsetIndex < record.data.length;
}

async function resolveInterfaceCalibrationEntry(entry, actualSampleRate, sweepMinFreq, sweepMaxFreq) {
    const { sourceMeasurementId, sourcePointId, sourceChannel = null } = entry;
    const sourceMeasurement = typeof sourceMeasurementId === 'string'
        ? dataStorage.getMeasurementById(sourceMeasurementId)
        : null;
    const source = resolveCalibrationIrCandidate(sourceMeasurement, sourcePointId, sourceChannel);
    const sourcePoint = source && sourceMeasurement.points[source.pointIndex];
    if (!sourceMeasurement || sourceMeasurement.interfaceCalibration !== undefined ||
        sourceMeasurement.interfaceCalibrations !== undefined ||
        sourceMeasurement.effectPipeline !== undefined ||
        !Number.isFinite(sourceMeasurement.sampleRate) || !Number.isSafeInteger(sourcePointId) ||
        !source) {
        throw new MeasurementSetupError('interfaceCalibrationUnavailable');
    }
    const storedImpulseResponse = await dataStorage.getImpulseResponse(sourceMeasurementId, source.irKey);
    if (!isValidCalibrationImpulseResponse(storedImpulseResponse)) {
        throw new MeasurementSetupError('interfaceCalibrationUnavailable');
    }
    if (sourceMeasurement.sampleRate !== actualSampleRate ||
        storedImpulseResponse.sampleRate !== actualSampleRate) {
        throw new MeasurementSetupError('interfaceCalibrationSampleRateMismatch');
    }
    const sourceBand = resolveSweepBand(sourceMeasurement,
        source.channel || sourceMeasurement.outputChannel,
        sourceMeasurement.sampleRate, sourceMeasurement.sweepLength);
    if (sourceBand.minFreq > sweepMinFreq || sourceBand.maxFreq < sweepMaxFreq) {
        throw new MeasurementSetupError('interfaceCalibrationSweepRangeMismatch');
    }
    return {
        impulseResponse: {
            ...storedImpulseResponse,
            data: Float32Array.from(storedImpulseResponse.data)
        },
        metadata: {
            sourceMeasurementId,
            sourcePointId,
            ...(source.channel === null ? {} : { sourceChannel: source.channel }),
            sourceMeasurementName: sourceMeasurement.name,
            sourcePointName: sourcePoint.name || `Point ${source.pointIndex + 1}`,
            sourceTimestamp: sourceMeasurement.timestamp || '',
            sampleRate: actualSampleRate
        }
    };
}

export class MeasurementController {
    constructor() {
        this.currentMeasurement = null;
        this.measurementConfig = null;
        this.interfaceCalibrationImpulseResponse = null;
        this.interfaceCalibrationImpulseResponsesByChannel = null;
        this.startMeasurementPromise = null;
        this.currentSweepIndex = 0;
        this.sweepMeasurements = [];
        this.levelMeterInterval = null;
        this.isRunningMeasurement = false;
        this.levelGraphData = [];
        this.startTime = null;
        this.levelGraphInterval = null;
        this.syncedBuffer = null;
        this.recorderNode = null;
        this.currentImpulseResponses = null;
        this.activeSweepOperation = null;
        this.sweepCancelRequested = false;
        this.channelRotationTimer = null;
        this.channelRotationEpoch = 0;
        this.channelRotationTickInFlight = false;
        this.currentNoiseChannel = null;
        // Effect pipeline hand-off from the main app ({ snapshot, pluginNames }) or null.
        this.pipelineHandoff = null;
        // Rendered level-adjustment noise loops per channel token for the active measurement.
        this.pipelineNoiseCache = new Map();

        // Mix in functionality from other modules
        Object.assign(this, LevelAdjustment);
        Object.assign(this, SweepMeasurement);
        Object.assign(this, AudioProcessing);
        Object.assign(this, GraphUtils);
    }

    /**
     * Initialize the measurement controller
     */
    async initialize() {
        try {
            await audioUtils.initialize();
            if (isMobileHost()) {
                this.detachNativeInvalidation ??= getMobileBridge().on('measurement-invalidated',
                    event => this.handleNativeMeasurementInvalidated(event?.reason));
            }

        } catch (error) {
            console.error('Failed to initialize audio:', error);
        }
    }

    /**
     * Show an error notification. Mixins use this instead of importing ui-manager,
     * which would load this module before the mixin has initialized.
     */
    showErrorNotification(message) {
        uiManager.showNotification(message, 'error');
    }

    /**
     * Return to level adjustment screen from sweep measurement
     */
    returnToLevelAdjustmentScreen() {
        // Reset measurement state
        this.currentSweepIndex = 0;
        this.sweepMeasurements = [];
        
        // Clean up all audio resources
        this.cleanup();
    }

    /**
     * Start a new measurement with the given configuration
     * @param {Object} config - Measurement configuration
     */
    startNewMeasurement(config) {
        if (this.startMeasurementPromise) return this.startMeasurementPromise;

        const operation = (async () => {
            try {
                return await withMobileScreenOn(() => this.startNewMeasurementOperation(config));
            } finally {
                if (this.startMeasurementPromise === operation) {
                    this.startMeasurementPromise = null;
                }
            }
        })();
        this.startMeasurementPromise = operation;
        return operation;
    }

    async startNewMeasurementOperation(config) {
        const previousState = {
            measurementConfig: this.measurementConfig,
            currentMeasurement: this.currentMeasurement,
            interfaceCalibrationImpulseResponse: this.interfaceCalibrationImpulseResponse,
            interfaceCalibrationImpulseResponsesByChannel:
                this.interfaceCalibrationImpulseResponsesByChannel
        };
        if (this.isRunningMeasurement) {
            this.cancelMeasurement();
        }

        const configSnapshot = structuredClone(config);
        configSnapshot.acquisitionMethod = 'ess';
        
        // Get preferred sample rate from config
        const preferredSampleRate = parseInt(configSnapshot.sampleRate);
        
        // Reinitialize audio context with preferred sample rate
        if (audioUtils.audioContext && audioUtils.audioContext.sampleRate !== preferredSampleRate) {
            console.log(`Reinitializing audio context with preferred sample rate: ${preferredSampleRate}Hz`);
            try {
                await audioUtils.reinitialize(preferredSampleRate);
            } catch (error) {
                if (isAndroidHost()) throw error;
                console.warn(`Could not reinitialize audio context with sample rate ${preferredSampleRate}Hz:`, error);
            }
        } else if (!audioUtils.audioContext) {
            try {
                await audioUtils.initialize(preferredSampleRate);
            } catch (error) {
                if (isAndroidHost()) throw error;
                console.warn(`Could not initialize audio context with sample rate ${preferredSampleRate}Hz:`, error);
            }
        }
        
        // Get actual sample rate that will be used
        const actualSampleRate = audioUtils.audioContext ? audioUtils.audioContext.sampleRate : preferredSampleRate;
        
        const outputChannels = selectionFromConfig(configSnapshot);
        const multiChannel = isMultiChannelSelection(outputChannels);
        const pipelineSnapshot = configSnapshot.effectPipeline ? this.pipelineHandoff?.snapshot : null;
        if (configSnapshot.effectPipeline) {
            if (!pipelineSnapshot) {
                throw new MeasurementSetupError('pipelineUnavailable');
            }
            if (isAndroidHost() && pipelineSnapshot.channelCount > configSnapshot.outputChannelCount) {
                throw new MeasurementSetupError('pipelineOutputChannelsUnavailable');
            }
            if (actualSampleRate !== pipelineSnapshot.sampleRate) {
                throw new MeasurementSetupError('pipelineSampleRateMismatch');
            }
            if (outputChannels.some(channel =>
                (channelIndexOf(channel) ?? 0) >= pipelineSnapshot.channelCount)) {
                throw new MeasurementSetupError('pipelineInputChannelUnavailable');
            }
            // Every pipeline output plays on its matching device channel.
            configSnapshot.outputChannelCount = audioUtils.nativeMeasurement || isAndroidHost() ? pipelineSnapshot.channelCount
                : SUPPORTED_OUTPUT_CHANNEL_COUNTS.find(count => count >= pipelineSnapshot.channelCount);
        }
        if (isAndroidHost()) {
            const route = await configureAndroidMeasurementOutput(configSnapshot);
            configSnapshot.outputChannelCount = route.channelCount;
        } else if (audioUtils.nativeMeasurement) {
            const device = nativeMeasurementDevice(audioUtils.devices.outputs, configSnapshot.audioOutputId);
            if (device?.channels < configSnapshot.outputChannelCount && pipelineSnapshot) {
                throw new MeasurementSetupError('pipelineOutputChannelsUnavailable');
            }
        } else if (!isAndroidHost() && (configSnapshot.outputChannelCount !== undefined ||
            (outputChannels[0] === 'all' && configSnapshot.sweepBand?.mode === 'perChannel'))) {
            await audioUtils.waitForWhiteNoiseRouteIdle?.();
            let route;
            try {
                route = await prepareMeasurementOutputRoute(
                    audioUtils.audioContext, configSnapshot.audioOutputId, outputChannels.at(-1), {},
                    configSnapshot.outputChannelCount);
            } catch (error) {
                const maxChannels = Number(audioUtils.audioContext?.destination?.maxChannelCount) || 2;
                if (pipelineSnapshot && maxChannels < configSnapshot.outputChannelCount) {
                    console.error('The output device cannot play every pipeline channel:', error);
                    throw new MeasurementSetupError('pipelineOutputChannelsUnavailable');
                }
                throw error;
            }
            configSnapshot.outputChannelCount = route.outputChannels;
            releaseMeasurementOutputRoute(route);
        }
        const bands = outputChannels.map(channel => resolveSweepBand(
            configSnapshot, channel, actualSampleRate, configSnapshot.sweepLength));
        const sweepBandLimited = bands[0].bandLimited;
        const sweepMinFreq = Math.min(...bands.map(band => band.minFreq));
        const sweepMaxFreq = Math.max(...bands.map(band => band.maxFreq));

        let calibrationImpulseResponse = null;
        let interfaceCalibration = null;
        let calibrationImpulseResponsesByChannel = null;
        let interfaceCalibrations = null;
        if (configSnapshot.interfaceCalibration) {
            const resolved = await resolveInterfaceCalibrationEntry(
                configSnapshot.interfaceCalibration, actualSampleRate, sweepMinFreq, sweepMaxFreq
            );
            calibrationImpulseResponse = resolved.impulseResponse;
            interfaceCalibration = resolved.metadata;
        } else if (Array.isArray(configSnapshot.interfaceCalibrations)) {
            calibrationImpulseResponsesByChannel = new Map();
            interfaceCalibrations = [];
            for (const calibration of configSnapshot.interfaceCalibrations) {
                const band = resolveSweepBand(configSnapshot, calibration.channel,
                    actualSampleRate, configSnapshot.sweepLength);
                const resolved = await resolveInterfaceCalibrationEntry(
                    calibration, actualSampleRate, band.minFreq, band.maxFreq
                );
                calibrationImpulseResponsesByChannel.set(calibration.channel, resolved.impulseResponse);
                interfaceCalibrations.push({ channel: calibration.channel, ...resolved.metadata });
            }
        }

        // Create new measurement object with actual sample rate
        const measurement = {
            id: dataStorage.generateId(),
            name: configSnapshot.name,
            timestamp: new Date().toISOString(),
            audioInput: configSnapshot.audioInput,
            inputChannel: configSnapshot.inputChannel,
            audioOutput: configSnapshot.audioOutput,
            outputChannel: multiChannel ? 'multi' : outputChannels[0],
            ...(multiChannel ? { outputChannels } : {}),
            ...(configSnapshot.outputChannelCount ? { outputChannelCount: configSnapshot.outputChannelCount } : {}),
            requestedSampleRate: preferredSampleRate, // Store the requested rate
            sampleRate: actualSampleRate, // Store the actual rate used
            acquisitionMethod: 'ess',
            sweepLength: configSnapshot.sweepLength,
            ...(configSnapshot.sweepBand ? { sweepBand: structuredClone(configSnapshot.sweepBand) } : {}),
            sweepBandLimited,
            sweepMinFreq: sweepMinFreq,
            sweepMaxFreq: sweepMaxFreq,
            averaging: configSnapshot.averaging,
            points: [],
            nextPointId: 0,
            correctionLowFreq: 80,
            correctionHighFreq: 20000,
            smoothing: 0.3,
            eqBandCount: 5
        };
        if (interfaceCalibration) measurement.interfaceCalibration = interfaceCalibration;
        if (interfaceCalibrations?.length) measurement.interfaceCalibrations = interfaceCalibrations;
        if (pipelineSnapshot) {
            measurement.effectPipeline = { pluginNames: [...this.pipelineHandoff.pluginNames] };
        }

        this.measurementConfig = configSnapshot;
        this.currentMeasurement = measurement;
        this.interfaceCalibrationImpulseResponse = calibrationImpulseResponse;
        this.interfaceCalibrationImpulseResponsesByChannel = calibrationImpulseResponsesByChannel;
        this.pipelineNoiseCache = new Map();

        try {
            await this.prepareForLevelAdjustment();
        } catch (error) {
            this.cleanup();
            this.measurementConfig = previousState.measurementConfig;
            this.currentMeasurement = previousState.currentMeasurement;
            this.interfaceCalibrationImpulseResponse =
                previousState.interfaceCalibrationImpulseResponse;
            this.interfaceCalibrationImpulseResponsesByChannel =
                previousState.interfaceCalibrationImpulseResponsesByChannel;
            if (error.code === 'measurement-rate-unavailable') throw new MeasurementSetupError('measurementRateUnavailable');
            throw error;
        }

        // Clear any previous measurement display only after setup succeeds.
        const measurementResults = document.getElementById('measurementResults');
        if (measurementResults) measurementResults.style.display = 'none';
        const noMeasurementMessage = document.getElementById('noMeasurementMessage');
        if (noMeasurementMessage) noMeasurementMessage.style.display = 'block';
        return measurement;
    }

    /**
     * Clean up all measurement resources
     */
    cleanup() {
        console.log('MeasurementController cleanup starting');
        const releases = [];
        
        // Stop any ongoing measurement
        this.isRunningMeasurement = false;
        this.stopChannelRotation?.();
        
        // Stop level meter
        this.stopLevelMeter();
        console.log('Level meter stopped');
        
        // Clear intervals and timeouts
        if (this.levelGraphInterval) {
            clearInterval(this.levelGraphInterval);
            this.levelGraphInterval = null;
            console.log('Level graph interval cleared');
        }
        
        // Stop and disconnect recorder node if it exists
        if (this.recorderNode) {
            try {
                console.log('Stopping and disconnecting recorder node');
                this.recorderNode.port.postMessage({ message: 'stop' });
                this.recorderNode.disconnect();
            } catch (e) {
                console.warn('Error cleaning up recorder node:', e);
            }
            this.recorderNode = null;
        }
        
        // Clear any record buffers
        this.syncedBuffer = null;
        console.log('Record buffers cleared');
        
        // Stop audio through audioUtils - always try to stop both white noise and microphone
        // regardless of their reported state, to ensure cleanup is thorough
        try {
            console.log('Stopping white noise from cleanup method');
            audioUtils.stopWhiteNoise();
        } catch (e) {
            console.warn('Error stopping white noise:', e);
        }
        
        try {
            console.log('Stopping microphone input from cleanup method');
            releases.push(audioUtils.stopMicrophoneInput());
        } catch (e) {
            console.warn('Error stopping microphone input:', e);
        }
        
        // Reset audio context if necessary
        if (audioUtils.audioContext && audioUtils.audioContext.state !== 'closed') {
            try {
                console.log(`Audio context state before cleanup: ${audioUtils.audioContext.state}`);
                // Suspend the audio context to stop audio processing
                // Don't close the context as it might be needed later
                if (audioUtils.audioContext.state === 'running') {
                    console.log('Suspending audio context');
                    releases.push(audioUtils.audioContext.suspend().catch(e => console.warn('Error suspending audio context:', e)));
                }
            } catch (e) {
                console.warn('Error handling audio context state:', e);
            }
        }
        
        console.log('Measurement resources cleanup completed');
        return Promise.all(releases);
    }

    /**
     * Cancel the current measurement
     */
    cancelMeasurement() {
        console.log('Cancelling measurement');
        this.sweepCancelRequested = true;
        
        // Explicitly stop any active sweep playback
        if (this.cancelActiveSweep) {
            this.cancelActiveSweep();
        }
        
        this.currentSweepIndex = 0;
        this.sweepMeasurements = [];
        this.isRunningMeasurement = false;
        
        // Ensure all audio resources are properly cleaned up
        this.cleanup();
    }
}

// Create singleton instance
const measurementController = new MeasurementController();
export default measurementController;
export { resolveInterfaceCalibrationEntry };
