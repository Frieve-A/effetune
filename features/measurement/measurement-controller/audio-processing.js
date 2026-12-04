/**
 * Audio processing functionality for the measurement controller
 * 
 * Stability improvements implemented:
 * - Interactive latency hint for better real-time performance
 * - Efficient buffer management with explicit initialization
 * - Robust error handling for all audio connections
 * - Memory leak prevention with proper cleanup
 * - Performance monitoring for processing bottlenecks
 */

import audioUtils from '../audio-utils/index.js';
import {
    prepareMeasurementOutputRoute,
    releaseMeasurementOutputRoute
} from '../audio-utils/output-routing.js';
import i18n from '../i18n.js';
import { activePipelineSnapshot, pipelineRenderFailureKey, renderThroughPipeline } from './pipeline-render.js';
import { createEssCapturePlan, analyzeEssRecording } from '../../../js/utils/measurement-dsp/ess.js';
import { isAndroidHost } from '../../../js/android/bridge.js';
import { captureAndroidBuffer, captureAndroidSweep,
    validateAndroidMeasurementChannels } from '../../../js/android/measurement.js';
import { channelIndexOf } from '../audio-utils/channel-selection.js';

const SWEEP_START_DELAY_SECONDS = 0.05;
const noticedPluginHostSkips = new WeakSet();

export class SweepCancelledError extends Error {
    constructor() {
        super('Measurement cancelled');
        this.name = 'SweepCancelledError';
    }
}

export class NativeMeasurementInterruptedError extends Error {
    constructor() {
        super(i18n.t('error:measurementInterrupted'));
        this.name = 'NativeMeasurementInterruptedError';
    }
}

// A native capture that fails without a user cancel was stopped by the host, e.g. when
// another app takes the audio devices.
async function interruptedOnFailure(capture, signal) {
    try {
        return await capture;
    } catch (error) {
        signal.throwIfAborted();
        if (error.code === 'pipelineClipping') throw error;
        console.error('Native measurement stopped:', error);
        throw new NativeMeasurementInterruptedError();
    }
}

function clearSweepTimers(elements) {
    if (!elements) return;
    for (const key of ['preRollTimer', 'playbackSafetyTimer', 'finishTimer', 'finalSafetyTimer']) {
        if (elements[key]) clearTimeout(elements[key]);
        elements[key] = null;
    }
    if (elements.checkInterval) clearInterval(elements.checkInterval);
    elements.checkInterval = null;
}
function scheduledPlaybackFrameForTime(time, sampleRate) {
    return Math.round(time * sampleRate);
}

function outputTimeReferenceForRoute(route, timing = null) {
    if (route?.mode === 'media-element') return 'media-element';
    if (route?.mode !== 'direct' ||
        !Number.isSafeInteger(timing?.scheduledPlaybackFrame) ||
        !Number.isSafeInteger(timing?.captureStartFrame) ||
        timing.scheduledPlaybackFrame < 0 || timing.captureStartFrame < 0) {
        return 'unknown';
    }
    return 'audio-context';
}

function repeatedSweepLength(sweepBuffer, repeatCount) {
    return (sweepBuffer.length + (sweepBuffer.tailSamples || 0)) * repeatCount;
}

// Writes each sweep channel, scaled by `gain`, once per ESS repetition. Targets without
// a matching sweep channel stay silent.
function writeRepeatedSweep(targets, sweepBuffer, repeatCount, gain = 1) {
    const intervalSamples = sweepBuffer.length + (sweepBuffer.tailSamples || 0);
    targets.forEach((target, channel) => {
        let sourceChannel = sweepBuffer.channels[channel];
        if (!(sourceChannel instanceof Float32Array) || sourceChannel.length !== sweepBuffer.length) {
            return;
        }
        if (gain !== 1) sourceChannel = sourceChannel.map(sample => sample * gain);
        for (let repeat = 0; repeat < repeatCount; repeat++) {
            target.set(sourceChannel, repeat * intervalSamples);
        }
    });
}

function createRepeatedSweepAudioBuffer(
    audioContext,
    sweepBuffer,
    repeatCount,
    outputChannels,
    sampleRate
) {
    const combinedSweepBuffer = audioContext.createBuffer(
        outputChannels,
        repeatedSweepLength(sweepBuffer, repeatCount),
        sampleRate
    );
    writeRepeatedSweep(
        Array.from({ length: outputChannels }, (_, channel) => combinedSweepBuffer.getChannelData(channel)),
        sweepBuffer,
        repeatCount
    );
    return combinedSweepBuffer;
}

function peakAbsolute(channels) {
    let peak = 0;
    for (const channel of channels) {
        for (let i = 0; i < channel.length; i++) {
            const sample = channel[i] < 0 ? -channel[i] : channel[i];
            if (sample > peak) peak = sample;
        }
    }
    return peak;
}

// Renders the repeated sweep, with the signal level baked in, through the handed-over
// effect pipeline and returns a playback buffer that maps every pipeline output 1:1 to
// a device channel, or null when the rendered signal would clip. Pipeline input i
// receives sweep channel i.
async function createPipelineSweepAudioBuffer(controller, audioContext, sweepBuffer, repeatCount,
    outputChannels, signalLevel, signal) {
    const snapshot = activePipelineSnapshot(controller);
    const length = repeatedSweepLength(sweepBuffer, repeatCount);
    const input = Array.from({ length: snapshot.channelCount }, () => new Float32Array(length));
    writeRepeatedSweep(input, sweepBuffer, repeatCount, Math.pow(10, signalLevel / 20));
    const rendered = await controller.renderPipelineSignal(input, signal);
    if (peakAbsolute(rendered) > 1) return null;
    const buffer = audioContext.createBuffer(outputChannels, length, audioContext.sampleRate);
    rendered.forEach((channel, index) => buffer.getChannelData(index).set(channel));
    return buffer;
}

const AudioProcessing = {
    /**
     * Render test-signal channels offline through the handed-over effect pipeline.
     * The input arrays are transferred to the worker and must not be reused.
     */
    async renderPipelineSignal(input, signal) {
        const { snapshot } = this.pipelineHandoff;
        const measurement = this.currentMeasurement;
        let skippedPluginHost = false;
        const rendered = await renderThroughPipeline(snapshot, input, {
            signal,
            onPluginHostSkipped: () => { skippedPluginHost = true; }
        });
        if (skippedPluginHost && measurement) {
            // The UI manager imports the controller that installs this mixin.
            const { default: uiManager } = await import('../ui/ui-manager.js');
            if (!signal?.aborted && this.currentMeasurement === measurement && this.pipelineHandoff?.snapshot === snapshot &&
                !noticedPluginHostSkips.has(measurement)) {
                noticedPluginHostSkips.add(measurement);
                uiManager.showNotification(i18n.t('help:effectPipelineVst3SomeSkipped'));
            }
        }
        return rendered;
    },

    createSweepMeasurementResult(processed, details) {
        return {
            ...details,
            impulseResponse: processed.impulseResponse,
            irValid: processed.irValid,
            onsetIndex: processed.onsetIndex,
            prerollSamples: processed.prerollSamples,
            trimStartSamples: processed.trimStartSamples,
            outputTimeReference: processed.outputTimeReference,
            sweepLimited: processed.sweepLimited,
            peakDb: processed.peakDb,
            refScale: processed.refScale,
            acquisitionMethod: processed.acquisitionMethod,
            harmonicAnalysis: processed.harmonicAnalysis,
            ...(processed.recordingGaps ? { recordingGaps: processed.recordingGaps } : {})
        };
    },

    async recordNativePlayback({ outputChannel, explicitOutputChannels, createPlayback, finish, stopWhen, onCaptureStart }) {
        const abort = new AbortController();
        this.nativeMeasurementAbort = abort;
        const elements = {};
        const cancelAnalysis = () => elements.cancelAnalysis?.();
        abort.signal.addEventListener('abort', cancelAnalysis, { once: true });
        try {
            const outputChannels = audioUtils.nativeMeasurement.session?.outputChannels || 0;
            if (!outputChannels || (channelIndexOf(outputChannel) ?? 0) >= outputChannels ||
                explicitOutputChannels > outputChannels || activePipelineSnapshot(this)?.channelCount > outputChannels) {
                throw new Error(i18n.t('error:measurementDevicesUnavailable'));
            }
            const { buffer, gain } = await createPlayback(audioUtils.audioContext, outputChannels, elements);
            abort.signal.throwIfAborted();
            const capture = await interruptedOnFailure(audioUtils.nativeMeasurement.record(
                buffer, gain, stopWhen?.overload, abort.signal, onCaptureStart), abort.signal);
            abort.signal.throwIfAborted();
            const peak = peakAbsolute([capture.recording]);
            if (stopWhen && capture.overloadStopped) stopWhen.overloadStopped = true;
            const result = await finish(capture.recording, { outputRoute: { mode: 'direct' },
                scheduledPlaybackFrame: capture.playbackStartFrame, captureStartFrame: capture.captureStartFrame,
                hasOverload: capture.overloadStopped || peak >= 0.999,
                maxSignalLevel: peak > 0 ? 20 * Math.log10(peak) : -Infinity, sampleRate: capture.sampleRate }, elements);
            abort.signal.throwIfAborted();
            return result;
        } finally {
            abort.signal.removeEventListener('abort', cancelAnalysis);
            if (this.nativeMeasurementAbort === abort) this.nativeMeasurementAbort = null;
        }
    },

    /**
     * Active audio elements for the current sweep
     */
    activeSweepElements: {
        source: null,
        gainNode: null,
        recordNode: null,
        analyzer: null,
        checkInterval: null,
        audioElement: null,
        mediaStreamDestination: null
    },
    
    /**
     * Playback sweep and record input simultaneously
     * @param {Object} sweepBuffer - Sweep signal buffer object with left and right channels
     * @returns {Object} Measurement result with impulse response and overload flag
     */
    async playAndRecordSweep(sweepBuffer, outputChannel = this.measurementConfig.outputChannel, explicitOutputChannels) {
        if (isAndroidHost()) {
            const abort = new AbortController();
            this.nativeMeasurementAbort = abort;
            const elements = {};
            const cancelAnalysis = () => elements.cancelAnalysis?.();
            abort.signal.addEventListener('abort', cancelAnalysis, { once: true });
            const averagingCount = Number(this.measurementConfig.averaging);
            const levelDb = Number(document.getElementById('noiseLevel').value);
            try {
                const capture = await interruptedOnFailure(captureAndroidSweep(sweepBuffer, { repetitions: averagingCount,
                    levelDb, outputChannelCount: this.measurementConfig.outputChannelCount, effectPipeline: Boolean(activePipelineSnapshot(this)),
                    channel: audioUtils.selectedInputChannel, signal: abort.signal,
                    onCaptureStart: duration => this.startChannelLevelGraph(duration) }), abort.signal);
                abort.signal.throwIfAborted();
                const hasOverload = capture.recording.some(sample => Math.abs(sample) >= 0.999);
                const processed = await this.processRecordedBuffer(capture.recording, sweepBuffer,
                    averagingCount, capture.sampleRate, { levelDb }, elements);
                abort.signal.throwIfAborted();
                return this.createSweepMeasurementResult(processed, {
                    frequencyResponse: processed.frequencyResponse, hasOverload,
                    fullRecording: null, sampleRate: capture.sampleRate
                });
            } catch (error) {
                if (error.code !== 'pipelineClipping') throw error;
                this.showErrorNotification(i18n.t('error:pipelineClipping'));
                throw new SweepCancelledError();
            } finally {
                abort.signal.removeEventListener('abort', cancelAnalysis);
                if (this.nativeMeasurementAbort === abort) this.nativeMeasurementAbort = null;
            }
        }
        const averagingCount = parseInt(this.measurementConfig.averaging);
        // Get the current signal level setting
        const signalLevel = parseFloat(document.getElementById('noiseLevel').value);
        console.log(`Using signal level: ${signalLevel} dB`);
        const capturePlan = createEssCapturePlan(sweepBuffer, averagingCount);
        return this.recordPlayback({
            outputChannel,
            explicitOutputChannels,
            onCaptureStart: duration => this.startChannelLevelGraph(duration),
            createPlayback: async (audioContext, outputChannels, elements) => {
                if (!activePipelineSnapshot(this)) {
                    return {
                        buffer: createRepeatedSweepAudioBuffer(audioContext, sweepBuffer,
                            capturePlan.repeatCount, outputChannels, audioContext.sampleRate),
                        gain: Math.pow(10, signalLevel / 20)
                    };
                }
                const abort = new AbortController();
                elements.cancelAnalysis = () => abort.abort();
                let buffer = null;
                let failureKey = null;
                try {
                    buffer = await createPipelineSweepAudioBuffer(this, audioContext,
                        sweepBuffer, capturePlan.repeatCount, outputChannels, signalLevel, abort.signal);
                    if (!buffer) failureKey = 'error:pipelineClipping';
                } catch (error) {
                    if (!abort.signal.aborted) {
                        console.error('The sweep could not be rendered through the effect pipeline:', error);
                        failureKey = pipelineRenderFailureKey(error);
                    }
                } finally {
                    elements.cancelAnalysis = null;
                }
                if (abort.signal.aborted) throw new SweepCancelledError();
                if (failureKey) {
                    this.showErrorNotification(i18n.t(failureKey));
                    throw new SweepCancelledError();
                }
                // The signal level is already part of the rendered buffer.
                return { buffer, gain: 1 };
            },
            finish: async (recording, timing, elements) => {
                // Process the recording to extract the impulse response
                const processStart = performance.now();
                const processed = await this.processRecordedBuffer(recording, sweepBuffer, averagingCount,
                    timing.sampleRate, {
                        outputRoute: timing.outputRoute,
                        scheduledPlaybackFrame: timing.scheduledPlaybackFrame,
                        captureStartFrame: timing.captureStartFrame,
                        levelDb: signalLevel,
                        overloaded: timing.hasOverload
                    }, elements);
                console.log(`Processing: ${(performance.now() - processStart).toFixed(1)}ms`);
                return this.createSweepMeasurementResult(processed, {
                    frequencyResponse: processed.frequencyResponse,
                    hasOverload: timing.hasOverload,
                    maxSignalLevel: timing.maxSignalLevel,
                    fullRecording: null,
                    sampleRate: timing.sampleRate
                });
            }
        });
    },

    /**
     * Play one mono test-signal buffer once on a single output channel, directly (no effect
     * pipeline, no calibration), and return the recording aligned to the buffer start.
     * On the Web path, `stopWhen(chunk)` may end the capture early (see recordPlayback); native
     * hosts apply `stopWhen.overload` instead. The recording then stays zero after the stop.
     * @param {Float32Array} samples - Signal samples, including any trailing silence
     * @returns {Promise<{recording: Float32Array, sampleRate: number}>}
     */
    async playAndRecordBuffer(samples, outputChannel, explicitOutputChannels, { signal, stopWhen, onCaptureStart } = {}) {
        signal?.throwIfAborted();
        const index = channelIndexOf(outputChannel) ?? 0;
        const toSignalBuffer = (width, sampleRate) => ({ length: samples.length, tailSamples: 0, sampleRate,
            channels: Array.from({ length: width }, (_, channel) => channel === index ? samples : null) });
        if (isAndroidHost()) {
            const width = this.measurementConfig.outputChannelCount || 2;
            validateAndroidMeasurementChannels([index], width);
            const abort = new AbortController();
            this.nativeMeasurementAbort = abort;
            const onAbort = () => abort.abort(new SweepCancelledError());
            signal?.addEventListener('abort', onAbort, { once: true });
            try {
                const buffer = toSignalBuffer(width, audioUtils.audioContext.sampleRate);
                const capture = await interruptedOnFailure(captureAndroidBuffer(buffer, {
                    repetitions: 1, levelDb: 0, channel: audioUtils.selectedInputChannel,
                    overload: stopWhen?.overload, signal: abort.signal, onCaptureStart }), abort.signal);
                abort.signal.throwIfAborted();
                if (stopWhen && capture.overloadStopped) stopWhen.overloadStopped = true;
                return capture;
            } finally {
                signal?.removeEventListener('abort', onAbort);
                if (this.nativeMeasurementAbort === abort) this.nativeMeasurementAbort = null;
            }
        }
        const onAbort = () => this.cancelActiveSweep();
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            return await this.recordPlayback({
                outputChannel,
                explicitOutputChannels,
                stopWhen,
                onCaptureStart,
                createPlayback: (audioContext, outputChannels) => ({
                    buffer: createRepeatedSweepAudioBuffer(audioContext,
                        toSignalBuffer(outputChannels, audioContext.sampleRate), 1, outputChannels,
                        audioContext.sampleRate),
                    gain: 1
                }),
                finish: (captured, timing) => {
                    const offset = outputTimeReferenceForRoute(timing.outputRoute, timing) === 'audio-context'
                        ? timing.scheduledPlaybackFrame - timing.captureStartFrame
                        : Math.round(0.5 * timing.sampleRate);
                    const recording = new Float32Array(samples.length);
                    recording.set(captured.subarray(offset, offset + samples.length));
                    return { recording, sampleRate: timing.sampleRate };
                }
            });
        } finally {
            signal?.removeEventListener('abort', onAbort);
        }
    },

    /**
     * Shared Web Audio capture: prepares the output route, plays the buffer returned by
     * `createPlayback(audioContext, outputChannels, elements)` after a 0.5 s pre-roll while
     * recording the measurement input, and resolves with `finish(recording, timing)`. When
     * `stopWhen(chunk)` returns true for a recorded chunk, playback stops and the recording ends early.
     */
    recordPlayback(options) {
        if (audioUtils.nativeMeasurement) {
            return this.recordNativePlayback(options);
        }
        const { outputChannel, explicitOutputChannels, createPlayback, finish, stopWhen, onCaptureStart } = options;
        return new Promise(async (resolve, reject) => {
            const operation = {
                settled: false,
                reject,
                resolve
            };
            let stopRequested = false;
            const settleResolve = value => {
                if (operation.settled) return;
                operation.settled = true;
                if (this.activeSweepOperation === operation) this.activeSweepOperation = null;
                resolve(value);
            };
            const settleReject = error => {
                if (operation.settled) return;
                operation.settled = true;
                if (this.activeSweepOperation === operation) this.activeSweepOperation = null;
                reject(error);
            };
            try {
                // Reset active elements before starting new sweep
                const elements = {
                    source: null,
                    gainNode: null,
                    recordNode: null,
                    analyzer: null,
                    checkInterval: null,
                    preRollTimer: null,
                    playbackSafetyTimer: null,
                    finishTimer: null,
                    finalSafetyTimer: null,
                    audioElement: null,
                    mediaStreamDestination: null,
                    operation
                };
                this.activeSweepElements = elements;
                this.activeSweepOperation = operation;

                const audioContext = audioUtils.audioContext;
                if (!audioContext || audioContext.state !== 'running') {
                    throw new Error('Audio context is not running');
                }

                // Verify that microphone input is working
                if (!audioUtils.microphone) {
                    throw new Error('Microphone input is not initialized. Please check browser settings.');
                }

                console.log(`Audio context state: ${audioContext.state}, sample rate: ${audioContext.sampleRate}Hz`);
                console.log(`Microphone connected: ${audioUtils.microphone !== null}`);

                const sampleRate = audioContext.sampleRate;

                const outputRoute = await prepareMeasurementOutputRoute(
                    audioContext,
                    this.measurementConfig.audioOutputId,
                    outputChannel,
                    {},
                    this.measurementConfig.outputChannelCount ?? explicitOutputChannels
                );
                if (operation.settled || this.activeSweepOperation !== operation) {
                    releaseMeasurementOutputRoute(outputRoute);
                    return;
                }
                const outputChannels = outputRoute.outputChannels;
                elements.audioElement = outputRoute.audioElement;
                elements.mediaStreamDestination = outputRoute.mediaStreamDestination;
                console.log(`Using ${outputChannels}-channel ${outputRoute.mode} measurement output`);

                let playback = null;
                let playbackError = null;
                try {
                    playback = await createPlayback(audioContext, outputChannels, elements);
                } catch (error) {
                    playbackError = error;
                }
                if (operation.settled || this.activeSweepOperation !== operation) {
                    releaseMeasurementOutputRoute(outputRoute);
                    return;
                }
                if (playbackError) throw playbackError;
                const combinedSweepBuffer = playback.buffer;
                const playbackGain = playback.gain;
                const totalPlaybackDuration = combinedSweepBuffer.length / sampleRate;
                console.log(`Total playback: ${totalPlaybackDuration.toFixed(2)}s`);

                // Calculate recording buffer length - match exactly with playback plus some padding
                // Instead of using fixed delays, calculate exact timing:
                // 0.5s pre-roll + isolated ESS repetitions and tails + 0.5s post-roll
                const prePostRollTime = 0.5; // seconds
                const recordBufferLength = Math.ceil(sampleRate * (prePostRollTime + totalPlaybackDuration + prePostRollTime));
                const recordBuffer = new Float32Array(recordBufferLength);

                console.log(`Recording buffer: ${(recordBufferLength/sampleRate).toFixed(2)}s (${recordBufferLength} samples)`);

                // Create analyzer to detect overload
                const analyzer = audioContext.createAnalyser();
                analyzer.fftSize = 2048;
                const analyzerData = new Uint8Array(analyzer.frequencyBinCount);

                // Store analyzer in active elements
                elements.analyzer = analyzer;

                let recordNode;
                let recordingStarted = false;
                let recordIndex = 0;
                let captureStartFrame = null;
                let scheduledPlaybackFrame = null;
                let hasOverload = false;
                let maxSignalLevel = -100; // Variable to track maximum signal level

                // Store reference to this to use in inner functions
                const self = this;

                // Function to update analyzer and check for overload
                const checkOverload = () => {
                    analyzer.getByteTimeDomainData(analyzerData);
                    for (let i = 0; i < analyzerData.length; i++) {
                        if (analyzerData[i] < 5 || analyzerData[i] > 250) {
                            hasOverload = true;
                            break;
                        }
                    }

                    // Get current input level and update maximum value
                    const currentLevel = audioUtils.getInputLevel();
                    maxSignalLevel = Math.max(maxSignalLevel, currentLevel);
                };
                
                // Check if AudioWorklet is supported
                if (!audioUtils.audioWorkletSupported) {
                    console.error('AudioWorklet is not supported in this browser');
                    this.stopSweepPlayback(operation);
                    settleReject(new Error('AudioWorklet not supported'));
                    return;
                }
                
                try {
                    console.log('Using AudioWorkletNode for recording');
                    
                    // Create recorder worklet node
                    recordNode = await audioUtils.createRecorderWorkletNode(
                        null // Device and channel selection are handled by the shared input route.
                    );
                    if (operation.settled || this.activeSweepOperation !== operation) {
                        try {
                            recordNode?.port?.postMessage({ command: 'stop' });
                            recordNode?.disconnect();
                        } catch (_) {
                            // The abandoned recorder may already be disconnected.
                        }
                        releaseMeasurementOutputRoute(outputRoute);
                        return;
                    }
                    
                    if (!recordNode) {
                        throw new Error('Failed to create recorder worklet node');
                    }
                    
                    // Store in class variable for later cleanup
                    this.recorderNode = recordNode;
                    // Store in active elements
                    elements.recordNode = recordNode;
                    
                    // Set up message handling
                    recordNode.port.onmessage = (event) => {
                        if (event.data.status === 'started') {
                            recordingStarted = true;
                            console.log('Recording started');
                        } else if (event.data.status === 'capture-frame') {
                            captureStartFrame = event.data.startFrame;
                        } else if (event.data.buffer) {
                            // Received audio data from worklet
                            const incomingBuffer = event.data.buffer;
                            // Ensure buffer is a Float32Array
                            const bufferArray = incomingBuffer instanceof Float32Array ? incomingBuffer : new Float32Array(incomingBuffer);
                            // Copy incoming buffer to record buffer at correct position
                            // Use more efficient array copy
                            const copyLength = Math.min(bufferArray.length, recordBuffer.length - recordIndex);
                            if (copyLength > 0) {
                                recordBuffer.set(bufferArray.subarray(0, copyLength), recordIndex);
                                recordIndex += copyLength;
                            }
                            if (!stopRequested && stopWhen?.(bufferArray)) {
                                // Silence the output now; the next check ends the recording.
                                stopRequested = true;
                                this.cleanupSweepOutput(operation);
                            }
                        } else if (event.data.status === 'stopped' || event.data.status === 'complete') {
                            console.log(`Recording ${event.data.status} with ${event.data.buffer?.length || 0} samples`);
                            if (event.data.buffer) {
                                // Copy remaining buffer if any
                                const incomingBuffer = event.data.buffer;
                                // Ensure buffer is a Float32Array
                                const bufferArray = incomingBuffer instanceof Float32Array ? incomingBuffer : new Float32Array(incomingBuffer);
                                // Use more efficient array copy
                                const copyLength = Math.min(bufferArray.length, recordBuffer.length - recordIndex);
                                if (copyLength > 0) {
                                    recordBuffer.set(bufferArray.subarray(0, copyLength), recordIndex);
                                    recordIndex += copyLength;
                                }
                            }
                        }
                    };
                    
                    // Verify microphone is not null before trying to connect
                    if (!audioUtils.channelGain) {
                        throw new Error('Measurement input is unavailable. Please check the selected input device.');
                    }
                    
                    console.log('Connecting microphone to recorder node');
                    // The shared input route applies Left, Right, or Both exactly
                    // once, so level adjustment and recording observe the same mono signal.
                    try {
                        audioUtils.channelGain.connect(recordNode);
                        audioUtils.channelGain.connect(analyzer);
                    } catch (connectError) {
                        throw new Error(`Failed to connect microphone: ${connectError.message}`);
                    }
                    
                    // Connect recorder node to destination (needed for WebAudio to work correctly)
                    recordNode.connect(audioContext.destination);
                    
                    // Start recording
                    recordNode.port.postMessage({ command: 'start' });
                    
                } catch (err) {
                    console.error('Failed to create AudioWorkletNode:', err);
                    this.stopSweepPlayback(operation);
                    settleReject(err);
                    return;
                }
                
                // Share the actual capture span, including every ESS tail and pre/post-roll.
                onCaptureStart?.(recordBufferLength / sampleRate);

                // Track timing
                let startTime = 0;
                let playbackStarted = false;
                let playbackEnded = false;
                
                // Start playback with pre-roll delay
                elements.preRollTimer = setTimeout(() => {
                    if (operation.settled || this.activeSweepOperation !== operation) return;
                    try {
                        // Make sure audio context is still running
                        if (audioContext.state !== 'running') {
                            console.log('Resuming audio context before playback');
                            audioContext.resume();
                        }
                        
                        // Create audio source
                        const source = audioContext.createBufferSource();
                        source.buffer = combinedSweepBuffer;
                        
                        // Create gain node for output level control
                        const gainNode = audioContext.createGain();
                        
                        gainNode.gain.value = playbackGain;
                        gainNode.channelCount = outputChannels;
                        gainNode.channelCountMode = 'explicit';
                        gainNode.channelInterpretation = 'discrete';
                        
                        // Connect source -> gain -> output
                        source.connect(gainNode);
                        gainNode.connect(outputRoute.destination);
                        
                        // Store source and gain node in active elements
                        elements.source = source;
                        elements.gainNode = gainNode;
                        
                        // Track when playback starts
                        startTime = audioContext.currentTime;
                        const scheduledPlaybackTime = startTime + SWEEP_START_DELAY_SECONDS;
                        scheduledPlaybackFrame = scheduledPlaybackFrameForTime(
                            scheduledPlaybackTime,
                            sampleRate
                        );
                        playbackStarted = true;
                        console.log(`Playback started at ${startTime}`);
                        
                        // Schedule playback start slightly in the future for better stability
                        source.start(scheduledPlaybackTime);
                        
                        // Track when playback ends
                        source.onended = () => {
                            playbackEnded = true;
                            console.log(`Playback ended at ${audioContext.currentTime}, duration: ${audioContext.currentTime - startTime}s`);
                        };
                        
                        // Safety timeout in case onended doesn't fire
                        elements.playbackSafetyTimer = setTimeout(() => {
                            if (operation.settled || this.activeSweepOperation !== operation) return;
                            if (!playbackEnded) {
                                playbackEnded = true;
                                console.log(`Forcing playback end at ${audioContext.currentTime}, duration: ${audioContext.currentTime - startTime}s`);
                            }
                        }, (totalPlaybackDuration + 0.5) * 1000);
                    } catch (error) {
                        console.error('Error starting playback:', error);
                        playbackEnded = true; // Mark as ended to trigger cleanup
                    }
                    
                }, prePostRollTime * 1000);
                
                // Setup a periodic check for analyzing the recording
                const checkInterval = setInterval(() => {
                    // Update the analyzer info
                    checkOverload();
                    
                    // If playback has ended and we've recorded enough post-roll samples or record buffer is full
                    if ((playbackEnded && audioContext.currentTime > startTime + totalPlaybackDuration + prePostRollTime) ||
                        recordIndex >= recordBuffer.length || stopRequested) {
                        
                        clearInterval(checkInterval);
                        
                        // Stop the recording
                        recordNode.port.postMessage({ command: 'stop' });
                        
                        // Small delay to ensure all audio data is received
                        elements.finishTimer = setTimeout(() => {
                            finishRecording();
                        }, 500);
                    }
                }, 100);
                
                // Store interval in active elements
                elements.checkInterval = checkInterval;
                
                // Function to clean up and process the recording
                const finishRecording = async () => {
                    if (operation.settled || this.activeSweepOperation !== operation) return;
                    clearSweepTimers(elements);
                    // Clean up audio nodes
                    try {
                        if (recordNode && recordNode.port) {
                            recordNode.port.onmessage = null; // Remove event listener
                            recordNode.disconnect();
                        }
                        if (analyzer) {
                            analyzer.disconnect();
                        }
                        self.cleanupSweepOutput(operation);
                        // Clear active elements references
                        elements.recordNode = null;
                        elements.analyzer = null;
                        elements.checkInterval = null;
                        self.recorderNode = null;
                    } catch (e) {
                        console.error("Error during cleanup:", e);
                    }
                    
                    console.log(`Recording completed: ${recordIndex}/${recordBuffer.length} samples, max level: ${maxSignalLevel.toFixed(1)}dB`);
                    
                    // Create a properly sized buffer with the recorded data
                    let finalBuffer;
                    if (recordIndex < recordBuffer.length) {
                        finalBuffer = new Float32Array(recordIndex);
                        finalBuffer.set(recordBuffer.subarray(0, recordIndex));
                    } else {
                        finalBuffer = recordBuffer;
                    }

                    try {
                        const result = await finish(finalBuffer, { outputRoute, scheduledPlaybackFrame,
                            captureStartFrame, hasOverload, maxSignalLevel, sampleRate }, elements);
                        finalBuffer = null;
                        if (operation.settled || this.activeSweepOperation !== operation) return;
                        settleResolve(result);
                    } catch (error) {
                        finalBuffer = null;
                        console.error('Recorded sweep processing failed:', error);
                        settleReject(error);
                    }
                };
                
                // Final safety timeout
                elements.finalSafetyTimer = setTimeout(() => {
                    if (operation.settled || this.activeSweepOperation !== operation) return;
                    if (!playbackEnded || recordingStarted) {
                        console.warn(`Recording timeout after ${2 * (prePostRollTime + totalPlaybackDuration)}s`);
                        
                        // Clean up
                        try {
                            if (recordNode) {
                                recordNode.disconnect();
                            }
                            analyzer.disconnect();
                        } catch (e) {
                            console.error("Error during cleanup:", e);
                        }
                        this.stopSweepPlayback(operation);
                        settleReject(new Error('Recording timeout'));
                    }
                }, 2 * (prePostRollTime + totalPlaybackDuration) * 1000);
                
            } catch (error) {
                this.stopSweepPlayback(operation);
                settleReject(error);
            }
        });
    },
    
    /**
     * Process the recorded buffer to get impulse response
     * @param {Float32Array} recordBuffer - Full recorded buffer
     * @param {Object} sweep - Generated ESS excitation and inverse filter
     * @param {number} averagingCount - Number of repetitions
     * @param {number} sampleRate - Sample rate in Hz
     * @returns {Promise<Object>} Linear impulse response and optional harmonic analysis
     */
    async processRecordedBuffer(recordBuffer, sweep, averagingCount, sampleRate, timing = null, elements = null) {
        const outputTimeReference = outputTimeReferenceForRoute(timing?.outputRoute, timing);
        const settings = {
            repetitions: averagingCount,
            playbackOffsetSamples: outputTimeReference === 'audio-context'
                ? timing.scheduledPlaybackFrame - timing.captureStartFrame
                : Math.round(0.5 * sampleRate),
            outputTimeReference,
            levelDb: timing?.levelDb ?? 0,
            overloaded: Boolean(timing?.overloaded),
            calibration: this.interfaceCalibrationImpulseResponse || null
        };
        let processed;
        if (typeof Worker === 'undefined') {
            // Node test harnesses exercise the same pure analysis used in the browser worker.
            if (typeof window !== 'undefined') throw new Error('Measurement analysis worker unavailable');
            processed = analyzeEssRecording(recordBuffer, sweep, settings);
        } else {
            processed = await new Promise((resolve, reject) => {
                const worker = new Worker(new URL('../../../js/utils/measurement-dsp/analysis-worker.js', import.meta.url), { type: 'module' });
                let settled = false;
                const finish = (error, result) => {
                    if (settled) return;
                    settled = true;
                    worker.terminate();
                    if (elements?.cancelAnalysis === cancel) elements.cancelAnalysis = null;
                    if (error) reject(error); else resolve(result);
                };
                const cancel = () => finish(new SweepCancelledError());
                if (elements) elements.cancelAnalysis = cancel;
                worker.onmessage = ({ data }) => finish(data.error ? new Error('Measurement analysis failed') : null, data.result);
                worker.onerror = error => finish(error);
                try {
                    worker.postMessage({ id: 1, type: 'ess', record: { recording: recordBuffer, sweep }, settings }, [recordBuffer.buffer]);
                } catch (error) {
                    finish(error);
                }
            });
        }
        return { ...processed, impulseResponse: processed.data, analysisImpulseResponse: processed.data,
            sweepLimited: true };
    },

    cleanupSweepOutput(operation) {
        const elements = this.activeSweepElements;
        if (!operation || this.activeSweepOperation !== operation ||
            elements?.operation !== operation) return false;

        if (elements.source) {
            try {
                elements.source.stop();
            } catch (_) {
                // The source may already have ended.
            }
            try {
                elements.source.disconnect();
            } catch (error) {
                console.warn('Error disconnecting sweep source:', error);
            }
            elements.source = null;
        }

        if (elements.gainNode) {
            try {
                elements.gainNode.disconnect();
            } catch (error) {
                console.warn('Error disconnecting gain node:', error);
            }
            elements.gainNode = null;
        }

        releaseMeasurementOutputRoute({
            audioElement: elements.audioElement,
            mediaStreamDestination: elements.mediaStreamDestination
        });
        elements.audioElement = null;
        elements.mediaStreamDestination = null;
        return true;
    },

    /**
     * Stop active sweep playback
     * This is used to clean up active sweep playback when measurement is cancelled
     */
    stopSweepPlayback(operation) {
        const elements = this.activeSweepElements;
        if (!operation || this.activeSweepOperation !== operation ||
            elements?.operation !== operation) return false;
        console.log('Stopping active sweep playback');
        
        // Clean up active elements
        if (elements) {
            clearSweepTimers(elements);
            elements.cancelAnalysis?.();
            this.cleanupSweepOutput(operation);
            
            // Clean up other elements
            if (elements.analyzer) {
                try {
                    elements.analyzer.disconnect();
                } catch (e) {
                    console.warn('Error disconnecting analyzer:', e);
                }
                elements.analyzer = null;
            }
            
            if (elements.recordNode) {
                const recordNode = elements.recordNode;
                try {
                    recordNode.port.postMessage({ command: 'stop' });
                    recordNode.disconnect();
                } catch (e) {
                    console.warn('Error stopping record node:', e);
                }
                elements.recordNode = null;
                if (this.recorderNode === recordNode) {
                    this.recorderNode = null;
                }
            }
            
            if (elements.checkInterval) {
                clearInterval(elements.checkInterval);
                elements.checkInterval = null;
            }
            
            console.log('Sweep playback stopped successfully');
        }
        return true;
    },

    cancelActiveSweep() {
        this.nativeMeasurementAbort?.abort(new SweepCancelledError());
        const operation = this.activeSweepOperation;
        if (operation && !operation.settled) {
            operation.settled = true;
            operation.reject(new SweepCancelledError());
        }
        this.stopSweepPlayback(operation);
        if (this.activeSweepOperation === operation) this.activeSweepOperation = null;
    }
};

export default AudioProcessing;
export {
    createRepeatedSweepAudioBuffer,
    createPipelineSweepAudioBuffer,
    scheduledPlaybackFrameForTime,
    outputTimeReferenceForRoute
};
