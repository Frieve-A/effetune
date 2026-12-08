import {
    ANALYSIS_QUANTUM_SIZE,
    ANALYSIS_TAIL_WINDOW_SAMPLES,
    alignToQuantum,
    areRouteTailsSettled,
    buildAnalysisResult,
    buildCombinedAnalysisResult,
    convolveImpulseResponses,
    placeSpeakerResponses,
    sumAlignedImpulseResponses,
    calculatePeriodResidualDb,
    periodicResidualNeedsWarning,
    recoverMlsImpulseResponse,
    recoverTspImpulseResponse
} from './analysis-core.js';
import {
    generateMlsSequence,
    levelDbToAmplitude,
    normalizeMeasurementSettings,
    PIPELINE_ANALYZER_MLS_LENGTHS,
    PIPELINE_ANALYZER_TSP_LENGTHS
} from './mls.js';
import { generateTspSequence } from './tsp.js';
import { createEssSignal, createEssCapturePlan, analyzeEssRecording } from '../utils/measurement-dsp/ess.js';
import { analyzeDistortion, analyzeWaterfall } from '../utils/measurement-dsp/analysis.js';
import { limitTail } from '../audio/midi-offline.js';
import '../../plugins/multires-spectrum.js';

const PREPARATION_TIMEOUT_MS = 10000;
const WORKLET_PROCESSOR_URL = new URL('../../plugins/audio-processor.js', import.meta.url).href;
const DENORMAL_NOISE_OUTPUT_LIMIT_DB = -288;
const DENORMAL_NOISE_OUTPUT_LIMIT = 10 ** (DENORMAL_NOISE_OUTPUT_LIMIT_DB / 20);

let capturedProcessorClass = null;
let activePortFactory = null;

class AnalysisWorkerError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'AnalysisWorkerError';
        this.code = code;
    }
}

class AnalyzerWorkletPort {
    constructor(onPost) {
        this.onmessage = null;
        this.onPost = onPost;
    }

    postMessage(message, transfer = []) {
        this.onPost(message, transfer);
    }
}

class AnalyzerAudioWorkletProcessor {
    constructor() {
        if (typeof activePortFactory !== 'function') {
            throw new Error('Analyzer worklet port is not initialized');
        }
        this.port = activePortFactory();
    }
}

function installWorkletGlobals(sampleRate) {
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
        throw new TypeError('Analyzer sample rate must be a positive integer');
    }
    globalThis.sampleRate = sampleRate;
    globalThis.currentTime = 0;
    globalThis.AudioWorkletProcessor = AnalyzerAudioWorkletProcessor;
    globalThis.registerProcessor = (name, constructor) => {
        if (name === 'plugin-processor') capturedProcessorClass = constructor;
    };
}

function messageKey(pluginId, slot) {
    return `${pluginId}:${slot}`;
}

function latestMessage(messages, predicate) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        if (predicate(messages[index])) return messages[index];
    }
    return null;
}

export class PluginProcessorHost {
    constructor(ProcessorClass, options = {}) {
        this.messages = [];
        this.waiters = new Set();
        this.audioUnitPort = options.audioUnitPort;
        this.audioUnitPending = new Map();
        this.audioUnitTails = new Map();
        if (this.audioUnitPort) this.audioUnitPort.onmessage = ({ data }) => this.receiveAudioUnit(data);
        this.samplePort = options.samplePort;
        this.samplePending = new Map();
        if (this.samplePort) this.samplePort.onmessage = ({ data }) => {
            if (data.type === 'sampleSupplyDone') {
                const pending = this.samplePending.get(data.pluginId);
                if (pending?.generation !== data.generation) return;
                this.samplePending.delete(data.pluginId);
                if (data.ok !== true) this.sampleError = new AnalysisWorkerError('asset-unavailable', 'Instrument sample supply failed');
                pending.complete(data.ok === true);
            } else this.send(data);
        };
        activePortFactory = () => new AnalyzerWorkletPort(
            (message, transfer) => this.handleProcessorMessage(message, transfer)
        );
        try {
            this.processor = new ProcessorClass({
                processorOptions: {
                    initialOutputChannelCount: options.channelCount,
                    lowLatencyMode: true,
                    offlineAudioUnits: Boolean(this.audioUnitPort)
                }
            });
            this.processor.audioLevelMonitoring.SILENCE_DURATION = Number.POSITIVE_INFINITY;
            this.processor.audioLevelMonitoring.isSleepMode = false;
        } finally {
            activePortFactory = null;
        }
    }

    handleProcessorMessage(message, transfer = []) {
        if (this.samplePort) {
            if (message.type === 'sfzStreamRequests' || message.type === 'sfzStreamPagesPublished') {
                this.samplePort.postMessage(message);
                return;
            }
            if (message.type === 'sfzStreamReady' || message.type === 'sfzStreamPollNeeded') {
                if (this.samplePending.has(message.pluginId)) return;
                let complete;
                const promise = new Promise(resolve => { complete = resolve; });
                this.samplePending.set(message.pluginId, { generation: message.generation, complete, promise });
                this.samplePort.postMessage(message);
                return;
            }
        }
        if (this.audioUnitPort && ['iosAudioUnitPrepare', 'iosAudioUnitRender', 'iosAudioUnitRetire'].includes(message?.type)) {
            if (message.type !== 'iosAudioUnitRetire') {
                const key = audioUnitRequestKey(message);
                let complete;
                const promise = new Promise(resolve => { complete = resolve; });
                this.audioUnitPending.set(key, { promise, complete });
            }
            this.audioUnitPort.postMessage(message, transfer);
            return;
        }
        this.messages.push(message);
        if (message?.type === 'dspTelemetry' && message.packet instanceof ArrayBuffer) {
            queueMicrotask(() => this.send({ type: 'dspTelemetryReturn', packet: message.packet }));
        }
        for (const waiter of [...this.waiters]) {
            if (!waiter.predicate(message)) continue;
            this.waiters.delete(waiter);
            clearTimeout(waiter.timer);
            waiter.resolve(message);
        }
        return transfer;
    }

    receiveAudioUnit(data) {
        const key = audioUnitRequestKey(data);
        const pending = this.audioUnitPending.get(key);
        if (pending && data.type === 'iosAudioUnitPrepared') this.audioUnitTails.set(data.id, data.nativeTail ?? null);
        if (data.type === 'iosAudioUnitPrepared' && !Number.isInteger(data.nativeLatency)) {
            this.audioUnitError = new AnalysisWorkerError('plugin-host-failed', 'An Audio Unit could not be rendered');
            // A failed native session also retires any batch that was rendering.
            const prefix = `${data.id}:${data.generation}:`;
            for (const [key, entry] of this.audioUnitPending) if (key.startsWith(prefix)) {
                this.audioUnitPending.delete(key);
                entry.complete();
            }
        }
        if (!pending && !this.audioUnitError) return;
        this.audioUnitPending.delete(key);
        this.send(data);
        pending?.complete();
    }

    async waitForAudioUnits() {
        while (this.audioUnitPending.size && !this.audioUnitError) {
            await Promise.all([...this.audioUnitPending.values()].map(entry => entry.promise));
        }
        if (this.audioUnitError) throw this.audioUnitError;
    }

    send(message) {
        this.processor.port.onmessage({ data: message });
    }

    waitFor(predicate, timeoutMs = PREPARATION_TIMEOUT_MS) {
        const existing = latestMessage(this.messages, predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((resolve, reject) => {
            const waiter = {
                predicate,
                resolve,
                timer: setTimeout(() => {
                    this.waiters.delete(waiter);
                    reject(new Error('Processor preparation timed out'));
                }, timeoutMs)
            };
            this.waiters.add(waiter);
        });
    }

    processBlock(inputChannels) {
        const channelCount = inputChannels.length;
        const outputChannels = Array.from(
            { length: channelCount },
            () => new Float32Array(ANALYSIS_QUANTUM_SIZE)
        );
        const keepAlive = this.processor.process([[...inputChannels]], [[...outputChannels]], {});
        if (keepAlive !== true) throw new Error('Shared processor stopped during analysis');
        if (!this.audioUnitPort && !this.samplePort) return outputChannels;
        return this.waitForAudioUnits().then(async () => {
            if (this.sampleError) throw this.sampleError;
            const pending = [...this.samplePending.values()];
            if (pending.length) {
                let timeout;
                try {
                    const results = await Promise.race([Promise.all(pending.map(item => item.promise)),
                        new Promise(resolve => { timeout = setTimeout(() => resolve([false]), 30000); })]);
                    if (results.some(ok => !ok)) throw new AnalysisWorkerError('asset-unavailable', 'Instrument sample supply failed');
                } finally { clearTimeout(timeout); }
            }
            return outputChannels;
        });
    }

    processZeroBlock(channelCount) {
        return this.processBlock(Array.from(
            { length: channelCount },
            () => new Float32Array(ANALYSIS_QUANTUM_SIZE)
        ));
    }

    async latency() {
        const requestId = 2;
        this.send({ type: 'requestDspLatency', requestId });
        const response = await this.waitFor(message =>
            message?.type === 'dspLatencyResponse' && message.requestId === requestId
        );
        return Number.isSafeInteger(response.samples) && response.samples > 0 ? response.samples : 0;
    }
}

function audioUnitRequestKey({ id, generation, sequence }) {
    return `${id}:${generation}:${sequence ?? 'prepare'}`;
}

// Processes blocks in the offline audio engine through the renderer that owns it (H-22).
// The engine is prepared and reset before the request arrives.
class EngineRelayHost {
    constructor(port) {
        this.port = port;
        this.nextId = 0;
        this.pending = new Map();
        port.onmessage = ({ data }) => {
            const settle = this.pending.get(data?.id);
            if (!settle) return;
            this.pending.delete(data.id);
            settle(data);
        };
    }

    call(message, transfer = []) {
        const id = ++this.nextId;
        return new Promise((resolve, reject) => {
            this.pending.set(id, data => data.type === 'failed'
                ? reject(new AnalysisWorkerError('plugin-host-failed', 'A hosted plug-in stopped the analysis'))
                : resolve(data));
            this.port.postMessage({ ...message, id }, transfer);
        });
    }

    async processBlock(inputChannels) {
        const frames = inputChannels[0].length;
        const planar = new Float32Array(frames * inputChannels.length);
        inputChannels.forEach((channel, index) => planar.set(channel, index * frames));
        const { attachment } = await this.call({ type: 'render', frames, attachment: planar.buffer }, [planar.buffer]);
        const output = new Float32Array(attachment);
        return inputChannels.map((_, index) => output.subarray(index * frames, (index + 1) * frames));
    }

    processZeroBlock(channelCount) {
        return this.processBlock(Array.from(
            { length: channelCount },
            () => new Float32Array(ANALYSIS_QUANTUM_SIZE)
        ));
    }

    async latency() {
        return (await this.call({ type: 'latency' })).samples;
    }
}

export async function createPluginProcessorHost(sampleRate, channelCount, audioUnitPort = null, samplePort = null) {
    if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 16) {
        throw new TypeError('Analyzer channel count must be between one and sixteen');
    }
    installWorkletGlobals(sampleRate);
    if (audioUnitPort) await import('../../plugins/ios-au-renderer.js');
    if (!capturedProcessorClass) await import(WORKLET_PROCESSOR_URL);
    if (!capturedProcessorClass) throw new Error('Shared plugin processor did not register');
    return new PluginProcessorHost(capturedProcessorClass, { channelCount, audioUnitPort, samplePort });
}

// Validates the offline-processing part shared by 'analyze' and 'render' requests.
function validateProcessingSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') throw new TypeError('Analyzer snapshot is missing');
    const { sampleRate, channelCount } = snapshot;
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
        throw new TypeError('Analyzer sample rate is invalid');
    }
    if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > 16) {
        throw new TypeError('Analyzer channel count is invalid');
    }
    if (!Array.isArray(snapshot.plugins) || !Array.isArray(snapshot.processors)) {
        throw new TypeError('Analyzer pipeline snapshot is invalid');
    }
    const expectedBypassPluginIds = snapshot.expectedWasmBypassPluginIds ?? [];
    const expectedBypassReasons = snapshot.expectedWasmBypassReasons ?? [];
    if (!Array.isArray(expectedBypassPluginIds) || !Array.isArray(expectedBypassReasons) ||
        expectedBypassReasons.length !== expectedBypassPluginIds.length ||
        expectedBypassReasons.some(entry => !entry || typeof entry.reason !== 'string' ||
            !expectedBypassPluginIds.includes(entry.pluginId))) {
        throw new TypeError('Analyzer expected WASM bypass reasons are invalid');
    }
}

function validateAnalyzerSnapshot(snapshot) {
    validateProcessingSnapshot(snapshot);
    const { channelCount, inputChannel, outputChannels } = snapshot;
    if (!Number.isInteger(inputChannel) || inputChannel < 0 || inputChannel >= channelCount) {
        throw new TypeError('Analyzer input channel is invalid');
    }
    if (!Array.isArray(outputChannels) || outputChannels.length < 1 || outputChannels.length > 4 ||
        new Set(outputChannels).size !== outputChannels.length ||
        outputChannels.some(channel => !Number.isInteger(channel) || channel < 0 || channel >= channelCount)) {
        throw new TypeError('Analyzer output channels are invalid');
    }
    const normalizedMeasurement = normalizeMeasurementSettings(snapshot.measurementSettings);
    if (!snapshot.measurementSettings || Object.entries(normalizedMeasurement).some(
        ([key, value]) => snapshot.measurementSettings[key] !== value
    )) {
        throw new TypeError('Analyzer measurement settings are invalid');
    }
    const warmupSamples = snapshot.warmupSamples ?? 0;
    if (!Number.isSafeInteger(warmupSamples) || warmupSamples < 0 ||
        warmupSamples % ANALYSIS_QUANTUM_SIZE !== 0) {
        throw new TypeError('Analyzer warm-up must be a whole number of processing quanta');
    }
}

// Warning codes are the kebab-case spelling of the execution capability reason
// (unsupportedSampleRate -> unsupported-sample-rate), so no bypass is reported under
// another reason's code.
function executionBypassWarningCode(reason) {
    return reason.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
}

async function prepareProcessor(host, snapshot) {
    const { channelCount, sampleRate } = snapshot;
    host.send({
        type: 'updateAudioConfig',
        outputChannels: channelCount,
        sampleRate,
        lowLatencyMode: true
    });
    for (const registration of snapshot.processors) {
        if (!registration || typeof registration.pluginType !== 'string' ||
            typeof registration.processor !== 'string') {
            throw new TypeError('Analyzer processor registration is invalid');
        }
        host.send({ type: 'registerProcessor', ...registration });
    }

    const dsp = snapshot.dsp;
    if (dsp) {
        if (!(dsp.module instanceof WebAssembly.Module) && !(dsp.bytes instanceof ArrayBuffer)) {
            throw new TypeError('Analyzer DSP module is invalid');
        }
        host.send({
            type: 'dspModule',
            ...(dsp.module instanceof WebAssembly.Module
                ? { module: dsp.module }
                : { bytes: dsp.bytes }),
            simd: dsp.simd === true
        });
        await host.waitFor(message => message?.type === 'dspReady');
    }

    const enabledTypes = Array.isArray(dsp?.enabledTypes)
        ? dsp.enabledTypes
        : Array.isArray(snapshot.preferredWasmTypes) ? snapshot.preferredWasmTypes : [];
    host.send({ type: 'dspEnableTypes', types: enabledTypes });
    host.send({
        type: 'updatePlugins',
        plugins: snapshot.plugins,
        masterBypass: snapshot.masterBypass === true
    });
    const assets = Array.isArray(snapshot.assets) ? snapshot.assets : [];
    for (const asset of assets) host.send({ type: 'setPluginAsset', ...asset });

    const requiredWasmPluginIds = new Set(snapshot.requiredWasmPluginIds || []);
    // The snapshot announces the reason each WASM plugin is expected to bypass with, so the
    // accepted reasons come from that single source instead of a hard-coded assumption.
    const expectedWasmBypassReasons = new Map(
        (snapshot.expectedWasmBypassReasons || []).map(entry => [entry.pluginId, entry.reason])
    );
    const preferredWasmPluginIds = new Set(snapshot.preferredWasmPluginIds || []);
    if (requiredWasmPluginIds.size > 0 && !dsp) {
        throw new AnalysisWorkerError(
            'wasm-unavailable',
            'A required WebAssembly processor is unavailable'
        );
    }
    const requiredAssets = new Set(assets.map(asset => messageKey(asset.pluginId, asset.slot)));
    const ready = () => {
        for (const pluginId of requiredWasmPluginIds) {
            const state = latestMessage(host.messages, message =>
                message?.type === 'dspExecutionState' && message.pluginId === pluginId
            );
            if (state?.state !== 'active') return false;
        }
        for (const [pluginId, reason] of expectedWasmBypassReasons) {
            const state = latestMessage(host.messages, message =>
                message?.type === 'dspExecutionState' && message.pluginId === pluginId
            );
            if (state?.state !== 'bypassed' || state.reason !== reason) return false;
        }
        for (const key of requiredAssets) {
            const state = latestMessage(host.messages, message =>
                message?.type === 'assetState' &&
                messageKey(message.pluginId, message.slot) === key
            );
            if ((state?.state & 0xff) !== 3) return false;
        }
        for (const pluginId of preferredWasmPluginIds) {
            const state = latestMessage(host.messages, message =>
                message?.type === 'dspExecutionState' && message.pluginId === pluginId
            );
            if (!state || !['active', 'bypassed'].includes(state.state)) return false;
        }
        return true;
    };
    const deadline = performance.now() + PREPARATION_TIMEOUT_MS;
    while (!ready()) {
        if (performance.now() >= deadline) {
            const execution = [...requiredWasmPluginIds].map(pluginId => {
                const state = latestMessage(host.messages, message =>
                    message?.type === 'dspExecutionState' && message.pluginId === pluginId
                );
                return `${pluginId}:${state?.state || 'missing'}:${state?.reason || ''}`;
            });
            for (const pluginId of expectedWasmBypassReasons.keys()) {
                const state = latestMessage(host.messages, message =>
                    message?.type === 'dspExecutionState' && message.pluginId === pluginId
                );
                execution.push(`${pluginId}:${state?.state || 'missing'}:${state?.reason || ''}`);
            }
            const assetStates = [...requiredAssets].map(key => {
                const state = latestMessage(host.messages, message =>
                    message?.type === 'assetState' &&
                    messageKey(message.pluginId, message.slot) === key
                );
                return `${key}:${state?.state ?? 'missing'}`;
            });
            throw new AnalysisWorkerError(
                'preparation-timeout',
                `Processor or asset preparation timed out (${execution.join(', ')}; ` +
                `${assetStates.join(', ')}; pipeline=${host.processor.dspPipelineReady}; ` +
                `dsp=${host.processor.dspLive})`
            );
        }
        await host.processZeroBlock(channelCount);
        const failed = latestMessage(host.messages, message =>
            (message?.type === 'dspExecutionState' && requiredWasmPluginIds.has(message.pluginId) &&
                message.state === 'bypassed') ||
            (message?.type === 'dspExecutionState' &&
                expectedWasmBypassReasons.has(message.pluginId) &&
                message.state !== 'pending' &&
                (message.state !== 'bypassed' ||
                    message.reason !== expectedWasmBypassReasons.get(message.pluginId))) ||
            (message?.type === 'assetLoadRejected' &&
                requiredAssets.has(messageKey(message.pluginId, message.slot)))
        );
        if (failed) {
            throw new AnalysisWorkerError(
                'required-dsp-failed',
                'A required WebAssembly processor or asset was rejected'
            );
        }
    }
    const warnings = [];
    for (const [pluginId, reason] of expectedWasmBypassReasons) {
        warnings.push({
            code: executionBypassWarningCode(reason),
            details: { pluginId, reason }
        });
    }
    for (const pluginId of preferredWasmPluginIds) {
        const state = latestMessage(host.messages, message =>
            message?.type === 'dspExecutionState' && message.pluginId === pluginId
        );
        if (state?.state !== 'active') {
            warnings.push({
                code: 'optional-wasm-fallback',
                details: { pluginId, reason: state?.reason || 'unavailable' }
            });
        }
    }
    return warnings;
}

async function resetProcessorState(host) {
    const requestId = 1;
    host.send({ type: 'resetProcessingState', requestId });
    const acknowledgement = await host.waitFor(message =>
        message?.type === 'processingStateReset' && message.requestId === requestId
    );
    if (acknowledgement.ok !== true) {
        throw new AnalysisWorkerError('reset-failed', 'Processor state could not be reset');
    }
}

// Shared by 'analyze' and 'render': a host loaded with the snapshot pipeline in a reset state.
async function preparePipelineHost(snapshot, audioUnitPort, samplePort) {
    const host = await createPluginProcessorHost(snapshot.sampleRate, snapshot.channelCount, audioUnitPort, samplePort);
    const warnings = await prepareProcessor(host, snapshot);
    if (audioUnitPort) await host.waitForAudioUnits();
    await resetProcessorState(host);
    return { host, warnings };
}

function postProgress(post, token, phase, processedSamples = 0, totalSamples = 0) {
    post({
        type: 'progress',
        activationEpoch: token.activationEpoch,
        runGeneration: token.runGeneration,
        phase,
        processedSamples,
        totalSamples
    });
}

function assertFiniteSelectedOutput(output, outputChannels, frameCount = ANALYSIS_QUANTUM_SIZE) {
    for (const channel of outputChannels) {
        const routeOutput = output[channel];
        for (let frame = 0; frame < frameCount; frame += 1) {
            if (!Number.isFinite(routeOutput[frame])) {
                throw new AnalysisWorkerError(
                    'non-finite-output',
                    'The pipeline produced invalid numeric output'
                );
            }
        }
    }
}

function fillPeriodicInput(target, excitation, processedSamples) {
    const sequenceOffset = processedSamples % excitation.length;
    const available = excitation.length - sequenceOffset;
    if (available >= target.length) {
        target.set(excitation.subarray(sequenceOffset, sequenceOffset + target.length));
        return;
    }
    target.set(excitation.subarray(sequenceOffset));
    target.set(excitation.subarray(0, target.length - available), available);
}

function warning(code, details = {}) {
    return { code, details };
}

export function recommendPeriodicSequenceLength(signalType, knownSpanSamples, currentSequenceLength) {
    if (signalType !== 'mls' && signalType !== 'tsp') {
        throw new TypeError('Periodic recommendation requires MLS or TSP');
    }
    const allowedLengths = signalType === 'tsp'
        ? PIPELINE_ANALYZER_TSP_LENGTHS
        : PIPELINE_ANALYZER_MLS_LENGTHS;
    return allowedLengths.find(length =>
        length > currentSequenceLength &&
        knownSpanSamples <= length - ANALYSIS_TAIL_WINDOW_SAMPLES
    ) || null;
}

export function recommendMlsSequenceLength(knownSpanSamples, currentSequenceLength) {
    return recommendPeriodicSequenceLength('mls', knownSpanSamples, currentSequenceLength);
}

function buildMeasurementMetadata(settings, sampleRate, diagnostics = {}) {
    const base = { ...settings };
    if (settings.signalType === 'impulse') return Object.freeze(base);
    return Object.freeze({
        ...base,
        stabilizationSeconds: settings.stabilizationPeriods * settings.sequenceLength / sampleRate,
        totalStimulusSeconds: (settings.stabilizationPeriods + settings.averagingPeriods) *
            settings.sequenceLength / sampleRate,
        ...diagnostics
    });
}

async function measureImpulse(host, snapshot, settings, post, token) {
    const amplitude = levelDbToAmplitude(settings.levelDb);
    const captureLength = alignToQuantum(settings.sequenceLength);
    const captured = snapshot.outputChannels.map(() => new Float32Array(captureLength));
    let capturedLength = 0;
    postProgress(post, token, 'measuring', 0, captureLength);

    while (capturedLength < captureLength) {
        const input = Array.from(
            { length: snapshot.channelCount },
            () => new Float32Array(ANALYSIS_QUANTUM_SIZE)
        );
        if (capturedLength === 0) input.at(snapshot.inputChannel).fill(amplitude, 0, 1);
        const output = await host.processBlock(input);
        assertFiniteSelectedOutput(output, snapshot.outputChannels);
        for (let route = 0; route < snapshot.outputChannels.length; route += 1) {
            const routeOutput = output[snapshot.outputChannels[route]];
            for (let frame = 0; frame < routeOutput.length; frame += 1) {
                captured[route][capturedLength + frame] = routeOutput[frame] / amplitude;
            }
        }
        capturedLength += ANALYSIS_QUANTUM_SIZE;
        if ((capturedLength / ANALYSIS_QUANTUM_SIZE) % 128 === 0 || capturedLength === captureLength) {
            postProgress(post, token, 'measuring', capturedLength, captureLength);
        }
    }
    return {
        pipelineResponses: captured,
        truncated: !areRouteTailsSettled(
            captured,
            ANALYSIS_TAIL_WINDOW_SAMPLES,
            DENORMAL_NOISE_OUTPUT_LIMIT / amplitude
        ),
        measurement: buildMeasurementMetadata(settings, snapshot.sampleRate),
        warnings: []
    };
}

async function measurePeriodic(host, snapshot, settings, reportedLatency, post, token) {
    const amplitude = levelDbToAmplitude(settings.levelDb);
    const tsp = settings.signalType === 'tsp'
        ? generateTspSequence(settings.sequenceLength, amplitude)
        : null;
    const excitation = tsp?.sequence || generateMlsSequence(settings.sequenceLength, amplitude);
    const conditioningSamples = settings.stabilizationPeriods * settings.sequenceLength;
    const captureSamples = settings.averagingPeriods * settings.sequenceLength;
    const totalSamples = conditioningSamples + captureSamples;
    const means = snapshot.outputChannels.map(
        () => new Float64Array(settings.sequenceLength)
    );
    const deviations = snapshot.outputChannels.map(
        () => new Float64Array(settings.sequenceLength)
    );
    const input = Array.from(
        { length: snapshot.channelCount },
        () => new Float32Array(ANALYSIS_QUANTUM_SIZE)
    );
    postProgress(post, token, 'measuring', 0, totalSamples);
    for (let processed = 0; processed < totalSamples; processed += ANALYSIS_QUANTUM_SIZE) {
        const selectedInput = input.at(snapshot.inputChannel);
        fillPeriodicInput(selectedInput, excitation, processed);
        const output = await host.processBlock(input);
        const validFrames = totalSamples - processed < ANALYSIS_QUANTUM_SIZE
            ? totalSamples - processed
            : ANALYSIS_QUANTUM_SIZE;
        assertFiniteSelectedOutput(output, snapshot.outputChannels, validFrames);
        for (let frame = 0; frame < validFrames; frame += 1) {
            const absolute = processed + frame;
            if (absolute < conditioningSamples) continue;
            const captured = absolute - conditioningSamples;
            const periodIndex = Math.floor(captured / settings.sequenceLength);
            const position = captured % settings.sequenceLength;
            const count = periodIndex + 1;
            for (let route = 0; route < snapshot.outputChannels.length; route += 1) {
                const sample = output[snapshot.outputChannels[route]][frame];
                const delta = sample - means[route][position];
                means[route][position] += delta / count;
                deviations[route][position] += delta * (sample - means[route][position]);
            }
        }
        const completed = processed + validFrames;
        if ((processed / ANALYSIS_QUANTUM_SIZE) % 128 === 0 || completed === totalSamples) {
            postProgress(post, token, 'measuring', completed, totalSamples);
        }
    }

    const assetSupportSamples = Number.isSafeInteger(snapshot.assetSupportSamples) &&
        snapshot.assetSupportSamples >= 1 ? snapshot.assetSupportSamples : 1;
    const knownSpanSamples = assetSupportSamples > reportedLatency + 1
        ? assetSupportSamples
        : reportedLatency + 1;
    const recommendedStabilizationPeriods = Math.max(
        1,
        Math.ceil(knownSpanSamples / settings.sequenceLength),
        Math.ceil(4 * snapshot.sampleRate / settings.sequenceLength)
    );
    const warnings = [];
    if (settings.stabilizationPeriods < recommendedStabilizationPeriods) {
        warnings.push(warning('insufficient-stabilization', {
            selectedPeriods: settings.stabilizationPeriods,
            recommendedPeriods: recommendedStabilizationPeriods
        }));
    }
    const pipelineResponses = [];
    const routeDiagnostics = [];
    const supportOverlapRoutes = [];
    const unsettledRoutes = [];
    let maximumResidualDb = null;
    for (let route = 0; route < means.length; route += 1) {
        const meanPeriod = means[route];
        const periodDeviations = deviations[route];
        const residualDb = calculatePeriodResidualDb(
            meanPeriod,
            periodDeviations,
            settings.averagingPeriods
        );
        if (residualDb !== null &&
            (maximumResidualDb === null || residualDb > maximumResidualDb)) {
            maximumResidualDb = residualDb;
        }
        if (periodicResidualNeedsWarning(residualDb)) {
            warnings.push(warning('period-residual', { route, residualDb }));
        }
        const recovered = tsp
            ? recoverTspImpulseResponse(meanPeriod, tsp.inverse, {
                signalGain: tsp.signalGain,
                knownSpanSamples
            })
            : recoverMlsImpulseResponse(meanPeriod, excitation, {
                amplitude,
                knownSpanSamples
            });
        means[route] = null;
        deviations[route] = null;
        pipelineResponses.push(recovered.impulse);
        routeDiagnostics.push({ route, residualDb, ...recovered.diagnostics });
        if (recovered.diagnostics.supportOverlapsWindow) {
            supportOverlapRoutes.push(route);
        }
        if (!recovered.diagnostics.boundarySettled) {
            unsettledRoutes.push(route);
        }
    }
    const needsLongerSequence = supportOverlapRoutes.length > 0 ||
        unsettledRoutes.length > 0 || knownSpanSamples >= settings.sequenceLength;
    const recommendedLength = needsLongerSequence
        ? recommendPeriodicSequenceLength(
            settings.signalType,
            knownSpanSamples,
            settings.sequenceLength
        )
        : null;
    for (const route of supportOverlapRoutes) {
        warnings.push(warning('sequence-too-short', {
            route,
            knownSpanSamples,
            currentSupportSamples: settings.sequenceLength,
            recommendedSequenceLength: recommendedLength
        }));
    }
    for (const route of unsettledRoutes) {
        warnings.push(warning('possible-circular-alias', {
            route,
            recommendedSequenceLength: recommendedLength
        }));
    }
    if (knownSpanSamples >= settings.sequenceLength && supportOverlapRoutes.length === 0) {
        warnings.push(warning('sequence-too-short', {
            knownSpanSamples,
            currentSupportSamples: settings.sequenceLength,
            recommendedSequenceLength: recommendedLength
        }));
    }
    return {
        pipelineResponses,
        truncated: false,
        warnings,
        measurement: buildMeasurementMetadata(settings, snapshot.sampleRate, {
            assetSupportSamples,
            knownSpanSamples,
            recommendedSequenceLength: recommendedLength,
            recommendedStabilizationPeriods,
            periodResidualDb: maximumResidualDb,
            routeDiagnostics
        })
    };
}

async function measureEss(host, snapshot, settings, speakerResponses, reportedLatency, post, token) {
    const { sampleRate } = snapshot;
    const amplitude = levelDbToAmplitude(settings.levelDb);
    const sweep = createEssSignal({ length: settings.sequenceLength, sampleRate,
        startFrequency: 20, endFrequency: Math.min(20000, sampleRate * 0.49) });
    const plan = createEssCapturePlan(sweep, settings.averagingPeriods);
    const requestedSpeakers = speakerResponses ?? snapshot.outputChannels.map(() => null);
    if (requestedSpeakers.length !== snapshot.outputChannels.length) {
        throw new TypeError('Speaker response count must match route count');
    }
    const placed = placeSpeakerResponses(requestedSpeakers, sampleRate);
    const speakerLength = Math.max(...placed.responses.map(response => response.length));
    const recording = new Float32Array(plan.playbackSamples + speakerLength - 1);
    const captures = snapshot.outputChannels.map(() => new Float32Array(plan.intervalSamples));
    const input = Array.from({ length: snapshot.channelCount }, () => new Float32Array(ANALYSIS_QUANTUM_SIZE));
    postProgress(post, token, 'measuring', 0, plan.playbackSamples);
    for (let processed = 0; processed < plan.playbackSamples; processed += ANALYSIS_QUANTUM_SIZE) {
        const selected = input[snapshot.inputChannel];
        for (let frame = 0; frame < selected.length; frame++) {
            const position = (processed + frame) % plan.intervalSamples;
            selected[frame] = position < sweep.length ? sweep.signal[position] * amplitude : 0;
        }
        const output = await host.processBlock(input);
        const validFrames = Math.min(ANALYSIS_QUANTUM_SIZE, plan.playbackSamples - processed);
        assertFiniteSelectedOutput(output, snapshot.outputChannels, validFrames);
        for (let frame = 0; frame < validFrames; frame++) {
            const absolute = processed + frame;
            const position = absolute % plan.intervalSamples;
            for (let route = 0; route < captures.length; route++) {
                captures[route][position] = output[snapshot.outputChannels[route]][frame];
            }
            if (position !== plan.intervalSamples - 1) continue;
            // Convolve one repetition at a time, bounding FFT memory independently of Averages.
            const start = absolute + 1 - plan.intervalSamples;
            for (let route = 0; route < captures.length; route++) {
                const response = convolveImpulseResponses(captures[route], placed.responses[route]);
                for (let i = 0; i < response.length; i++) recording[start + i] += response[i];
            }
        }
        const completed = processed + validFrames;
        if ((processed / ANALYSIS_QUANTUM_SIZE) % 128 === 0 || completed === plan.playbackSamples) {
            postProgress(post, token, 'measuring', completed, plan.playbackSamples);
        }
    }
    let response = null;
    try {
        response = analyzeEssRecording(recording, sweep, {
            repetitions: settings.averagingPeriods, playbackOffsetSamples: 0,
            outputTimeReference: 'audio-context', levelDb: settings.levelDb, detectClipping: false
        });
    } catch (error) {
        // A silent or exactly cancelled output has a zero transfer and no measurable distortion.
        if (!(error instanceof RangeError && error.message === 'No usable ESS response')) throw error;
    }
    const impulse = response?.data ?? new Float32Array(Math.ceil(1.5 * sampleRate));
    const beforeSource = requestedSpeakers.every(value => value == null)
        ? new Float32Array([1]) : sumAlignedImpulseResponses(placed.responses);
    const beforeImpulse = new Float32Array(Math.max(beforeSource.length, impulse.length));
    beforeImpulse.set(beforeSource);
    const distortion = response ? analyzeDistortion(response.harmonicAnalysis, {
        harmonicLimit: 10, maxOrder: 3, beforeSeconds: 0.002, afterSeconds: 0.02,
        minFrequency: 20, maxFrequency: sweep.endFrequency, window: 'tukey'
    }) : null;
    const result = buildCombinedAnalysisResult({
        before: { impulse: beforeImpulse,
            timeOriginSamples: requestedSpeakers.every(value => value == null) ? 0 : placed.timeOriginSamples },
        after: { impulse, timeOriginSamples: (response?.trimStartSamples ?? 0) +
                placed.timeOriginSamples - reportedLatency,
            onsetIndex: response?.onsetIndex ?? 0, distortion,
            distortionQuality: response?.harmonicAnalysis.quality ?? null,
            distortionUnavailableReason: response ? null : 'no-response' },
        sampleRate, reportedLatency, captureLength: impulse.length,
        // Test the recorded tail beyond the saved 1.5 s response, not inverse-filter ringing.
        truncated: !areRouteTailsSettled([recording.subarray(0, plan.playbackSamples)],
            Math.ceil(sampleRate), DENORMAL_NOISE_OUTPUT_LIMIT),
        measurement: { ...settings, sweepSamples: sweep.length, durationSeconds: sweep.durationSeconds,
            startFrequency: sweep.startFrequency, endFrequency: sweep.endFrequency,
            stabilizationSeconds: 0, totalStimulusSeconds: plan.playbackSamples / sampleRate },
        warnings: []
    });
    const linear = response?.harmonicAnalysis.orders[0];
    if (linear) {
        // The recovered response is only observed inside the faded sweep's usable band.
        for (const spectrum of [result.after.spectrum, result.after.spectrum.smoothing]) {
            for (let i = 0; i < spectrum.frequencies.length; i++) {
                const frequency = spectrum.frequencies[i];
                if (frequency >= linear.validMinFrequency && frequency <= linear.validMaxFrequency) continue;
                spectrum.valid[i] = 0;
                for (const key of ['magnitudeDb', 'phaseDegrees', 'unwrappedPhaseDegrees',
                    'groupDelayMs', 'minimumGroupDelayMs', 'excessGroupDelayMs']) {
                    if (spectrum[key]) spectrum[key][i] = Number.NaN;
                }
            }
        }
    }
    return result;
}

function addWaterfallAnalysis(result) {
    for (const source of [result.before, result.after]) {
        if (!source.impulse.some(value => value !== 0)) continue;
        const onsetIndex = Math.max(0, Math.min(source.impulse.length - 1,
            source.onsetIndex ?? -source.timeOriginSamples));
        const availableSeconds = (source.impulse.length - onsetIndex) / result.sampleRate;
        if (source.impulse.length < 4 || availableSeconds < 4 / result.sampleRate) continue;
        source.waterfall = analyzeWaterfall({ data: source.impulse, sampleRate: result.sampleRate,
            onsetIndex, refScale: 1 }, {
            startSeconds: 0, endSeconds: Math.min(0.3, availableSeconds),
            windowSeconds: Math.min(0.1, availableSeconds / 2),
            riseSeconds: Math.min(0.005, availableSeconds / 8, onsetIndex / result.sampleRate),
            minFrequency: 20, maxFrequency: result.measurement?.endFrequency ?? Math.min(20000, result.sampleRate * 0.49),
            smoothing: 0.1, window: 'tukey'
        });
    }
    return result;
}

export async function runAnalysisRequest(request, post = () => {}) {
    const snapshot = request?.snapshot;
    validateAnalyzerSnapshot(snapshot);
    const token = {
        activationEpoch: request.activationEpoch,
        runGeneration: request.runGeneration
    };
    postProgress(post, token, 'preparing');
    const { host, warnings: preparationWarnings } = request.enginePort
        ? { host: new EngineRelayHost(request.enginePort), warnings: [] }
        : await preparePipelineHost(snapshot, request.audioUnitPort);

    for (let processed = 0; processed < (snapshot.warmupSamples || 0);
        processed += ANALYSIS_QUANTUM_SIZE) {
        await host.processZeroBlock(snapshot.channelCount);
    }

    const reportedLatency = await host.latency();
    const settings = normalizeMeasurementSettings(snapshot.measurementSettings);
    if (settings.signalType === 'ess') {
        const result = await measureEss(host, snapshot, settings, request.speakerResponses, reportedLatency, post, token);
        result.warnings.unshift(...preparationWarnings);
        return addWaterfallAnalysis(result);
    }
    const measured = settings.signalType === 'impulse'
        ? await measureImpulse(host, snapshot, settings, post, token)
        : await measurePeriodic(host, snapshot, settings, reportedLatency, post, token);

    return addWaterfallAnalysis(buildAnalysisResult({
        pipelineResponses: measured.pipelineResponses,
        speakerResponses: request.speakerResponses,
        outputChannels: snapshot.outputChannels,
        sampleRate: snapshot.sampleRate,
        reportedLatency,
        truncated: measured.truncated,
        measurement: measured.measurement,
        warnings: [...preparationWarnings, ...measured.warnings]
    }));
}

// Renders N-channel input through the snapshot pipeline. The reported latency is
// compensated by processing extra zeros after the input and dropping that many leading
// output samples, so the output is time-aligned with the input and has the same length.
export async function runRenderRequest(request, reportProgress) {
    const snapshot = request?.snapshot;
    validateProcessingSnapshot(snapshot);
    const { channelCount } = snapshot;
    const input = request.input;
    const inputFrames = Array.isArray(input) && input[0] instanceof Float32Array ? input[0].length : 0;
    if (inputFrames === 0 || input.length !== channelCount ||
        input.some(channel => !(channel instanceof Float32Array) || channel.length !== inputFrames)) {
        throw new TypeError('Render input must hold one equal-length buffer per pipeline channel');
    }
    const { host, warnings } = await preparePipelineHost(snapshot, request.audioUnitPort, request.samplePort);
    const reportedLatency = await host.latency();
    let tail;
    if (request.midiTail) {
        const tails = (snapshot.iosAudioUnits ?? []).map(unit => host.audioUnitTails.get(unit.id));
        tail = limitTail(!request.midiTail.tailLimitReached && tails.every(Number.isFinite),
            request.midiTail.tailSeconds + tails.reduce((sum, value) => sum + (value ?? 0), 0));
    }
    const frameCount = tail ? Math.max(1, Math.ceil((request.midiTimeline.duration + tail.tailSeconds) * snapshot.sampleRate))
        : inputFrames;
    if (request.midiTimeline) {
        host.send({ type: 'midiTransport', mode: 'reset', generation: 1, delayFrames: 0,
            playing: !request.samplePort, preparing: !!request.samplePort,
            position: 0, speed: 1, gain: 1, timeline: request.midiTimeline });
        if (request.samplePort) {
            const deadline = performance.now() + 30000;
            const streams = new Set(snapshot.streamedPluginIds);
            const ready = () => latestMessage(host.messages, message => message.type === 'midiPrepared') &&
                host.processor.plugins.every(plugin => {
                    if (!streams.has(plugin.id) || plugin.type !== 'SoundFontPlayerPlugin') return true;
                    const entry = host.processor.wasmInstances.get(plugin.id);
                    return entry?.sfzSampleStream && host.processor.isSfzInstrumentJoinReady(plugin, entry);
                });
            while (!ready()) {
                if (performance.now() >= deadline) {
                    throw new AnalysisWorkerError('preparation-timeout', 'The instrument samples could not prepare for rendering');
                }
                await host.processZeroBlock(channelCount);
            }
            host.send({ type: 'midiStart', generation: 1, delayFrames: 0 });
        }
    }
    const totalFrames = frameCount + reportedLatency;
    const channels = Array.from({ length: channelCount }, (_, channel) => channel);
    const output = channels.map(() => new Float32Array(frameCount));
    for (let processed = 0; processed < totalFrames; processed += ANALYSIS_QUANTUM_SIZE) {
        const block = channels.map(channel => {
            const samples = new Float32Array(ANALYSIS_QUANTUM_SIZE);
            if (processed < inputFrames) {
                samples.set(input[channel].subarray(processed, processed + ANALYSIS_QUANTUM_SIZE));
            }
            return samples;
        });
        const rendered = request.audioUnitPort || request.samplePort ? await host.processBlock(block) : host.processBlock(block);
        const remaining = totalFrames - processed;
        const validFrames = remaining < ANALYSIS_QUANTUM_SIZE ? remaining : ANALYSIS_QUANTUM_SIZE;
        assertFiniteSelectedOutput(rendered, channels, validFrames);
        const firstFrame = reportedLatency > processed ? reportedLatency - processed : 0;
        for (const channel of channels) {
            output[channel].set(
                rendered[channel].subarray(firstFrame, validFrames),
                processed + firstFrame - reportedLatency
            );
        }
        if (reportProgress && processed % (ANALYSIS_QUANTUM_SIZE * 128) === 0) {
            reportProgress(Math.min(1, (processed + validFrames) / totalFrames));
        }
    }
    return { output, reportedLatency, warnings, ...(tail && { tail }) };
}

function collectTransferBuffers(value, buffers = new Set()) {
    if (ArrayBuffer.isView(value)) {
        buffers.add(value.buffer);
    } else if (value && typeof value === 'object') {
        for (const child of Object.values(value)) collectTransferBuffers(child, buffers);
    }
    return [...buffers];
}

export function installAnalysisWorker(scope = globalThis) {
    scope.onmessage = async event => {
        const request = event.data;
        if (request?.type !== 'analyze' && request?.type !== 'render') return;
        const token = request.type === 'render'
            ? { requestId: request.requestId }
            : { activationEpoch: request.activationEpoch, runGeneration: request.runGeneration };
        try {
            if (request.type === 'render') {
                const rendered = await runRenderRequest(request, request.reportProgress
                    ? progress => scope.postMessage({ type: 'renderProgress', ...token, progress }) : null);
                scope.postMessage(
                    { type: 'rendered', ...token, ...rendered },
                    collectTransferBuffers(rendered.output)
                );
                return;
            }
            const result = await runAnalysisRequest(request, message => scope.postMessage(message));
            scope.postMessage({ type: 'result', ...token, result }, collectTransferBuffers(result));
        } catch (error) {
            scope.postMessage({
                type: 'error',
                ...token,
                code: error?.code || (
                    error instanceof TypeError || error instanceof RangeError
                        ? 'invalid-snapshot'
                        : 'analysis-failed'
                ),
                message: error?.message || String(error)
            });
        }
    };
}

if (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {
    installAnalysisWorker(globalThis);
}
