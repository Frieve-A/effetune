/**
 * Core audio utilities for frequency response measurements
 */

import { isAndroidHost, getAndroidBridge } from '../../../js/android/bridge.js';
import { isIOSHost } from '../../../js/ios/bridge.js';
import { IOSMeasurement } from '../../../js/ios/measurement.js';
import { getNativeMeasurementDriver, NativeMeasurement } from './native-measurement.js';

function resolveAudioWorkletModuleUrl(importerUrl = import.meta.url) {
    const workletUrl = new URL('../audioWorkletProcessors.js', importerUrl);
    const developmentToken = new URL(importerUrl).searchParams.get('dev');
    if (developmentToken) {
        workletUrl.searchParams.set('dev', developmentToken);
    }
    return workletUrl.href;
}

function isSecureAudioWorkletFallbackUrl(moduleUrl) {
    try {
        const protocol = new URL(moduleUrl).protocol;
        return protocol === 'https:' || protocol === 'file:';
    } catch (_) {
        return false;
    }
}

async function loadAudioWorkletModule(audioWorklet, moduleUrl, dependencies = {}) {
    const fetchModule = dependencies.fetchModule ?? globalThis.fetch;
    const BlobConstructor = dependencies.BlobConstructor ?? globalThis.Blob;
    const urlApi = dependencies.urlApi ?? globalThis.URL;

    try {
        await audioWorklet.addModule(moduleUrl);
        return;
    } catch (moduleError) {
        if (
            !isSecureAudioWorkletFallbackUrl(moduleUrl) ||
            typeof fetchModule !== 'function' ||
            typeof BlobConstructor === 'undefined' ||
            typeof urlApi?.createObjectURL !== 'function'
        ) {
            throw moduleError;
        }

        const response = await fetchModule(moduleUrl, { cache: 'no-store', redirect: 'error' });
        if (!response.ok) {
            throw moduleError;
        }

        const source = await response.text();
        const blobUrl = urlApi.createObjectURL(new BlobConstructor([source], { type: 'text/javascript' }));
        try {
            await audioWorklet.addModule(blobUrl);
        } finally {
            urlApi.revokeObjectURL(blobUrl);
        }
    }
}

class AudioUtils {
    constructor() {
        this.audioContext = null;
        this.initializationPromise = null;
        this.analyzer = null;
        this.whiteMicrophone = null;
        this.whiteNoiseNode = null;
        this.whiteNoiseGain = null;
        this.isWhiteNoiseActive = false;
        this.inputStream = null;
        this.initialized = false;
        this.devices = { inputs: [], outputs: [] };
        this.channelSplitter = null;
        this.selectedInputChannel = 'both';
        this.lastSweepFrequencyResponse = null; // Last generated sweep signal frequency response
        this.lastInverseFilter = null; // Inverse filter
        this.lastDeconvolutionRefScale = 1;
        this.lastTspSignal = null; // Last generated TSP signal
        this.tspPeakOffset = 0; // TSP signal peak position
        this.audioWorkletSupported = false;
        this.currentInputLevel = -100;
    }

    /**
     * Initialize the WebAudio API context
     * @param {number} preferredSampleRate - Optional preferred sample rate in Hz
     */
    async initialize(preferredSampleRate = null) {
        if (this.initialized) {
            return;
        }

        if (!this.initializationPromise) {
            this.initializationPromise = this.initializeResources(preferredSampleRate)
                .finally(() => {
                    this.initializationPromise = null;
                });
        }

        return this.initializationPromise;
    }

    async initializeResources(preferredSampleRate = null) {
        if (isAndroidHost()) {
            const snapshot = await getAndroidBridge().request('snapshot.get');
            this.audioContext = new OfflineAudioContext(2, 1, preferredSampleRate || snapshot.sampleRate);
            this.detachNativeLevel?.();
            this.detachNativeLevel = getAndroidBridge().on('measurement.level', level => {
                this.currentInputLevel = level.inputLevelDb;
                this.nativeInputUnprocessed = level.unprocessed === true;
            });
            await this.enumerateDevices();
            this.initialized = true;
            return;
        }

        const driver = getNativeMeasurementDriver();
        if (driver || isIOSHost()) {
            this.nativeMeasurement ??= driver ? new NativeMeasurement(driver) : new IOSMeasurement();
            this.audioContext = new OfflineAudioContext(2, 1, preferredSampleRate || 48000);
            await this.enumerateDevices();
            this.initialized = true;
            return;
        }

        try {
            // Close any existing audio context
            if (this.audioContext) {
                try {
                    await this.audioContext.close();
                } catch (e) {
                    console.warn('Error closing existing audio context:', e);
                }
            }
            
            // Create options object if preferred sample rate is provided
            let contextOptions = {latencyHint: 'playback'};
            if (preferredSampleRate) {
                contextOptions.sampleRate = preferredSampleRate;
            }
            
            // Create a new AudioContext with options
            this.audioContext = new (window.AudioContext || window.webkitAudioContext)(contextOptions);
            
            // Check if the actual sample rate matches the preferred rate
            if (preferredSampleRate && this.audioContext.sampleRate !== preferredSampleRate) {
                console.warn(`Requested sample rate ${preferredSampleRate}Hz but got ${this.audioContext.sampleRate}Hz instead. Using actual rate for calculations.`);
            }
            
            // Set up analyzer for level metering
            this.analyzer = this.audioContext.createAnalyser();
            this.analyzer.fftSize = 2048;
            this.analyzer.smoothingTimeConstant = 0.2;
            
            // Resume the AudioContext if suspended
            // This must be triggered by user interaction on some browsers
            if (this.audioContext.state === 'suspended') {
                try {
                    await this.audioContext.resume();
                } catch (e) {
                    console.warn('Could not resume AudioContext during initialization:', e);
                }
            }
            
            // Load AudioWorklet processors - this is required for the application
            if (this.audioContext.audioWorklet) {
                try {
                    const moduleUrl = resolveAudioWorkletModuleUrl();
                    await loadAudioWorkletModule(this.audioContext.audioWorklet, moduleUrl);
                    this.audioWorkletSupported = true;
                } catch (error) {
                    console.error('Failed to load AudioWorklet processors:', error);
                    this.audioWorkletSupported = false;
                    throw new Error(`Failed to load AudioWorklet: ${error.message}`);
                }
            } else {
                console.error('AudioWorklet is not supported in this browser');
                this.audioWorkletSupported = false;
                throw new Error('This browser does not support AudioWorklet. Please use the latest Chrome or Edge browser.');
            }
            
            // Get available audio devices
            await this.enumerateDevices();
            
            this.initialized = true;
        } catch (error) {
            console.error('Failed to initialize AudioUtils:', error);
            throw error;
        }
    }

    /**
     * Reinitialize audio context and resources
     * This is a more aggressive reset than just ensureAudioContextRunning
     * @param {number} preferredSampleRate - Optional preferred sample rate in Hz
     */
    async reinitialize(preferredSampleRate = null) {
        if (this.initializationPromise) {
            try {
                await this.initializationPromise;
            } catch (_) {
                // Continue with a clean retry after a failed initialization.
            }
        }

        // Stop and clean up any existing resources
        this.stopWhiteNoise();
        await this.stopMicrophoneInput();
        
        // Close and reset the AudioContext
        if (this.audioContext) {
            try {
                await this.audioContext.close?.();
            } catch (e) {
                console.warn('Error closing audio context:', e);
            }
            this.audioContext = null;
        }
        
        // Reset worklet flags
        this.audioWorkletSupported = false;
        this.initialized = false;
        
        // Reinitialize everything with preferred sample rate
        await this.initialize(preferredSampleRate);
        
        return true;
    }

    /**
     * Ensure that audio context is running
     * @returns {Promise<boolean>} Whether the audio context was successfully resumed
     */
    async ensureAudioContextRunning() {
        if (isAndroidHost() || this.nativeMeasurement) return this.initialized;
        if (!this.audioContext) {
            return false;
        }
        
        if (this.audioContext.state === 'suspended') {
            try {
                await this.audioContext.resume();
                return true;
            } catch (error) {
                return false;
            }
        } else if (this.audioContext.state === 'running') {
            return true;
        } else if (this.audioContext.state === 'closed') {
            this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
            await this.audioContext.resume();
            return true;
        } else {
            return false;
        }
    }

    /**
     * Get the current input sample peak in dBFS, the quantity the overload rules judge. The
     * AudioWorklet meter holds it with a short fall (see LevelMeterProcessor); the Android engine
     * reports the sample peak of its latest audio block.
     * @returns {number} Input level in dBFS, range -Infinity to 0
     */
    getInputLevel() {
        if (isAndroidHost() || this.nativeMeasurement) return this.currentInputLevel ?? -Infinity;
        // If we have a current level from the AudioWorklet, use that
        if (this.audioWorkletSupported && this.currentInputLevel !== undefined) {
            return this.currentInputLevel;
        }

        // Otherwise fall back to the peak of the analyzer's current frame
        if (!this.analyzer) return -Infinity;

        const dataArray = new Uint8Array(this.analyzer.frequencyBinCount);
        this.analyzer.getByteTimeDomainData(dataArray);

        let peak = 0;
        for (let i = 0; i < dataArray.length; i++) {
            const amplitude = (dataArray[i] - 128) / 128;
            const magnitude = amplitude < 0 ? -amplitude : amplitude;
            if (magnitude > peak) peak = magnitude;
        }

        if (peak < 0.0001) return -Infinity; // Avoid log(0)
        return 20 * Math.log10(peak);
    }

    /**
     * Find the two nearest values in an array to a given frequency
     * @param {number} freq - Target frequency
     * @param {Array<number>} freqArray - Array of frequencies
     * @returns {Array<number>} The nearest 1 or 2 frequencies
     */
    findNearestFrequencies(freq, freqArray) {
        // Return empty array if no array is provided
        if (!freqArray || freqArray.length === 0) return [];
        
        // Return the exact match if it exists
        if (freqArray.includes(freq)) return [freq];
        
        // Sort the array in ascending order
        const sortedFreqs = [...freqArray].sort((a, b) => a - b);
        
        // Find the smallest and largest values
        let lowerIndex = sortedFreqs.length - 1;
        for (let i = 0; i < sortedFreqs.length; i++) {
            if (sortedFreqs[i] > freq) {
                lowerIndex = i - 1;
                break;
            }
        }
        
        // Check boundary conditions
        if (lowerIndex === -1) {
            // If all values are greater than freq, return the smallest value
            return [sortedFreqs[0]];
        } else if (lowerIndex === sortedFreqs.length - 1) {
            // If all values are less than freq, return the largest value
            return [sortedFreqs[sortedFreqs.length - 1]];
        } else {
            // Return both sides
            return [sortedFreqs[lowerIndex], sortedFreqs[lowerIndex + 1]];
        }
    }
}

export default AudioUtils;
export {
    isSecureAudioWorkletFallbackUrl,
    loadAudioWorkletModule,
    resolveAudioWorkletModuleUrl
};
