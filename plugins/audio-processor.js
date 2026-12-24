// IMPORTANT: Do not add individual plugin implementations directly in this file.
// This file contains the core audio processing infrastructure.
// Plugin implementations should be created in their own files under the plugins directory.
// See docs/plugin-development.md for plugin development guidelines.

// __ETDSP_BINDING_INJECT_START__
const MIDI_EVENT_BYTES = 24;

// Both app hosts must agree on which analysis still represents the consumer's input.
// The final latency check belongs to the host, after its routing plan is available.
function findUpstreamAnalysisSource(active, index, isDisplayOnly, isReady) {
    const consumer = active[index];
    const swing = consumer.type === 'SwingPlugin';
    const sourceType = swing ? 'RhythmAnalyzerPlugin' : 'NoteSpectrogramPlugin';
    for (let i = index - 1; i >= 0; i--) {
        const source = active[i];
        if (source.type === sourceType) {
            const params = source.parameters;
            const compatible = swing
                ? (params?.mn ?? 40) === 40 && (params?.mx ?? 240) === 240 && !params?.ck
                : params?.mn === consumer.parameters?.mn && params?.mx === consumer.parameters?.mx;
            if (compatible && source.inputBus === consumer.inputBus &&
                source.channel === consumer.channel && isReady(source)) return source;
            if (!swing) return null;
        }
        if (source.outputBus === consumer.inputBus &&
            !(source.inputBus === source.outputBus && isDisplayOnly(source))) break;
    }
    return null;
}

const SFZ_STREAM_REQUEST_CAPACITY = 4096;
const SFZ_STREAM_REQUEST_BYTES = 24;
const SFZ_STREAM_PCM_BYTES = 4096 * 2 * 4;
const SFZ_STREAM_EXPORTS = ['et_instance_stream_configure', 'et_instance_stream_take_requests',
    'et_instance_stream_publish', 'et_instance_stream_prefetch'];
const SFZ_PREFETCH_FLAGS = new Set([0, 1, 2, 4, 5, 6, 13]);
const NO_SFZ_REQUESTS = Object.freeze([]);
const SPEAKER_DISTORTION_FIT_EXPORTS = ['create', 'destroy', 'buffer', 'fft', 'drive', 'columns', 'gram',
    'system', 'solve', 'heldout', 'predict', 'correct', 'score'].map(name => `et_sdc_${name}`);
const REQUIRED_FUNCTION_EXPORTS = [
    'malloc',
    'free',
    'et_abi_version',
    'et_build_flags',
    'et_kernel_count',
    'et_kernel_name',
    'et_kernel_params_hash',
    'et_kernel_param_bytes_capacity',
    'et_kernel_asset_capacity',
    'et_engine_memory_required',
    'et_engine_create',
    'et_engine_destroy',
    'et_engine_prepare',
    'et_engine_reset',
    'et_engine_set_telemetry_rate',
    'et_instance_create',
    'et_instance_destroy',
    'et_instance_reset',
    'et_instance_stream_boundary',
    'et_instance_latency',
    'et_instance_set_tap',
    'et_instance_set_analysis_source',
    'et_instance_set_seed',
    'et_instance_set_midi_channel_mix',
    'et_instance_stream_readiness',
    'et_instance_set_params',
    'et_instance_set_param_bytes',
    'et_instance_asset_begin',
    'et_instance_asset_commit',
    'et_instance_asset_abort',
    'et_instance_asset_state',
    'et_instance_process',
    'et_instance_runtime_event',
    'et_arena_combined_ptr',
    'et_arena_bus_ptr',
    'et_arena_scratch_ptr',
    'et_scratch_ptr',
    'et_telemetry_staging_ptr',
    'et_telemetry_capacity',
    'et_telemetry_read',
    'et_pipeline_configure',
    'et_pipeline_refresh_latency',
    'et_pipeline_reserve_latency',
    'et_pipeline_refresh_latency_realtime',
    'et_pipeline_latency',
    'et_pipeline_process'
];

const ET_OK = 0;
const ET_ERR_STATE = -2;
const SCRATCH_BYTES = 4096;
const WASI_ERRNO_SUCCESS = 0;

function defaultWarning(message) {
    if (globalThis.console?.warn) {
        globalThis.console.warn(message);
    }
}

function defaultDebugWrite(message) {
    if (globalThis.console?.error) {
        globalThis.console.error(message);
    }
}

function isArrayBuffer(value) {
    return value instanceof ArrayBuffer;
}

function toUint8View(value, label) {
    if (value instanceof Uint8Array) {
        return value;
    }
    if (isArrayBuffer(value)) {
        return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw new TypeError(`${label} must be an ArrayBuffer or typed-array view`);
}

function decodeUtf8(bytes) {
    if (typeof TextDecoder === 'function') {
        return new TextDecoder().decode(bytes);
    }
    let text = '';
    for (let i = 0; i < bytes.length; i++) {
        text += String.fromCharCode(bytes[i]);
    }
    return text;
}

function encodeUtf8(text) {
    if (typeof TextEncoder === 'function') {
        return new TextEncoder().encode(text);
    }
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code > 0x7f) {
            throw new TypeError('A TextEncoder is required for non-ASCII DSP names');
        }
        bytes[i] = code;
    }
    return bytes;
}

function mergeImports(base, extra) {
    if (!extra) return base;
    const merged = { ...base };
    for (const [moduleName, imports] of Object.entries(extra)) {
        merged[moduleName] = { ...(base[moduleName] || {}), ...imports };
    }
    return merged;
}

class DspBindingError extends Error {
    constructor(message) {
        super(message);
        this.name = 'DspBindingError';
    }
}

function createDspImports({
    getMemory = () => null,
    debug = false,
    debugWrite = defaultDebugWrite,
    onMemoryGrowth = () => {}
} = {}) {
    const fdWrite = (fd, iovPtr, iovCount, writtenPtr) => {
        const memory = getMemory();
        if (!memory?.buffer) return WASI_ERRNO_SUCCESS;

        let written = 0;
        const chunks = [];
        try {
            const data = new DataView(memory.buffer);
            for (let i = 0; i < iovCount; i++) {
                const entry = iovPtr + i * 8;
                const ptr = data.getUint32(entry, true);
                const length = data.getUint32(entry + 4, true);
                if (ptr + length > memory.buffer.byteLength) break;
                written += length;
                if (debug && length > 0) {
                    chunks.push(new Uint8Array(memory.buffer, ptr, length));
                }
            }
            if (writtenPtr + 4 <= memory.buffer.byteLength) {
                data.setUint32(writtenPtr, written, true);
            }
        } catch {
            return WASI_ERRNO_SUCCESS;
        }

        if (debug && chunks.length > 0 && (fd === 1 || fd === 2)) {
            const total = new Uint8Array(written);
            let offset = 0;
            for (const chunk of chunks) {
                total.set(chunk, offset);
                offset += chunk.length;
            }
            debugWrite(decodeUtf8(total));
        }
        return WASI_ERRNO_SUCCESS;
    };

    return {
        wasi_snapshot_preview1: {
            clock_time_get(clockId, _precision, resultPtr) {
                // NKSP profiling uses system_clock; musical clocks remain render-frame based.
                if (clockId !== 0) return 28;
                const memory = getMemory();
                if (!memory?.buffer || !Number.isInteger(resultPtr) || resultPtr < 0 ||
                    resultPtr > memory.buffer.byteLength - 8) return 21;
                new DataView(memory.buffer).setBigUint64(resultPtr, BigInt(Date.now()) * 1000000n, true);
                return WASI_ERRNO_SUCCESS;
            },
            proc_exit(code) {
                throw new DspBindingError(`WASM requested proc_exit(${code})`);
            },
            fd_write: fdWrite,
            fd_close() {
                return WASI_ERRNO_SUCCESS;
            },
            fd_seek() {
                return WASI_ERRNO_SUCCESS;
            }
        },
        env: {
            emscripten_notify_memory_growth() {
                onMemoryGrowth();
            }
        }
    };
}

class DspEngineBinding {
    constructor(instance, {
        warning = defaultWarning,
        onUnexpectedMemoryGrowth = null
    } = {}) {
        this.instance = instance?.instance || instance;
        this.exports = this.instance?.exports;
        this.warning = warning;
        this.onUnexpectedMemoryGrowth = onUnexpectedMemoryGrowth;
        this.engine = 0;
        this.prepared = false;
        this.failed = false;
        this.memoryGrowthViolation = false;
        this.lastTelemetryDroppedFrames = 0;
        this._preparing = false;
        this._memoryBuffer = null;
        this._warned = new Set();
        this._arenaViews = null;
        this._arenaRanges = [];
        this._maxChannels = 0;
        this._maxFrames = 0;
        this._telemetryStagingPtr = 0;
        this._telemetryDroppedPtr = 0;
        this._telemetryCapacity = 0;
        this._midiEventsPtr = 0;
        this._midiTransportPtr = 0;
        this._midiTransportPoints = null;
        this._midiTransportInstances = new Set();
        this._resizableParameterInstances = new Set();
        this._sfzStreamPtr = 0;
        this._sfzStreaming = undefined;

        this._validateExports();
        this.memory = this.exports.memory;
        this._refreshViews(true);
    }

    estimateSfzEffectPreparation(control, context, formatTag = 1, payloadBytes = control.byteLength) {
        if (this.engine || this.prepared) throw new DspBindingError('SFZ cost queries require a separate CONTROL binding');
        const estimate = this.exports.et_sample_player_preparation_bytes;
        if (typeof estimate !== 'function') throw new DspBindingError('The current DSP module cannot size instrument effects');
        const playerKind = context.playerKind === undefined ? 0 : context.playerKind;
        if (playerKind !== 0 && playerKind !== 1) throw new DspBindingError('Invalid instrument player kind');
        const bytes = toUint8View(control, 'Sample player preparation metadata');
        if (!bytes.byteLength || bytes.byteLength > 0xfffffff0 || !Number.isInteger(payloadBytes) ||
            payloadBytes < bytes.byteLength || payloadBytes > 0xffffffff) throw new DspBindingError('Invalid sample player preparation metadata');
        const wasPreparing = this._preparing;
        this._preparing = true;
        let pointer = 0;
        try {
            const resultOffset = Math.ceil(bytes.byteLength / 8) * 8;
            pointer = this.exports.malloc(resultOffset + 8) >>> 0;
            this._refreshViews();
            if (!pointer) throw new DspBindingError('Unable to allocate SFZ cost-query storage');
            this._assertRange(pointer, resultOffset + 8, 'Sample player preparation metadata');
            new Uint8Array(this.memory.buffer, pointer, bytes.byteLength).set(bytes);
            const resultPointer = pointer + resultOffset;
            const status = estimate(pointer, bytes.byteLength, payloadBytes, formatTag,
                context.sampleRate, context.processingChannels, context.maxFrames, context.minimumPhysicalBpm, resultPointer, playerKind);
            this._refreshViews();
            if (status !== 0) throw new DspBindingError('Instrument processing preparation geometry is invalid');
            const result = new DataView(this.memory.buffer, resultPointer, 8);
            const additionalBytes = result.getUint32(0, true) + result.getUint32(4, true) * 0x100000000;
            if (!Number.isSafeInteger(additionalBytes)) throw new DspBindingError('Instrument preparation memory exceeds the supported range');
            return additionalBytes;
        } finally {
            if (pointer) this.exports.free(pointer);
            this._refreshViews();
            this._preparing = wasPreparing;
        }
    }

    _validateExports() {
        if (!this.exports || typeof this.exports !== 'object') {
            throw new DspBindingError('WASM instance exports are unavailable');
        }
        if (!this.exports.memory?.buffer) {
            throw new DspBindingError('Missing WASM export: memory');
        }
        for (const name of REQUIRED_FUNCTION_EXPORTS) {
            if (typeof this.exports[name] !== 'function') {
                throw new DspBindingError(`Missing WASM export: ${name}`);
            }
        }
    }

    _warnOnce(key, message) {
        if (this._warned.has(key)) return;
        this._warned.add(key);
        this.warning(`[dsp-wasm] ${message}`);
    }

    _refreshViews(initial = false) {
        const buffer = this.memory.buffer;
        if (buffer === this._memoryBuffer) return false;

        const unexpected = !initial && !this._preparing && this._memoryBuffer !== null;
        this._memoryBuffer = buffer;
        this.u8 = new Uint8Array(buffer);
        this.f32 = new Float32Array(buffer);
        this.dataView = new DataView(buffer);
        this._arenaViews = null;
        this._arenaRanges = [];

        if (unexpected) {
            this.memoryGrowthViolation = true;
            this._warnOnce('memory-growth', 'memory.buffer changed outside engine preparation');
            if (typeof this.onUnexpectedMemoryGrowth === 'function') {
                this.onUnexpectedMemoryGrowth();
            }
        }
        return true;
    }

    handleMemoryGrowthNotification() {
        return this._refreshViews();
    }

    checkMemoryBuffer() {
        const changed = this._refreshViews();
        return changed && this.memoryGrowthViolation && !this._preparing;
    }

    _assertRange(ptr, byteLength, label) {
        if (!Number.isInteger(ptr) || ptr < 0 || !Number.isInteger(byteLength) || byteLength < 0 ||
            ptr > this._memoryBuffer.byteLength - byteLength) {
            throw new DspBindingError(`${label} points outside WASM memory`);
        }
    }

    _writeScratchString(text) {
        if (!this.engine || !this.prepared) {
            throw new DspBindingError('DSP engine has not been prepared');
        }
        const bytes = encodeUtf8(String(text));
        if (bytes.length + 1 > SCRATCH_BYTES) {
            throw new DspBindingError('DSP name exceeds the scratch-buffer capacity');
        }
        this._refreshViews();
        const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
        this._assertRange(ptr, SCRATCH_BYTES, 'DSP scratch buffer');
        this.u8.fill(0, ptr, ptr + bytes.length + 1);
        this.u8.set(bytes, ptr);
        return ptr;
    }

    getAbiVersion() {
        return this.exports.et_abi_version() >>> 0;
    }

    getBuildFlags() {
        return this.exports.et_build_flags() >>> 0;
    }

    getKernelCount() {
        return this.exports.et_kernel_count() >>> 0;
    }

    getKernelName(index) {
        if (!Number.isInteger(index) || index < 0 || index >= this.getKernelCount()) {
            throw new RangeError('Kernel index is out of range');
        }
        this._refreshViews();
        const useEngineScratch = Boolean(this.engine && this.prepared);
        const ptr = useEngineScratch
            ? this.exports.et_scratch_ptr(this.engine) >>> 0
            : this.exports.malloc(SCRATCH_BYTES) >>> 0;
        if (!ptr) throw new DspBindingError('Unable to allocate kernel-name staging memory');
        try {
            this._refreshViews();
            this._assertRange(ptr, SCRATCH_BYTES, 'DSP kernel-name buffer');
            const length = this.exports.et_kernel_name(index, ptr, SCRATCH_BYTES);
            if (!Number.isInteger(length) || length < 0 || length >= SCRATCH_BYTES) {
                throw new DspBindingError(`Invalid kernel name length for index ${index}`);
            }
            return decodeUtf8(this.u8.subarray(ptr, ptr + length));
        } finally {
            if (!useEngineScratch) this.exports.free(ptr);
        }
    }

    getKernelParamsHash(index) {
        if (!Number.isInteger(index) || index < 0 || index >= this.getKernelCount()) {
            throw new RangeError('Kernel index is out of range');
        }
        return this.exports.et_kernel_params_hash(index) >>> 0;
    }

    getKernelParamBytesCapacity(index) {
        if (!Number.isInteger(index) || index < 0 || index >= this.getKernelCount()) {
            throw new RangeError('Kernel index is out of range');
        }
        return this.exports.et_kernel_param_bytes_capacity(index) >>> 0;
    }

    getKernelAssetCapacity(index, slot = 0) {
        if (!Number.isInteger(index) || index < 0 || index >= this.getKernelCount()) {
            throw new RangeError('Kernel index is out of range');
        }
        if (!Number.isInteger(slot) || slot < 0) {
            throw new RangeError('Asset slot is out of range');
        }
        return this.exports.et_kernel_asset_capacity(index, slot) >>> 0;
    }

    hasDesignFft() {
        return [
            'et_design_fft_create',
            'et_design_fft_destroy',
            'et_design_fft_input',
            'et_design_fft_output',
            'et_design_fft_forward',
            'et_design_fft_inverse'
        ].every(name => typeof this.exports[name] === 'function');
    }

    createDesignFft(size) {
        if (!this.hasDesignFft()) return 0;
        const preparing = this._preparing;
        this._preparing = true;
        try {
            return this.exports.et_design_fft_create(size >>> 0) >>> 0;
        } finally {
            this._refreshViews();
            this._preparing = preparing;
        }
    }

    destroyDesignFft(handle) {
        if (handle && this.hasDesignFft()) this.exports.et_design_fft_destroy(handle >>> 0);
    }

    getDesignFftInput(handle) {
        return this.exports.et_design_fft_input(handle >>> 0) >>> 0;
    }

    getDesignFftOutput(handle) {
        return this.exports.et_design_fft_output(handle >>> 0) >>> 0;
    }

    runDesignFft(handle, inverse = false) {
        const transform = inverse ? this.exports.et_design_fft_inverse : this.exports.et_design_fft_forward;
        return transform(handle >>> 0);
    }

    hasSpeakerDistortionFit() {
        return SPEAKER_DISTORTION_FIT_EXPORTS.every(name => typeof this.exports[name] === 'function');
    }

    createSpeakerDistortionFit() {
        if (!this.hasSpeakerDistortionFit()) return 0;
        const preparing = this._preparing;
        this._preparing = true;
        try {
            return this.exports.et_sdc_create() >>> 0;
        } finally {
            this._refreshViews();
            this._preparing = preparing;
        }
    }

    destroySpeakerDistortionFit(handle) {
        if (handle && this.hasSpeakerDistortionFit()) this.exports.et_sdc_destroy(handle >>> 0);
    }

    getSpeakerDistortionFitBuffer(handle, id) {
        return this.exports.et_sdc_buffer(handle >>> 0, id >>> 0) >>> 0;
    }

    // Runs et_sdc_<name>(handle, ...args) and returns its status.
    callSpeakerDistortionFit(name, handle, ...args) {
        return this.exports[`et_sdc_${name}`](handle >>> 0, ...args);
    }

    getCapabilities() {
        const kernels = [];
        const count = this.getKernelCount();
        for (let index = 0; index < count; index++) {
            kernels.push({
                name: this.getKernelName(index),
                hash: this.getKernelParamsHash(index),
                byteCapacity: this.getKernelParamBytesCapacity(index),
                assetCapacity: this.getKernelAssetCapacity(index),
                kernelIndex: index
            });
        }
        const buildFlags = this.getBuildFlags();
        return {
            abiVersion: this.getAbiVersion(),
            buildFlags,
            simd: (buildFlags & 1) !== 0,
            kernels
        };
    }

    memoryRequired(sampleRate, maxChannels, maxFrames, telemetryRingBytes) {
        return this.exports.et_engine_memory_required(
            sampleRate,
            maxChannels,
            maxFrames,
            telemetryRingBytes
        ) >>> 0;
    }

    createEngine() {
        if (this.engine) {
            throw new DspBindingError('DSP engine already exists');
        }
        const preparing = this._preparing;
        this._preparing = true;
        try {
            const engine = this.exports.et_engine_create() >>> 0;
            if (!engine) {
                throw new DspBindingError('DSP engine creation failed');
            }
            this.engine = engine;
            return engine;
        } finally {
            // Engine allocation is a control-rate boundary, before audio processing.
            this._refreshViews();
            this._preparing = preparing;
        }
    }

    destroyEngine() {
        if (!this.engine) return;
        if (this._midiTransportPtr) this.exports.free(this._midiTransportPtr);
        this._midiTransportPtr = 0;
        this._midiTransportPoints = null;
        this._midiTransportInstances.clear();
        this._resizableParameterInstances.clear();
        if (this._midiEventsPtr) this.exports.free(this._midiEventsPtr);
        this._midiEventsPtr = 0;
        if (this._sfzStreamPtr) this.exports.free(this._sfzStreamPtr);
        this._sfzStreamPtr = 0;
        const engine = this.engine;
        this.engine = 0;
        this.prepared = false;
        this._arenaViews = null;
        this._arenaRanges = [];
        this.exports.et_engine_destroy(engine);
        this._telemetryStagingPtr = 0;
        this._telemetryDroppedPtr = 0;
        this._telemetryCapacity = 0;
    }

    prepare(sampleRate, maxChannels, maxFrames, telemetryRingBytes) {
        if (!this.engine) return ET_ERR_STATE;
        this.prepared = false;
        this._arenaViews = null;
        this._arenaRanges = [];
        this._telemetryStagingPtr = 0;
        this._telemetryDroppedPtr = 0;
        this._telemetryCapacity = 0;
        this._preparing = true;
        try {
            const status = this.exports.et_engine_prepare(
                this.engine,
                sampleRate,
                maxChannels,
                maxFrames,
                telemetryRingBytes
            );
            this._refreshViews();
            if (status === ET_OK) {
                if (this.exports.et_instance_set_midi_events && !this._midiEventsPtr) {
                    this._midiEventsPtr = this.exports.malloc(4096 * MIDI_EVENT_BYTES) >>> 0;
                    this._refreshViews();
                    if (!this._midiEventsPtr) throw new DspBindingError('MIDI event storage could not be prepared');
                    this._assertRange(this._midiEventsPtr, 4096 * MIDI_EVENT_BYTES, 'MIDI event storage');
                }
                this.prepared = true;
                this._maxChannels = maxChannels;
                this._maxFrames = maxFrames;
                this._sampleRate = sampleRate;
                this._telemetryStagingPtr = this.exports.et_telemetry_staging_ptr(this.engine) >>> 0;
                this._telemetryDroppedPtr = this.exports.et_scratch_ptr(this.engine) >>> 0;
                this._telemetryCapacity = this.exports.et_telemetry_capacity(this.engine) >>> 0;
                this._assertRange(
                    this._telemetryStagingPtr,
                    this._telemetryCapacity,
                    'Telemetry staging buffer'
                );
                this._assertRange(this._telemetryDroppedPtr, 4, 'Telemetry drop counter');
                this.getArenaViews();
            }
            return status;
        } finally {
            this._preparing = false;
        }
    }

    reset() {
        if (!this.engine) return ET_ERR_STATE;
        return this.exports.et_engine_reset(this.engine);
    }

    setTelemetryRate(rateHz) {
        if (!this.engine) return ET_ERR_STATE;
        return this.exports.et_engine_set_telemetry_rate(this.engine, rateHz);
    }

    createInstance(typeName) {
        if (!this.engine || !this.prepared) return 0;
        const namePtr = this._writeScratchString(typeName);
        this._preparing = true;
        let instanceId = 0;
        try {
            instanceId = this.exports.et_instance_create(this.engine, namePtr) >>> 0;
            if (instanceId && (typeName === 'SoundFontPlayerPlugin' || typeName === 'SwingPlugin')) {
                this._midiTransportInstances.add(instanceId);
                if (this._midiTransportPoints && this.exports.et_instance_set_midi_transport_map) {
                    const result = this.exports.et_instance_set_midi_transport_map(this.engine, instanceId,
                        this._midiTransportPtr, this._midiTransportPoints.length);
                    if (result !== ET_OK) {
                        this._midiTransportInstances.delete(instanceId);
                        this.exports.et_instance_destroy(this.engine, instanceId);
                        instanceId = 0;
                    }
                }
            }
        } finally {
            // Kernel prepare may grow memory at this control-rate lifecycle boundary.
            this._refreshViews();
            this._preparing = false;
        }
        if (instanceId && typeName === 'PitchCorrectionPlugin') {
            this._resizableParameterInstances.add(instanceId);
        }
        if (instanceId) this.getArenaViews();
        return instanceId;
    }

    destroyInstance(instanceId) {
        if (!this.engine || !instanceId) return;
        this._midiTransportInstances.delete(instanceId);
        this._resizableParameterInstances.delete(instanceId);
        this.exports.et_instance_destroy(this.engine, instanceId);
    }

    resetInstance(instanceId) {
        if (!this.engine) return ET_ERR_STATE;
        return this.exports.et_instance_reset(this.engine, instanceId);
    }

    streamBoundaryInstance(instanceId) {
        if (!this.engine) return ET_ERR_STATE;
        return this.exports.et_instance_stream_boundary(this.engine, instanceId);
    }

    instanceLatency(instanceId) {
        if (!this.engine) return 0;
        return this.exports.et_instance_latency(this.engine, instanceId) >>> 0;
    }

    instanceSetTap(instanceId, tapId) {
        if (!this.engine) return ET_ERR_STATE;
        return this.exports.et_instance_set_tap(this.engine, instanceId, tapId >>> 0);
    }

    instanceSetAnalysisSource(consumer, producer = 0) {
        if (!this.engine) return ET_ERR_STATE;
        return this.exports.et_instance_set_analysis_source(this.engine, consumer, producer);
    }

    instanceSetSeed(instanceId, seedLow, seedHigh = 0) {
        if (!this.engine) return ET_ERR_STATE;
        return this.exports.et_instance_set_seed(
            this.engine,
            instanceId,
            seedLow >>> 0,
            seedHigh >>> 0
        );
    }

    instanceSetMidiEvents(instanceId, events, generation, flags = 0, count = events.length) {
        if (!this.engine || !this.prepared || !this._midiEventsPtr ||
            !this.exports.et_instance_set_midi_events) return ET_ERR_STATE;
        const ptr = this._writeMidiEvents(events, count);
        return this.exports.et_instance_set_midi_events(this.engine, instanceId, ptr, count,
            generation >>> 0, flags >>> 0);
    }

    _writeMidiEvents(events, count, capacity = 4096, maxOffsetFrames = this._maxFrames) {
        if (!Number.isInteger(count) || count < 0 || count > events.length || count > capacity) throw new DspBindingError('MIDI event block exceeds its prepared capacity');
        this._refreshViews();
        const ptr = this._midiEventsPtr;
        for (let index = 0; index < count; index++) {
            const event = events[index];
            const offset = event.offsetFrames ?? 0;
            const renderFrame = event.renderFrame ?? 0;
            const reattackMarker = event.status === 0 && (event.flags === 4 || event.flags === 16 || event.flags === 32 || event.flags === 128) &&
                event.data1 === 0 && (event.data2 ?? 0) === 0 && (event.noteId ?? 0) === 0;
            const systemReset = event.status === 0 && event.flags === 8192 && [1, 2, 3].includes(event.noteId) &&
                event.data1 === 0 && (event.data2 ?? 0) === 0 && renderFrame === 0;
            const drumMode = event.status === 0 && event.flags === 16384 && event.data1 >= 0 && event.data1 < 16 &&
                event.data2 >= 0 && event.data2 <= 3 && (event.noteId ?? 0) === 0 && renderFrame === 0;
            if (!Number.isInteger(offset) || offset < 0 || offset >= maxOffsetFrames ||
                !Number.isSafeInteger(renderFrame) || renderFrame < 0 ||
                (!reattackMarker && !systemReset && !drumMode && (!Number.isInteger(event.status) || event.status < 0x80 || event.status > 0xef)) ||
                !Number.isInteger(event.data1) || event.data1 < 0 || event.data1 > 127 ||
                !Number.isInteger(event.data2 ?? 0) || (event.data2 ?? 0) < 0 || (event.data2 ?? 0) > 127) {
                throw new DspBindingError('MIDI event is outside the prepared event contract');
            }
            const address = ptr + index * MIDI_EVENT_BYTES;
            this.dataView.setUint32(address, offset, true);
            this.dataView.setUint32(address + 4,
                event.status | event.data1 << 8 | (event.data2 ?? 0) << 16, true);
            this.dataView.setUint32(address + 8, event.noteId >>> 0, true);
            this.dataView.setUint32(address + 12, event.flags >>> 0, true);
            this.dataView.setUint32(address + 16, renderFrame >>> 0, true);
            this.dataView.setUint32(address + 20, Math.floor(renderFrame / 0x100000000), true);
        }
        return ptr;
    }

    // Control-only: retain one upload for future instances and let each native
    // instrument own its immutable copy. Render calls update only the mapping.
    prepareMidiTransport(points = []) {
        if (!this.engine || !this.exports.et_instance_set_midi_transport_map) return;
        if (this._midiTransportPoints === points) return;
        if (points.length > 250002) throw new DspBindingError('MIDI musical map exceeds its prepared capacity');
        const preparing = this._preparing;
        this._preparing = true;
        let ptr = 0;
        try {
            if (points.length) {
                ptr = this.exports.malloc(points.length * 40) >>> 0;
                this._refreshViews();
                if (!ptr) throw new DspBindingError('MIDI musical map storage could not be prepared');
                this._assertRange(ptr, points.length * 40, 'MIDI musical map');
                for (let index = 0; index < points.length; index++) {
                    const point = points[index], address = ptr + index * 40;
                    this.dataView.setFloat64(address, point.seconds, true);
                    this.dataView.setFloat64(address + 8, point.ppq, true);
                    this.dataView.setFloat64(address + 16, point.barStartPpq, true);
                    this.dataView.setFloat64(address + 24, point.bpm, true);
                    this.dataView.setUint32(address + 32, point.numerator, true);
                    this.dataView.setUint32(address + 36, point.denominator, true);
                }
            }
            for (const id of this._midiTransportInstances) {
                if (this.exports.et_instance_set_midi_transport_map(this.engine, id, ptr, points.length) !== ET_OK) {
                    throw new DspBindingError('MIDI musical map could not be installed');
                }
            }
            if (this._midiTransportPtr) this.exports.free(this._midiTransportPtr);
            this._midiTransportPtr = ptr;
            this._midiTransportPoints = points;
            ptr = 0;
        } finally {
            if (ptr) this.exports.free(ptr);
            this._refreshViews();
            this._preparing = preparing;
        }
    }

    instanceSetMidiTransport(instanceId, frame, seconds, speed, duration, flags = 0) {
        if (!this.engine || !this.exports.et_instance_set_midi_transport) return ET_ERR_STATE;
        if (!Number.isSafeInteger(frame) || frame < 0 || !Number.isFinite(seconds) || seconds < 0 ||
            !Number.isFinite(speed) || speed <= 0 || !Number.isFinite(duration) || duration < 0 ||
            !Number.isInteger(flags) || flags < 0 || flags > 7) {
            throw new DspBindingError('Invalid MIDI musical transport mapping');
        }
        return this.exports.et_instance_set_midi_transport(this.engine, instanceId, frame >>> 0,
            Math.floor(frame / 0x100000000), seconds, speed, duration, flags);
    }

    instanceSetMidiClock(instanceId, frame, generation, flags = 0) {
        if (!this.engine || !this.exports.et_instance_set_midi_clock) return ET_ERR_STATE;
        if (!Number.isSafeInteger(frame) || frame < 0) throw new DspBindingError('Invalid MIDI render clock');
        return this.exports.et_instance_set_midi_clock(this.engine, instanceId, frame >>> 0,
            Math.floor(frame / 0x100000000), generation >>> 0, flags >>> 0);
    }

    // WebAssembly exports are immutable, so the capability is probed once.
    hasSfzSampleStreaming() {
        return this._sfzStreaming ??= typeof this.exports.et_sfz_stream_capability === 'function' &&
            this.exports.et_sfz_stream_capability() === 1 &&
            SFZ_STREAM_EXPORTS.every(name => typeof this.exports[name] === 'function');
    }

    configureSfzSampleStream(instanceId, generation) {
        if (!this.engine || !this.prepared || !this.hasSfzSampleStreaming()) return ET_ERR_STATE;
        if (!Number.isSafeInteger(generation) || generation < 1) throw new DspBindingError('Invalid sample cache generation');
        const preparing = this._preparing;
        this._preparing = true;
        try {
            const bytes = SFZ_STREAM_REQUEST_CAPACITY * SFZ_STREAM_REQUEST_BYTES + 4 + SFZ_STREAM_PCM_BYTES;
            if (!this._sfzStreamPtr) this._sfzStreamPtr = this.exports.malloc(bytes) >>> 0;
            this._refreshViews();
            if (!this._sfzStreamPtr) throw new DspBindingError('Sample stream storage could not be prepared');
            this._assertRange(this._sfzStreamPtr, bytes, 'Sample stream storage');
            return this.exports.et_instance_stream_configure(this.engine, instanceId,
                generation >>> 0, Math.floor(generation / 0x100000000));
        } finally { this._refreshViews(); this._preparing = preparing; }
    }

    // Control operations between render calls. The native cache and staging
    // buffers are allocated by configure, never by a sample request or publish.
    prefetchSfzSampleStream(instanceId, events, generation, windowFrames, flags = 0, count = events.length) {
        if (!this.engine || !this.prepared || !this._midiEventsPtr || !this.hasSfzSampleStreaming()) return ET_ERR_STATE;
        if (!Number.isInteger(generation) || generation < 0 || generation > 0xffffffff ||
            !Number.isInteger(windowFrames) || windowFrames < 1 || windowFrames > this._sampleRate * 2 ||
            !SFZ_PREFETCH_FLAGS.has(flags) || (flags === 2 || flags === 6) && count !== 0) throw new DspBindingError('Invalid sample prefetch window');
        const ptr = this._writeMidiEvents(events, count, 256, windowFrames);
        return this.exports.et_instance_stream_prefetch(this.engine, instanceId, ptr, count, generation, windowFrames, flags);
    }

    // CONTROL-only snapshot. Reuse the configured request scratch between
    // operations; no audio-block allocation or cache traversal is introduced.
    // `target` lets per-quantum callers reuse one snapshot object.
    instanceStreamReadiness(instanceId, target = {}) {
        if (!this.engine || !this._sfzStreamPtr) return null;
        const status = this.exports.et_instance_stream_readiness(this.engine, instanceId, this._sfzStreamPtr);
        this._refreshViews();
        if (status !== ET_OK) throw new DspBindingError('Sample readiness could not be observed');
        const pointer = this._sfzStreamPtr;
        const value = target;
        value.generation = this.dataView.getUint32(pointer, true);
        value.scope = this.dataView.getUint32(pointer + 4, true);
        value.admittedFrames = this.dataView.getUint32(pointer + 8, true);
        value.readyAheadFrames = this.dataView.getUint32(pointer + 12, true);
        value.plannedPages = this.dataView.getUint32(pointer + 16, true);
        value.pendingPages = this.dataView.getUint32(pointer + 20, true);
        if (value.scope > 3 || value.readyAheadFrames > value.admittedFrames || value.pendingPages > value.plannedPages)
            throw new DspBindingError('Invalid sample readiness snapshot');
        return value;
    }

    takeSfzSampleRequests(instanceId) {
        if (!this.engine || !this._sfzStreamPtr || !this.hasSfzSampleStreaming()) throw new DspBindingError('Sample streaming is unavailable');
        this._refreshViews();
        const countPtr = this._sfzStreamPtr + SFZ_STREAM_REQUEST_CAPACITY * SFZ_STREAM_REQUEST_BYTES;
        this.dataView.setUint32(countPtr, 0, true);
        const status = this.exports.et_instance_stream_take_requests(this.engine, instanceId,
            this._sfzStreamPtr, SFZ_STREAM_REQUEST_CAPACITY, countPtr);
        if (status !== ET_OK) throw new DspBindingError(`Sample requests failed: ${status}`);
        const count = this.dataView.getUint32(countPtr, true);
        if (count > SFZ_STREAM_REQUEST_CAPACITY) throw new DspBindingError('Invalid sample request count');
        if (count === 0) return NO_SFZ_REQUESTS;
        const requests = [];
        for (let index = 0; index < count; index++) {
            const ptr = this._sfzStreamPtr + index * SFZ_STREAM_REQUEST_BYTES;
            const generation = this.dataView.getUint32(ptr, true) + this.dataView.getUint32(ptr + 4, true) * 0x100000000;
            const pageIndex = this.dataView.getUint32(ptr + 8, true) + this.dataView.getUint32(ptr + 12, true) * 0x100000000;
            if (!Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(pageIndex) || this.dataView.getUint32(ptr + 20, true)) {
                throw new DspBindingError('Invalid sample request');
            }
            requests.push({ generation, pageIndex, sample: this.dataView.getUint32(ptr + 16, true) });
        }
        return requests;
    }

    publishSfzSamplePage(instanceId, { generation, sample, pageIndex, pcm, frames, channels, resident = false }) {
        if (!this.engine || !this._sfzStreamPtr || !this.hasSfzSampleStreaming()) return ET_ERR_STATE;
        // 65536 matches SFZ_MAX_SAMPLES in js/sfz/limits.js and SamplePageCache::kMaxSamples.
        if (!Number.isSafeInteger(generation) || generation < 1 || !Number.isInteger(sample) || sample < 0 || sample >= 65536 ||
            !Number.isSafeInteger(pageIndex) || pageIndex < 0 || !Number.isInteger(frames) || frames < 1 || frames > 4096 ||
            (channels !== 1 && channels !== 2) || !(pcm instanceof Float32Array) || pcm.length !== frames * channels) {
            throw new DspBindingError('Invalid sample page');
        }
        this._refreshViews();
        const ptr = this._sfzStreamPtr + SFZ_STREAM_REQUEST_CAPACITY * SFZ_STREAM_REQUEST_BYTES + 4;
        this.u8.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), ptr);
        const preparing = this._preparing;
        this._preparing = true;
        try {
            return this.exports.et_instance_stream_publish(this.engine, instanceId, generation >>> 0,
                Math.floor(generation / 0x100000000), sample, pageIndex >>> 0, Math.floor(pageIndex / 0x100000000),
                ptr, frames, channels, resident ? 1 : 0);
        } finally {
            this._refreshViews();
            this._preparing = preparing;
        }
    }

    instanceMidiState(instanceId) {
        if (!this.engine || !this.exports.et_instance_midi_state) return 0;
        return this.exports.et_instance_midi_state(this.engine, instanceId) >>> 0;
    }

    instanceMidiClock(instanceId, target = {}) {
        if (!this.engine || !this.exports.et_instance_midi_clock_low ||
            !this.exports.et_instance_midi_clock_high || !this.exports.et_instance_midi_generation) {
            throw new DspBindingError('MIDI checkpoint clock is unavailable');
        }
        const low = this.exports.et_instance_midi_clock_low(this.engine, instanceId) >>> 0;
        const high = this.exports.et_instance_midi_clock_high(this.engine, instanceId) >>> 0;
        const frame = high * 0x100000000 + low;
        if (!Number.isSafeInteger(frame)) throw new DspBindingError('MIDI checkpoint clock is invalid');
        target.frame = frame;
        target.generation = this.exports.et_instance_midi_generation(this.engine, instanceId) >>> 0;
        return target;
    }

    _withMidiCheckpointBuffer(size, action) {
        if (!Number.isInteger(size) || size < 1 || size > 32 * 1024 * 1024) {
            throw new DspBindingError('MIDI checkpoint size is invalid');
        }
        const preparing = this._preparing;
        let ptr = 0;
        this._preparing = true;
        try {
            ptr = this.exports.malloc(size) >>> 0;
            this._refreshViews();
            if (!ptr) throw new DspBindingError('MIDI checkpoint storage is unavailable');
            this._assertRange(ptr, size, 'MIDI checkpoint storage');
            this._preparing = preparing;
            const result = action(ptr);
            this._refreshViews();
            return result;
        } finally {
            this._preparing = preparing;
            if (ptr) this.exports.free(ptr);
        }
    }

    instanceWriteMidiCheckpoint(instanceId) {
        if (!this.engine || !this.exports.et_instance_midi_checkpoint_size ||
            !this.exports.et_instance_write_midi_checkpoint) throw new DspBindingError('MIDI checkpoint capture is unavailable');
        const size = this.exports.et_instance_midi_checkpoint_size(this.engine, instanceId) >>> 0;
        return this._withMidiCheckpointBuffer(size, ptr => {
            if (this.exports.et_instance_write_midi_checkpoint(this.engine, instanceId, ptr, size) !== 0) {
                throw new DspBindingError('MIDI checkpoint capture failed');
            }
            return new Uint8Array(this.memory.buffer, ptr, size).slice();
        });
    }

    instanceReadMidiCheckpoint(instanceId, checkpoint) {
        if (!this.engine || !this.exports.et_instance_read_midi_checkpoint) {
            throw new DspBindingError('MIDI checkpoint restore is unavailable');
        }
        const bytes = toUint8View(checkpoint, 'MIDI checkpoint');
        return this._withMidiCheckpointBuffer(bytes.byteLength, ptr => {
            new Uint8Array(this.memory.buffer, ptr, bytes.byteLength).set(bytes);
            return this.exports.et_instance_read_midi_checkpoint(this.engine, instanceId, ptr, bytes.byteLength);
        });
    }

    instanceSetMidiChannelMix(instanceId, channel, action) {
        if (!this.engine || !this.exports.et_instance_set_midi_channel_mix) return ET_ERR_STATE;
        if (!Number.isInteger(channel) || channel < 0 || channel > 15 ||
            !Number.isInteger(action) || action < 0 || action > 3)
            throw new DspBindingError('Invalid MIDI channel mix');
        return this.exports.et_instance_set_midi_channel_mix(this.engine, instanceId, channel, action);
    }

    instanceSetMidiMetering(instanceId, enabled) {
        if (!this.engine || typeof this.exports.et_instance_set_midi_metering !== 'function') return ET_ERR_STATE;
        if (!Number.isInteger(instanceId) || instanceId < 1 || typeof enabled !== 'boolean')
            throw new DspBindingError('Invalid MIDI metering request');
        return this.exports.et_instance_set_midi_metering(this.engine, instanceId, enabled ? 1 : 0);
    }

    instanceSetMidiGain(instanceId, gain) {
        if (!this.engine || !this.exports.et_instance_set_midi_gain) return ET_ERR_STATE;
        if (!Number.isFinite(gain) || gain < 0 || gain > 1) throw new DspBindingError('Invalid MIDI song gain');
        return this.exports.et_instance_set_midi_gain(this.engine, instanceId, gain);
    }

    instanceSetParams(instanceId, packed, paramsHash, offsetFrames = 0) {
        if (!this.engine || !this.prepared) return ET_ERR_STATE;
        const values = packed instanceof Float32Array ? packed : Float32Array.from(packed || []);
        const byteLength = values.length * Float32Array.BYTES_PER_ELEMENT;
        if (byteLength > SCRATCH_BYTES) {
            throw new DspBindingError('Packed parameters exceed the scratch-buffer capacity');
        }
        const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
        this._refreshViews();
        this._assertRange(ptr, byteLength, 'Packed parameter block');
        new Float32Array(this._memoryBuffer, ptr, values.length).set(values);
        // Pitch Correction stages voice and warp storage before the next audio block.
        const resize = this._resizableParameterInstances.has(instanceId);
        const preparing = this._preparing;
        if (resize) this._preparing = true;
        try {
            return this.exports.et_instance_set_params(
                this.engine, instanceId, ptr, values.length, paramsHash >>> 0, offsetFrames >>> 0
            );
        } finally {
            if (resize) {
                this._refreshViews();
                this._preparing = preparing;
            }
        }
    }

    instanceRuntimeEvent(instanceId, target = {}) {
        if (!this.engine || !this.prepared) return null;
        const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
        this._refreshViews();
        this._assertRange(ptr, 12, 'Runtime event state');
        if (this.exports.et_instance_runtime_event(
            this.engine,
            instanceId,
            ptr
        ) !== ET_OK) {
            return null;
        }
        target.generation = this.dataView.getUint32(ptr, true);
        target.latched = this.dataView.getUint32(ptr + 4, true) !== 0;
        target.cause = this.dataView.getUint32(ptr + 8, true);
        return target;
    }

    instanceSetParamBytes(instanceId, packed, paramsHash, offsetFrames = 0) {
        if (!this.engine || !this.prepared) return ET_ERR_STATE;
        const values = toUint8View(packed, 'Structured parameter block');
        if (values.byteLength > SCRATCH_BYTES) {
            throw new DspBindingError('Structured parameters exceed the scratch-buffer capacity');
        }
        const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
        this._refreshViews();
        this._assertRange(ptr, values.byteLength, 'Structured parameter block');
        new Uint8Array(this._memoryBuffer, ptr, values.byteLength).set(values);
        return this.exports.et_instance_set_param_bytes(
            this.engine,
            instanceId,
            ptr,
            values.byteLength,
            paramsHash >>> 0,
            offsetFrames >>> 0
        );
    }

    instanceAssetBegin(instanceId, slot, {
        channels,
        frames,
        topology,
        headBlock,
        rateDivider,
        pathCount = 0,
        inputCount = 0,
        processingChannels = 1,
        byteSize,
        footprintBytes = byteSize,
        preparationContext = null
    }) {
        if (!this.engine || !this.prepared) return 0;
        this._preparing = true;
        try {
            const begin = preparationContext ? this.exports.et_instance_asset_begin_ptr
                : this.exports.et_instance_asset_begin;
            if (typeof begin !== 'function') throw new DspBindingError('The current DSP module cannot prepare this instrument context');
            const args = [
                this.engine,
                instanceId,
                slot >>> 0,
                channels >>> 0,
                frames >>> 0,
                topology >>> 0,
                headBlock >>> 0,
                rateDivider >>> 0,
                pathCount >>> 0,
                inputCount >>> 0,
                processingChannels >>> 0,
                footprintBytes >>> 0,
                byteSize >>> 0
            ];
            if (preparationContext) args.push(preparationContext.minimumPhysicalBpm);
            const ptr = begin(...args) >>> 0;
            this._refreshViews();
            if (ptr) this._assertRange(ptr, byteSize, 'Asset staging buffer');
            return ptr;
        } finally {
            this._preparing = false;
        }
    }

    instanceAssetCommit(instanceId, slot, byteSize, formatTag) {
        if (!this.engine || !this.prepared) return ET_ERR_STATE;
        const preparing = this._preparing;
        this._preparing = true;
        try {
            // CONTROL staging prepares the flat SFZ program/VM before render-time exchange.
            return this.exports.et_instance_asset_commit(
                this.engine, instanceId, slot >>> 0, byteSize >>> 0, formatTag >>> 0
            );
        } finally {
            this._refreshViews();
            this._preparing = preparing;
        }
    }

    instanceAssetAbort(instanceId, slot) {
        if (!this.engine || !this.prepared) return;
        this.exports.et_instance_asset_abort(this.engine, instanceId, slot >>> 0);
    }

    instanceAssetState(instanceId, slot) {
        if (!this.engine || !this.prepared) return 0;
        return this.exports.et_instance_asset_state(this.engine, instanceId, slot >>> 0) >>> 0;
    }

    instanceSetAsset(instanceId, slot, payload, beginInfo, formatTag = 1) {
        const bytes = toUint8View(payload, 'Asset payload');
        if (bytes.byteLength < 32) {
            throw new DspBindingError('Asset payload is smaller than its header');
        }
        const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const resolvedInfo = {
            ...beginInfo,
            channels: beginInfo?.channels ?? header.getUint32(4, true),
            frames: beginInfo?.frames ?? header.getUint32(8, true),
            topology: beginInfo?.topology ?? header.getUint32(16, true)
        };
        const ptr = this.instanceAssetBegin(instanceId, slot, {
            ...resolvedInfo,
            byteSize: bytes.byteLength
        });
        if (!ptr) return ET_ERR_STATE;
        this.u8.set(bytes, ptr);
        return this.instanceAssetCommit(instanceId, slot, bytes.byteLength, formatTag);
    }

    instanceProcess(instanceId, audioPtr, channelCount, frameCount, timeSeconds) {
        if (!this.engine) return ET_ERR_STATE;
        this._refreshViews();
        return this.exports.et_instance_process(
            this.engine,
            instanceId,
            audioPtr,
            channelCount,
            frameCount,
            timeSeconds
        );
    }

    instanceProcessSpan(instanceId, audioPtr, channelCount, blockFrames, firstFrame, frameCount, timeSeconds) {
        if (!this.engine || !this.prepared) return ET_ERR_STATE;
        if (!Number.isInteger(channelCount) || channelCount < 1 || channelCount > this._maxChannels ||
            !Number.isInteger(blockFrames) || blockFrames < 1 || blockFrames > this._maxFrames ||
            !Number.isInteger(firstFrame) || firstFrame < 0 || !Number.isInteger(frameCount) ||
            frameCount < 0 || firstFrame + frameCount > blockFrames) {
            throw new RangeError('DSP instance span is outside the planar block');
        }
        this._refreshViews();
        this._assertRange(audioPtr, channelCount * blockFrames * 4, 'DSP instance span');
        const scratchPtr = this.scratchPtr();
        const scratch = scratchPtr / 4;
        const source = audioPtr / 4;
        const capacity = Math.floor(SCRATCH_BYTES / (channelCount * 4));
        for (let offset = 0; offset < frameCount; offset += capacity) {
            const count = Math.min(capacity, frameCount - offset);
            for (let channel = 0; channel < channelCount; channel++) {
                for (let i = 0; i < count; i++) {
                    this.f32[scratch + channel * count + i] =
                        this.f32[source + channel * blockFrames + firstFrame + offset + i];
                }
            }
            const status = this.instanceProcess(instanceId, scratchPtr, channelCount, count,
                timeSeconds + (firstFrame + offset) / this._sampleRate);
            if (status !== 0) return status;
            for (let channel = 0; channel < channelCount; channel++) {
                for (let i = 0; i < count; i++) {
                    this.f32[source + channel * blockFrames + firstFrame + offset + i] =
                        this.f32[scratch + channel * count + i];
                }
            }
        }
        return 0;
    }

    arenaCombinedPtr() {
        if (!this.engine) return 0;
        return this.exports.et_arena_combined_ptr(this.engine) >>> 0;
    }

    arenaBusPtr(bus) {
        if (!this.engine) return 0;
        return this.exports.et_arena_bus_ptr(this.engine, bus) >>> 0;
    }

    arenaScratchPtr(which) {
        if (!this.engine) return 0;
        return this.exports.et_arena_scratch_ptr(this.engine, which) >>> 0;
    }

    scratchPtr() {
        if (!this.engine) return 0;
        return this.exports.et_scratch_ptr(this.engine) >>> 0;
    }

    _arenaView(ptr, floatLength, label) {
        this._assertRange(ptr, floatLength * Float32Array.BYTES_PER_ELEMENT, label);
        const view = new Float32Array(this._memoryBuffer, ptr, floatLength);
        this._arenaRanges.push({
            start: ptr,
            end: ptr + view.byteLength
        });
        return view;
    }

    getArenaViews() {
        if (!this.engine || !this.prepared) {
            throw new DspBindingError('DSP engine must be prepared before adopting arena views');
        }
        this._refreshViews();
        if (this._arenaViews?.buffer === this._memoryBuffer) return this._arenaViews;

        const floatLength = this._maxChannels * this._maxFrames;
        this._arenaRanges = [];
        const combinedPtr = this.arenaCombinedPtr();
        const combined = this._arenaView(combinedPtr, floatLength, 'Combined arena');
        const buses = new Map([[0, combined]]);
        const busOffsets = new Map([[0, combinedPtr]]);
        for (let bus = 1; bus <= 4; bus++) {
            const ptr = this.arenaBusPtr(bus);
            buses.set(bus, this._arenaView(ptr, floatLength, `Bus ${bus} arena`));
            busOffsets.set(bus, ptr);
        }

        const scratchNames = ['allChannels', 'mixing', 'stereo', 'mono'];
        const scratchLengths = [
            floatLength,
            floatLength,
            (this._maxChannels < 2 ? this._maxChannels : 2) * this._maxFrames,
            this._maxFrames
        ];
        const scratch = {};
        const scratchOffsets = {};
        for (let which = 0; which < scratchNames.length; which++) {
            const name = scratchNames[which];
            const ptr = this.arenaScratchPtr(which);
            scratch[name] = this._arenaView(ptr, scratchLengths[which], `${name} scratch arena`);
            scratchOffsets[name] = ptr;
        }

        this._arenaViews = {
            buffer: this._memoryBuffer,
            combined,
            buses,
            scratch,
            offsets: {
                combined: combinedPtr,
                buses: busOffsets,
                scratch: scratchOffsets
            }
        };
        return this._arenaViews;
    }

    pointerForArenaView(view) {
        if (!ArrayBuffer.isView(view) || view.buffer !== this._memoryBuffer) return null;
        const start = view.byteOffset;
        const end = start + view.byteLength;
        for (const range of this._arenaRanges) {
            if (start >= range.start && end <= range.end) return start;
        }
        return null;
    }

    telemetryRead(target) {
        if (!this.engine || !this.prepared) return 0;
        const targetView = toUint8View(target, 'Telemetry packet');
        const maxBytes = targetView.byteLength < this._telemetryCapacity
            ? targetView.byteLength
            : this._telemetryCapacity;
        if (maxBytes === 0) return 0;

        this._refreshViews();
        this.dataView.setUint32(this._telemetryDroppedPtr, 0, true);
        const bytes = this.exports.et_telemetry_read(
            this.engine,
            this._telemetryStagingPtr,
            maxBytes,
            this._telemetryDroppedPtr
        );
        this._refreshViews();
        if (!Number.isInteger(bytes) || bytes < 0 || bytes > maxBytes) {
            throw new DspBindingError('Telemetry reader returned an invalid byte count');
        }
        this.lastTelemetryDroppedFrames = this.dataView.getUint32(this._telemetryDroppedPtr, true);
        if (bytes > 0) {
            targetView.set(this.u8.subarray(this._telemetryStagingPtr, this._telemetryStagingPtr + bytes), 0);
        }
        return bytes;
    }

    pipelineConfigure(descriptor) {
        if (!this.engine) return ET_ERR_STATE;
        const bytes = toUint8View(descriptor, 'Pipeline descriptor');
        if (bytes.byteLength > SCRATCH_BYTES) {
            throw new DspBindingError('Pipeline descriptor exceeds the scratch-buffer capacity');
        }
        const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
        this._refreshViews();
        this._assertRange(ptr, bytes.byteLength, 'Pipeline descriptor');
        this.u8.set(bytes, ptr);
        this._preparing = true;
        let status = ET_ERR_STATE;
        try {
            status = this.exports.et_pipeline_configure(this.engine, ptr, bytes.byteLength);
        } finally {
            this._refreshViews();
            this._preparing = false;
        }
        this.getArenaViews();
        return status;
    }

    pipelineRefreshLatency() {
        if (!this.engine) return ET_ERR_STATE;
        this._preparing = true;
        let status = ET_ERR_STATE;
        try {
            status = this.exports.et_pipeline_refresh_latency(this.engine);
        } finally {
            this._refreshViews();
            this._preparing = false;
        }
        this.getArenaViews();
        return status;
    }

    pipelineLatency() {
        if (!this.engine) return 0;
        return this.exports.et_pipeline_latency(this.engine) >>> 0;
    }

    pipelineReserveLatency() {
        if (!this.engine) return ET_ERR_STATE;
        this._preparing = true;
        let status = ET_ERR_STATE;
        try {
            status = this.exports.et_pipeline_reserve_latency(this.engine);
        } finally {
            this._refreshViews();
            this._preparing = false;
        }
        this.getArenaViews();
        return status;
    }

    pipelineRefreshLatencyRealtime() {
        if (!this.engine) return ET_ERR_STATE;
        const status = this.exports.et_pipeline_refresh_latency_realtime(this.engine);
        this._refreshViews();
        return status;
    }

    pipelineProcess(channelCount, frameCount, timeSeconds, masterBypass = false) {
        if (!this.engine) return ET_ERR_STATE;
        this._refreshViews();
        return this.exports.et_pipeline_process(
            this.engine,
            channelCount,
            frameCount,
            timeSeconds,
            masterBypass ? 1 : 0
        );
    }

    graphCapabilities() {
        if (typeof this.exports.et_graph_capabilities !== 'function') return 0;
        return this.exports.et_graph_capabilities() >>> 0;
    }

    get graphSupported() {
        return Boolean(
            (this.graphCapabilities() & 1) !== 0 &&
            typeof this.exports.et_graph_configure === 'function' &&
            typeof this.exports.et_graph_latency === 'function' &&
            typeof this.exports.et_graph_process === 'function' &&
            typeof this.exports.et_graph_snapshot_size === 'function' &&
            typeof this.exports.et_graph_snapshot_copy === 'function' &&
            typeof this.exports.et_graph_read_diagnostic === 'function' &&
            typeof this.exports.et_graph_set_instance_params === 'function' &&
            typeof this.exports.et_graph_reset === 'function'
        );
    }

    hasOfflineGraph() {
        return this.graphSupported && ['et_graph_configure_offline', 'et_graph_prepare_offline',
            'et_graph_process_offline'].every(name => typeof this.exports[name] === 'function');
    }

    graphPrepareOffline() {
        if (!this.engine || !this.prepared || !this.hasOfflineGraph()) return null;
        this._preparing = true;
        try {
            const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
            const status = this.exports.et_graph_prepare_offline(this.engine, ptr, ptr + 4);
            this._refreshViews();
            if (status !== 0) throw new DspBindingError(`Offline graph preparation failed: ${status}`);
            const words = new Uint32Array(this._memoryBuffer, ptr, 2);
            return { low: words[0], high: words[1] };
        } finally {
            this._preparing = false;
            this.getArenaViews();
        }
    }

    graphProcessOffline(channelCount, frameCount, timeSeconds, generation) {
        if (!this.engine || !this.hasOfflineGraph() || !generation) return ET_ERR_STATE;
        this._refreshViews();
        return this.exports.et_graph_process_offline(this.engine, channelCount >>> 0,
            frameCount >>> 0, timeSeconds, generation.low >>> 0, generation.high >>> 0);
    }

    graphConfigureOffline(descriptor) {
        if (!this.hasOfflineGraph()) return ET_ERR_STATE;
        return this.graphConfigure(descriptor, true);
    }

    graphConfigure(descriptor, offline = false) {
        if (!this.engine || !this.prepared || !this.graphSupported) return ET_ERR_STATE;
        const bytes = toUint8View(descriptor, 'Graph descriptor');
        if (bytes.byteLength === 0) return ET_ERR_STATE;
        this._preparing = true;
        let ptr = 0;
        try {
            ptr = this.exports.malloc(bytes.byteLength) >>> 0;
            this._refreshViews();
            if (!ptr) return ET_ERR_STATE;
            this._assertRange(ptr, bytes.byteLength, 'Graph descriptor');
            this.u8.set(bytes, ptr);
            const configure = offline ? this.exports.et_graph_configure_offline : this.exports.et_graph_configure;
            return configure(this.engine, ptr, bytes.byteLength);
        } finally {
            if (ptr) this.exports.free(ptr);
            this._refreshViews();
            this._preparing = false;
            if (this.engine && this.prepared) this.getArenaViews();
        }
    }

    graphLatency() {
        if (!this.engine || !this.graphSupported) return 0;
        return this.exports.et_graph_latency(this.engine) >>> 0;
    }

    graphProcess(channelCount, frameCount, timeSeconds) {
        if (!this.engine || !this.graphSupported) return ET_ERR_STATE;
        this._refreshViews();
        return this.exports.et_graph_process(
            this.engine,
            channelCount >>> 0,
            frameCount >>> 0,
            timeSeconds
        );
    }

    graphSetInstanceParams(instanceId, packed, paramsHash, changedIndex) {
        if (!this.engine || !this.graphSupported) return ET_ERR_STATE;
        const values = packed instanceof Float32Array ? packed : Float32Array.from(packed || []);
        const byteLength = values.length * Float32Array.BYTES_PER_ELEMENT;
        if (byteLength > SCRATCH_BYTES) {
            throw new DspBindingError('Packed Graph parameters exceed the scratch-buffer capacity');
        }
        const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
        this._refreshViews();
        this._assertRange(ptr, byteLength, 'Packed Graph parameter block');
        new Float32Array(this._memoryBuffer, ptr, values.length).set(values);
        return this.exports.et_graph_set_instance_params(
            this.engine,
            instanceId,
            ptr,
            values.length,
            paramsHash >>> 0,
            changedIndex >>> 0
        );
    }

    graphReset() {
        if (!this.engine || !this.graphSupported) return ET_ERR_STATE;
        return this.exports.et_graph_reset(this.engine);
    }

    graphSnapshot() {
        if (!this.engine || !this.graphSupported) return null;
        const byteLength = this.exports.et_graph_snapshot_size(this.engine) >>> 0;
        if (byteLength === 0) return new Uint8Array();
        let ptr = 0;
        this._preparing = true;
        try {
            ptr = this.exports.malloc(byteLength) >>> 0;
            this._refreshViews();
            if (!ptr) throw new DspBindingError('Unable to allocate the Graph snapshot buffer');
            this._assertRange(ptr, byteLength, 'Graph snapshot');
            const status = this.exports.et_graph_snapshot_copy(
                this.engine,
                ptr,
                byteLength
            );
            if (status !== ET_OK) {
                throw new DspBindingError('DSP Graph snapshot could not be read');
            }
            return new Uint8Array(this.u8.slice(ptr, ptr + byteLength));
        } finally {
            if (ptr) this.exports.free(ptr);
            this._refreshViews();
            this._preparing = false;
            if (this.engine && this.prepared) this.getArenaViews();
        }
    }

    graphDiagnostic() {
        if (!this.engine || !this.graphSupported) return null;
        const ptr = this.exports.et_scratch_ptr(this.engine) >>> 0;
        this._refreshViews();
        this._assertRange(ptr, 24, 'Graph diagnostic');
        if (this.exports.et_graph_read_diagnostic(this.engine, ptr) !== ET_OK) return null;
        return {
            status: this.dataView.getInt32(ptr, true),
            kind: this.dataView.getUint32(ptr + 4, true),
            index: this.dataView.getUint32(ptr + 8, true),
            path: this.dataView.getUint32(ptr + 12, true),
            required: this.dataView.getUint32(ptr + 16, true),
            capacity: this.dataView.getUint32(ptr + 20, true)
        };
    }

    markFailed() {
        this.failed = true;
    }

    get live() {
        return Boolean(this.engine && this.prepared && !this.failed && !this.memoryGrowthViolation);
    }

    close() {
        this.destroyEngine();
    }
}

async function instantiateDspBinding(moduleOrBytes, {
    webAssembly = globalThis.WebAssembly,
    imports = null,
    debug = false,
    debugWrite = defaultDebugWrite,
    warning = defaultWarning,
    onUnexpectedMemoryGrowth = null
} = {}) {
    if (!webAssembly || typeof webAssembly.instantiate !== 'function') {
        throw new DspBindingError('WebAssembly.instantiate is unavailable');
    }

    let memory = null;
    let binding = null;
    let pendingGrowthNotification = false;
    const baseImports = createDspImports({
        getMemory: () => memory,
        debug,
        debugWrite,
        onMemoryGrowth: () => {
            if (binding) {
                binding.handleMemoryGrowthNotification();
            } else {
                pendingGrowthNotification = true;
            }
        }
    });
    const result = await webAssembly.instantiate(moduleOrBytes, mergeImports(baseImports, imports));
    const instance = result?.instance || result;
    memory = instance?.exports?.memory || null;
    binding = new DspEngineBinding(instance, { warning, onUnexpectedMemoryGrowth });
    if (pendingGrowthNotification) {
        binding.handleMemoryGrowthNotification();
    }
    return binding;
}
// __ETDSP_BINDING_INJECT_END__

// __ETMIDI_SCHEDULER_INJECT_START__
// This dependency-free scheduler is also injected into the standalone audio worklet.
const MIDI_EVENT_CAPACITY = 4096;
const MIDI_SYSTEM_RESET = 8192;
const MIDI_DRUM_MODE = 16384;
const MIDI_RESTORE_SLICE = 256;

function targetsInstance(targets, key, token) {
    for (let index = 0; index < targets.length; index++) {
        const target = targets[index];
        if (target.id === key && target.token === token) return true;
    }
    return false;
}

// Merge the parser's two ordered maps once, outside audio processing. A meter
// origin stays fixed through tempo changes; native code derives each bar from it.
function midiTransportPoints(timeline) {
    if (!timeline?.tempoMap?.length || !timeline?.timeSignatures?.length) return [];
    const points = [];
    let tempoIndex = 0, meterIndex = 0, tempo, meter;
    while (tempoIndex < timeline.tempoMap.length || meterIndex < timeline.timeSignatures.length) {
        const seconds = Math.min(timeline.tempoMap[tempoIndex]?.seconds ?? Infinity,
            timeline.timeSignatures[meterIndex]?.seconds ?? Infinity);
        while (timeline.tempoMap[tempoIndex]?.seconds === seconds) tempo = timeline.tempoMap[tempoIndex++];
        while (timeline.timeSignatures[meterIndex]?.seconds === seconds) meter = timeline.timeSignatures[meterIndex++];
        const bpm = 60000000 / tempo.microsecondsPerQuarter;
        points.push({ seconds, ppq: tempo.quarter + (seconds - tempo.seconds) * bpm / 60,
            barStartPpq: meter.quarter, bpm, numerator: meter.numerator, denominator: meter.denominator });
    }
    return points;
}

function midiMinimumPhysicalBpm(timeline) {
    const points = midiTransportPoints(timeline);
    return points.length ? points.reduce((minimum, point) => Math.min(minimum, point.bpm), Infinity) * .25 : 0;
}

function validateMidiSchedule(timeline, sampleRate, maximumSpeed = 4, maximumFrames = 128) {
    const window = maximumFrames / sampleRate * maximumSpeed;
    let first = 0;
    for (let index = 0; index < timeline.events.length; index++) {
        while (timeline.events[index].seconds - timeline.events[first].seconds >= window) first++;
        if (index - first + 1 > MIDI_EVENT_CAPACITY - 49) {
            const error = new Error('This MIDI file has too many simultaneous events to play.');
            error.code = 'midi-too-dense';
            throw error;
        }
    }
}

class MidiFrameScheduler {
    constructor(sampleRate) {
        this.sampleRate = sampleRate;
        this.instances = new Map();
        this.stagedInstances = new Map();
        this.timeline = null;
        this.generation = 0;
        this.playing = false;
        this.position = 0;
        this.anchorFrame = 0;
        this.speed = 1;
        this.gain = 1;
        this.clockReceipt = {};
        this.effectAnchors = [];
        this.maxEffectDelay = 0;
    }

    configure({ timeline = this.timeline, position = 0, anchorFrame = 0, speed = 1,
        gain = 1, playing = false, generation, preserveRelease = false, preparing = false, mode = 'reset' }) {
        if (!Number.isInteger(generation) || generation < this.generation) return false;
        if (!Number.isFinite(position) || !Number.isFinite(anchorFrame) ||
            !Number.isFinite(speed) || speed <= 0 || !Number.isFinite(gain)) return false;
        // The drain message clones the outgoing song. Reinstalling its map would
        // reset the clock while delayed audio from that song is still in flight.
        if (this.timeline !== timeline && (mode !== 'drain' || !this.transportPoints)) {
            this.transportPoints = midiTransportPoints(timeline);
        }
        if (mode !== 'drain') this.effectAnchors.length = 0;
        this.timeline = timeline;
        this.position = position;
        this.anchorFrame = anchorFrame;
        this.speed = speed;
        this.gain = gain;
        this.playing = playing;
        this.preparing = preparing;
        this.preparedNotified = false;
        this.generation = generation;
        this.endNotified = false;
        this.resetFlags = preserveRelease ? 9 : 1;
        this.mode = mode;
        this.input = null;
        this.pauseRequest = null;
        if (playing && this.transportPoints?.length) this.recordEffectAnchor();
        for (const state of this.instances.values()) {
            state.generation = -1;
            state.inputFrozen = state.inputResume = false;
            state.inputHydration = 0;
            // A newly ready paused bank has no restored timeline history.
            state.liveJoin = mode === 'live' || mode === 'resume' && (state.forceReset || state.restoring);
            state.joinInitialized = false;
            state.joinReset = mode === 'live' || mode === 'resume' && state.liveJoin;
        }
        return true;
    }

    configureInput({ generation, enabled, anchorFrame = 0 }) {
        if (!this.configure({ timeline: null, generation, anchorFrame, playing: enabled,
            preserveRelease: true, mode: 'input' })) return false;
        this.input = { enabled, targets: new Map(), events: [], serial: 0, hydrationSerial: 0, lastFrame: 0 };
        return true;
    }

    hydrateInput(key, token, events, activation) {
        if (!this.input || !Array.isArray(events) || events.length > MIDI_EVENT_CAPACITY * 2) return false;
        const state = this.instances.get(key);
        if (state?.inputHydration && activation !== state.inputHydration) return false;
        this.input.targets.set(key, { token, events, revision: (this.input.targets.get(key)?.revision ?? 0) + 1 });
        if (state) state.inputHydration = 0;
        return true;
    }

    enqueueInput(events) {
        if (!this.input?.enabled || !Array.isArray(events) ||
            this.input.events.length + events.length > MIDI_EVENT_CAPACITY) return false;
        for (const event of events) {
            if (!Number.isSafeInteger(event.frame) || event.frame < 0 || !Array.isArray(event.targets)) return false;
            // Arrival order is the performed order. A later batch can be stamped earlier, so frames
            // never step back; otherwise one quantum could receive decreasing offsets.
            const frame = event.frame > this.input.lastFrame ? event.frame : this.input.lastFrame;
            this.input.lastFrame = frame;
            this.input.events.push({ ...event, frame, serial: ++this.input.serial });
        }
        return true;
    }

    processInputInstance(binding, key, frame, frames, delay, enabled, ready) {
        const state = this.instances.get(key), input = this.input;
        if (!state || state.failed) return true;
        if (input.enabled && state.inputHydration) return false;
        if (state.inputFrozen && !state.inputResume) return false;
        const snapshot = input.targets.get(key);
        if (state.generation !== this.generation || state.forceReset || state.liveJoin) {
            if (input.enabled && (!enabled || !snapshot || snapshot.token !== state.token)) return false;
            state.batchCount = 0;
            this.send(binding, state, this.resetFlags);
            state.generation = this.generation;
            state.enabled = enabled;
            state.forceReset = state.liveJoin = state.restoring = false;
            state.paused = false;
            state.inputFrozen = state.inputResume = false;
            state.draining = !input.enabled;
            state.inputCursor = 0;
            state.inputOrigin = frame;
            state.clockFrame = 0;
            state.inputRevision = snapshot?.revision;
            if (input.enabled) {
                binding.instanceSetMidiGain(state.instanceId, 1);
                for (const event of snapshot.events) {
                    this.append(state, event.status, event.data1, event.data2, 0, event.noteId ?? 0, event.flags ?? 0);
                    if (state.batchCount === MIDI_EVENT_CAPACITY) { this.send(binding, state, 512); state.batchCount = 0; }
                }
                if (state.batchCount) this.send(binding, state, 512);
            }
            state.batchCount = 0;
        }
        if (!input.enabled) {
            this.clock(binding, state, state.clockFrame, 1);
            state.clockFrame += frames;
            return true;
        }
        if (!enabled) return false;
        if (!ready) {
            // A newly prepared target consumes current channel state without
            // replaying cold NoteOns after prefix readiness. The draft cursor is
            // still committed only after this actual native process callback.
            state.batchCount = 0;
            let systemReset = false;
            for (const event of input.events) {
                if (event.serial <= state.inputCursor) continue;
                if (event.frame + delay >= frame + frames) break;
                const kind = event.status & 0xf0;
                if (kind !== 0x80 && kind !== 0x90 && targetsInstance(event.targets, key, state.token)) {
                    this.append(state, event.status, event.data1, event.data2, 0,
                        event.systemReset || 0, event.systemReset ? MIDI_SYSTEM_RESET : event.drumMode ? MIDI_DRUM_MODE : 0);
                    systemReset ||= !!event.systemReset;
                }
                state.inputCursor = event.serial;
            }
            if (state.batchCount) this.send(binding, state, systemReset ? 0 : 512);
            state.batchCount = 0;
            this.clock(binding, state, state.clockFrame, 0);
            return true;
        }
        this.pendingHistory(binding, state);
        const clock = Math.max(state.clockFrame, frame - state.inputOrigin);
        state.batchCount = 0;
        if (state.inputResume) {
            this.send(binding, state, 32);
            this.clock(binding, state, clock, 0);
            this.append(state, 0, 0, 0, 0, 0, 32, clock);
            state.inputFrozen = state.inputResume = false;
        } else this.clock(binding, state, clock, 1);
        state.paused = false;
        for (const event of input.events) {
            if (event.serial <= state.inputCursor) continue;
            const at = event.frame + delay;
            if (at >= frame + frames) break;
            if (targetsInstance(event.targets, key, state.token))
                this.append(state, event.status, event.data1, event.data2, Math.max(0, at - frame),
                    event.systemReset || event.serial, event.systemReset ? MIDI_SYSTEM_RESET : event.drumMode ? MIDI_DRUM_MODE : 0);
            state.inputCursor = event.serial;
        }
        this.send(binding, state);
        state.clockFrame = clock + frames;
        return true;
    }

    finishInputFrame(frame) {
        const events = this.input?.events;
        if (!events?.length) return;
        // Compact in place; the queue is drained every render quantum.
        let kept = 0;
        for (const event of events) {
            // Losing processing ownership retires pending actions, including
            // future events. Rejoining receives current controls separately.
            const targets = event.targets;
            let retained = 0, pending = event.frame >= frame;
            for (const target of targets) {
                const state = this.instances.get(target.id);
                if (!state || state.failed || !state.enabled || state.token !== target.token) continue;
                targets[retained++] = target;
                if ((state.inputCursor ?? 0) < event.serial) pending = true;
            }
            targets.length = retained;
            if (retained && pending) events[kept++] = event;
        }
        events.length = kept;
    }

    start(generation, anchorFrame) {
        if (generation !== this.generation || !Number.isFinite(anchorFrame)) return false;
        this.playing = true;
        this.preparing = false;
        this.anchorFrame = anchorFrame;
        if (this.transportPoints?.length) this.recordEffectAnchor();
        return true;
    }

    requestPause(generation, frame) {
        if (!Number.isInteger(generation) || generation <= this.generation || !Number.isSafeInteger(frame) || frame < 0) return false;
        this.pauseRequest = { frame, position: Math.min(this.currentPosition(frame), this.timeline?.duration ?? Infinity), generation };
        if (!this.playing) { this.position = this.pauseRequest.position; this.anchorFrame = frame; this.playing = true; }
        this.generation = generation;
        this.mode = 'retime';
        this.preparing = false;
        this.preparedNotified = false;
        return true;
    }

    finishPause(frame) {
        if (!this.pauseRequest) return null;
        if (frame < this.pauseRequest.frame) return null;
        const request = this.pauseRequest;
        for (const state of this.instances.values()) if (state.enabled && !state.paused) return null;
        this.position = request.position;
        this.effectEnd = request.position;
        this.playing = false;
        this.preparing = false;
        this.mode = 'pause';
        this.pauseRequest = null;
        return request;
    }

    setSpeed(speed, position, anchorFrame) {
        if (!Number.isFinite(speed) || speed <= 0 || !Number.isFinite(position) || !Number.isFinite(anchorFrame)) return false;
        this.position = position;
        this.anchorFrame = anchorFrame;
        this.speed = speed;
        if (this.playing && this.transportPoints?.length) this.recordEffectAnchor();
        for (const state of this.instances.values()) state.retime = true;
        return true;
    }

    register(key, instanceId, token = 0, channel = 0) {
        const previous = this.instances.get(key);
        if (previous?.instanceId === instanceId) {
            if (previous.token !== token || previous.channel !== channel) {
                previous.token = token; previous.channel = channel; previous.generation = -1; previous.forceReset = true;
                previous.failed = false;
            }
            return previous;
        }
        // Every field is declared here, so the per-quantum draft copy keeps one
        // object shape and discards uncommitted fields uniformly.
        const state = { instanceId, token, channel, generation: -1, cursor: 0, restoring: true,
            enabled: false, ended: false, target: 0, forceReset: true, clockFrame: 0, clockOrigin: null,
            pool: Array.from({ length: MIDI_EVENT_CAPACITY }, () => ({ offsetFrames: 0,
                status: 0, data1: 0, data2: 0, noteId: 0, flags: 0, renderFrame: 0 })), batchCount: 0,
            failed: undefined, paused: undefined, draining: undefined, retime: undefined, activation: undefined,
            needsReattack: undefined, historyAwait: undefined, historyTargetRequested: undefined,
            transportFrame: undefined, transportSeconds: undefined, liveJoin: undefined,
            joinInitialized: undefined, joinReset: undefined, ownershipActive: undefined,
            inputCursor: undefined, inputOrigin: undefined, inputRevision: undefined, inputHydration: undefined,
            inputFrozen: undefined, inputResume: undefined };
        this.instances.set(key, state);
        this.stagedInstances.set(key, { state, draft: { ...state }, pending: false });
        return state;
    }

    // Delivery precedes rendering, but the public cursor describes completed audio.
    stageInstance(binding, key, frame, frames, delay = 0, enabled = true, ready = true) {
        const stage = this.stagedInstances.get(key);
        if (!stage || stage.state !== this.instances.get(key)) return false;
        Object.assign(stage.draft, stage.state);
        this.instances.set(key, stage.draft);
        try {
            const prepared = this.processInstance(binding, key, frame, frames, delay, enabled, ready);
            stage.generation = this.generation;
            stage.pending = true;
            return prepared;
        } finally {
            this.instances.set(key, stage.state);
        }
    }

    commitInstances(binding) {
        try {
            for (const [key, stage] of this.stagedInstances) {
                if (!stage.pending || stage.generation !== this.generation || this.instances.get(key) !== stage.state) continue;
                const state = stage.draft;
                if (state.enabled && !state.restoring && !state.liveJoin && !state.failed &&
                    binding.instanceMidiClock) {
                    const receipt = binding.instanceMidiClock(state.instanceId, this.clockReceipt);
                    if (receipt.generation !== this.generation || receipt.frame !== state.clockFrame)
                        throw new Error('MIDI audio processing did not commit its scheduled frames');
                }
            }
            for (const [key, stage] of this.stagedInstances)
                if (stage.pending && stage.generation === this.generation && this.instances.get(key) === stage.state)
                    Object.assign(stage.state, stage.draft);
        } finally {
            for (const stage of this.stagedInstances.values()) stage.pending = false;
        }
    }

    currentPosition(frame, delay = 0) {
        if (!this.playing || frame <= this.anchorFrame + delay) return this.position;
        return this.position + (frame - this.anchorFrame - delay) / this.sampleRate * this.speed;
    }

    // Keep prior rates until audio already in the pipeline reaches the last delayed effect.
    recordEffectAnchor() {
        const anchors = this.effectAnchors;
        const oldest = this.anchorFrame - this.maxEffectDelay;
        while (anchors.length && anchors.at(-1).frame >= this.anchorFrame) anchors.pop();
        while (anchors.length > 1 && anchors[1].frame <= oldest) anchors.shift();
        anchors.push({ frame: this.anchorFrame, position: this.position, speed: this.speed });
        this.effectEnd = this.timeline.duration;
    }

    // Effects follow the input audio, without registering as MIDI event destinations.
    // The anchor is relative to this block so playback may start partway through it.
    syncEffectTransport(binding, instanceId, frame, frames, delay) {
        if (delay > this.maxEffectDelay) this.maxEffectDelay = delay;
        const sourceFrame = frame - delay;
        const anchors = this.effectAnchors;
        let index = anchors.length - 1;
        while (index > 0 && anchors[index].frame >= sourceFrame + frames) index--;
        const anchor = anchors[index];
        const duration = this.pauseRequest?.position ?? (anchor ? this.effectEnd : 0);
        const speed = anchor?.speed ?? 1;
        const elapsed = anchor ? sourceFrame - anchor.frame : 0;
        const position = anchor ? anchor.position + Math.max(0, elapsed) / this.sampleRate * speed : 0;
        const playing = position < duration && this.transportPoints?.length;
        const offset = playing && elapsed < 0 ? -elapsed : 0;
        if (binding.instanceSetMidiTransport(instanceId, offset, position, speed, duration,
            playing ? 3 : 0) !== 0) {
            throw new Error('MIDI effect transport update failed');
        }
    }

    send(binding, state, flags = 0) {
        if (binding.instanceSetMidiEvents(state.instanceId, state.pool, this.generation, flags, state.batchCount) !== 0) {
            throw new Error('MIDI event delivery failed');
        }
    }

    append(state, status, data1, data2, offsetFrames, noteId, flags = 0, renderFrame = 0) {
        if (state.batchCount >= MIDI_EVENT_CAPACITY) throw new Error('MIDI event capacity exceeded');
        const target = state.pool[state.batchCount++];
        target.offsetFrames = offsetFrames;
        target.status = status;
        target.data1 = data1;
        target.data2 = data2 ?? 0;
        target.noteId = flags === MIDI_SYSTEM_RESET || (status & 0xf0) === 0x90 && data2 > 0 ? noteId : 0;
        target.flags = flags;
        target.renderFrame = renderFrame;
    }

    restoreInstanceState(key, { cursor, clockFrame }) {
        const state = this.instances.get(key);
        if (!state || !Number.isInteger(cursor) || cursor < 0 || cursor > (this.timeline?.events.length ?? 0) ||
            !Number.isSafeInteger(clockFrame) || clockFrame < 0) return false;
        state.cursor = cursor;
        state.clockFrame = clockFrame;
        state.forceReset = false;
        state.enabled = true;
        state.liveJoin = false;
        state.restoring = false;
        return true;
    }

    clock(binding, state, frame, flags) {
        if (binding.instanceSetMidiTransport) {
            const history = flags === 2;
            if (binding.instanceSetMidiTransport(state.instanceId, history ? 0 : state.transportFrame ?? 0,
                history ? 0 : state.transportSeconds ?? 0, this.speed, this.timeline?.duration ?? 0,
                this.timeline && this.transportPoints?.length ? 3 : 0) !== 0) {
                throw new Error('MIDI musical transport update failed');
            }
        }
        if (!binding.instanceSetMidiClock) return;
        if (binding.instanceSetMidiClock(state.instanceId, frame, this.generation, flags) !== 0) {
            throw new Error('MIDI render clock update failed');
        }
    }

    pendingHistory(binding, state) {
        const flags = binding.instanceMidiState?.(state.instanceId) ?? 0;
        if (flags & 8) {
            const error = new Error('Instrument script execution failed');
            error.code = 'instrument-script-failed';
            throw error;
        }
        return (flags & 16) !== 0;
    }

    retireFailedInstance(key) {
        const state = this.instances.get(key);
        if (!state) return;
        state.failed = true;
        state.enabled = false;
        state.ownershipActive = false;
        state.restoring = false;
        state.draining = false;
        state.paused = true;
        state.batchCount = 0;
    }

    joinLiveInstance(key, reset = false) {
        const state = this.instances.get(key);
        if (!state) return;
        state.liveJoin = true;
        state.joinInitialized = false;
        state.joinReset = reset;
        state.generation = -1;
    }

    prepareLiveJoin(binding, state, frame, frames, delay, ready) {
        if (state.generation !== this.generation || !state.joinInitialized) {
            this.send(binding, state, !state.joinInitialized && (state.joinReset || state.forceReset) ? this.resetFlags : 64);
            state.generation = this.generation;
            state.enabled = true;
            state.forceReset = false;
            if (!state.joinInitialized) {
                state.cursor = 0;
                state.clockFrame = 0;
                state.clockOrigin = null;
                state.paused = false;
                state.ended = false;
                state.activation = 0;
                state.restoring = false;
                state.joinInitialized = true;
            }
            this.clock(binding, state, state.clockFrame, 0);
        }
        const pauseFrame = this.pauseRequest ? this.pauseRequest.frame + delay : Infinity;
        const targetFrame = pauseFrame < frame + frames ? pauseFrame : frame;
        const target = this.currentPosition(targetFrame, delay);
        const events = this.timeline?.events ?? [];
        let visited = 0;
        while (state.cursor < events.length && events[state.cursor].seconds < target && visited++ < MIDI_RESTORE_SLICE) {
            const event = events[state.cursor++], kind = event.status & 0xf0;
            // Availability is not seek history: hydrate channel transactions,
            // never old notes, controller-triggered samples or script callbacks.
            if (kind !== 0x80 && kind !== 0x90) this.append(state, event.status, event.data1, event.data2,
                0, event.systemReset || 0, event.systemReset ? MIDI_SYSTEM_RESET : event.drumMode ? MIDI_DRUM_MODE : 0);
        }
        if (state.batchCount) this.send(binding, state, 512);
        state.batchCount = 0;
        if (state.cursor < events.length && events[state.cursor].seconds < target) return false;
        if (pauseFrame < frame + frames) {
            this.send(binding, state, 16);
            state.paused = true;
            state.liveJoin = false;
            return true;
        }
        if (!ready) return false;
        state.liveJoin = false;
        state.transportFrame = state.clockFrame;
        state.transportSeconds = target;
        state.activation = 32;
        return true;
    }

    processInstance(binding, key, frame, frames, delay = 0, enabled = true, ready = true) {
        if (this.input) return this.processInputInstance(binding, key, frame, frames, delay, enabled, ready);
        const state = this.instances.get(key);
        if (!state) return false;
        if (state.failed) return true;
        this.pendingHistory(binding, state);
        const timed = typeof binding.instanceSetMidiClock === 'function';
        state.batchCount = 0;
        if (state.liveJoin && !this.prepareLiveJoin(binding, state, frame, frames, delay, ready)) return false;
        if (state.generation !== this.generation || state.enabled !== enabled) {
            const mode = state.forceReset || state.enabled !== enabled ? 'reset' : this.mode;
            this.send(binding, state, mode === 'pause' ? 16 : mode === 'resume' ? 32 : mode === 'retime' ? 64 :
                mode === 'drain' ? 128 : this.resetFlags);
            state.generation = this.generation;
            state.enabled = enabled;
            state.forceReset = false;
            state.draining = mode === 'drain';
            if (mode === 'reset') {
                state.paused = false;
                state.cursor = 0;
                state.restoring = true;
                state.ended = false;
                state.historyAwait = false;
                state.historyTargetRequested = false;
                state.clockOrigin = null;
                state.clockFrame = Math.round(this.position * this.sampleRate / this.speed);
                state.transportFrame = 0;
                state.transportSeconds = 0;
            } else {
                state.restoring = false;
                state.needsReattack = false;
                state.activation = mode === 'resume' ? 32 : 0;
                if (mode === 'resume') state.paused = false;
                state.clockOrigin = mode === 'resume' ? null : state.clockOrigin;
                if (mode === 'resume') {
                    state.transportFrame = state.clockFrame;
                    state.transportSeconds = this.position;
                }
            }
            state.target = this.currentPosition(frame, delay);
        }
        if (state.retime) {
            this.send(binding, state, 64);
            state.transportFrame = state.clockOrigin === null ? state.clockFrame : Math.max(state.clockFrame, frame + state.clockOrigin);
            state.transportSeconds = this.currentPosition(frame, delay);
            state.retime = false;
        }
        binding.instanceSetMidiGain(state.instanceId, this.gain);
        if (!this.timeline || !enabled) { this.clock(binding, state, state.clockFrame, 0); return true; }
        if (state.paused) { this.clock(binding, state, state.clockFrame, 0); return true; }
        if (!this.playing && !this.preparing) {
            if (state.draining && state.clockOrigin !== null) {
                const base = Math.max(state.clockFrame, frame + state.clockOrigin);
                this.clock(binding, state, base, 1);
                state.clockFrame = base + frames;
            } else this.clock(binding, state, state.clockFrame, 0);
            return true;
        }
        const events = this.timeline.events;
        if (state.restoring) {
            if (state.historyAwait && this.pendingHistory(binding, state)) return false;
            state.historyAwait = false;
            state.target = this.currentPosition(frame, delay);
            const seekFrame = Math.round(state.target * this.sampleRate / this.speed);
            let visited = 0;
            while (state.cursor < events.length && events[state.cursor].seconds < state.target &&
                visited++ < MIDI_RESTORE_SLICE) {
                const event = events[state.cursor++];
                this.append(state, event.status, event.data1, event.data2, 0, event.systemReset || state.cursor,
                    event.systemReset ? MIDI_SYSTEM_RESET : event.drumMode ? MIDI_DRUM_MODE : 0, (event.systemReset || event.drumMode) ? 0 : Math.round(event.seconds * this.sampleRate / this.speed));
            }
            if (state.batchCount) {
                this.send(binding, state, 2);
                this.clock(binding, state, state.pool[state.batchCount - 1].renderFrame, 2);
                state.historyAwait = true;
            }
            state.batchCount = 0;
            if (state.historyAwait && this.pendingHistory(binding, state)) return false;
            if (state.cursor < events.length && events[state.cursor].seconds < state.target) return false;
            if (!state.historyTargetRequested) {
                this.clock(binding, state, seekFrame, 2);
                state.historyTargetRequested = true;
                state.historyAwait = true;
            }
            if (this.pendingHistory(binding, state)) return false;
            state.restoring = false;
            state.needsReattack = state.cursor > 0;
            state.activation = timed ? 4 : state.needsReattack ? 4 : 0;
            state.clockFrame = seekFrame;
            state.transportFrame = seekFrame;
            state.transportSeconds = state.target;
        }
        if (!this.playing) { this.clock(binding, state, state.clockFrame, 0); return true; }
        if (state.activation) {
            const start = this.anchorFrame + delay;
            this.clock(binding, state, state.clockFrame, 0);
            if (start >= frame + frames) return true;
            const activationFrame = start > frame ? start : frame;
            if (this.position < this.timeline.duration) {
                // Reserved internal marker: restore held voices exactly at this instance's origin.
                this.append(state, 0, 0, 0, activationFrame - frame, 0, state.activation, state.clockFrame);
            } else if (timed) this.append(state, 0, 0, 0, activationFrame - frame, 0, 128, state.clockFrame);
            state.clockOrigin = state.clockFrame - activationFrame;
            state.activation = 0;
            state.needsReattack = false;
        } else {
            if (state.clockOrigin === null) state.clockOrigin = state.clockFrame - Math.max(frame, this.anchorFrame + delay);
            const base = Math.max(state.clockFrame, frame + state.clockOrigin);
            this.clock(binding, state, base, 1);
        }
        const pauseFrame = this.pauseRequest ? this.pauseRequest.frame + delay : Infinity;
        const blockEnd = Math.min(frame + frames, pauseFrame);
        while (state.cursor < events.length) {
            const event = events[state.cursor];
            const eventFrame = this.anchorFrame + Math.round((event.seconds - this.position) *
                this.sampleRate / this.speed) + delay;
            if (eventFrame >= blockEnd) break;
            state.cursor++;
            this.append(state, event.status, event.data1, event.data2, eventFrame > frame ? eventFrame - frame : 0,
                event.systemReset || state.cursor, event.systemReset ? MIDI_SYSTEM_RESET : event.drumMode ? MIDI_DRUM_MODE : 0,
                (event.systemReset || event.drumMode) ? 0 : Math.max(state.clockFrame, eventFrame + state.clockOrigin));
        }
        const endFrame = this.anchorFrame + Math.round((this.timeline.duration - this.position) *
            this.sampleRate / this.speed) + delay;
        if (!state.ended && endFrame < blockEnd) {
            const offset = endFrame > frame ? endFrame - frame : 0;
            if (timed) this.append(state, 0, 0, 0, offset, 0, 128,
                Math.max(state.clockFrame, endFrame + state.clockOrigin));
            else for (let channel = 0; channel < 16; channel++) {
                this.append(state, 0xb0 | channel, 64, 0, offset, 0);
                this.append(state, 0xb0 | channel, 66, 0, offset, 0);
                this.append(state, 0xb0 | channel, 123, 0, offset, 0);
            }
            state.ended = true;
        }
        if (pauseFrame < frame + frames) {
            const frozenClock = Math.max(state.clockFrame, pauseFrame + state.clockOrigin);
            this.append(state, 0, 0, 0, Math.max(0, pauseFrame - frame), 0, 16, frozenClock);
            state.paused = true;
        }
        if (state.batchCount) this.send(binding, state);
        if (state.clockOrigin !== null) state.clockFrame = Math.max(state.clockFrame, blockEnd + state.clockOrigin);
        return true;
    }
}
// __ETMIDI_SCHEDULER_INJECT_END__

const JS_FALLBACK_SAMPLE_CHANNEL_BUDGET = 96000;

const SFZ_NO_PAGE_REQUESTS = Object.freeze([]);
const SFZ_RUNTIME_EVENT_KIND = { type: 'sfzSampleAvailability', causes: ['available', 'sampleUnavailable'] };
const DSP_RUNTIME_EVENT_KINDS = new Map([
    ['TubeSimulatorPlugin', { type: 'tubeSimulatorCircuitFault', causes: ['none', 'feedbackOscillation', 'processingSafetyFailure'] }],
    ['AdaptivePredictionEffectPlugin', { type: 'adaptivePredictionFault', causes: ['none', 'numericalFailure'] }],
    ['SoundFontPlayerPlugin', SFZ_RUNTIME_EVENT_KIND],
    ['SFZNotePlayerPlugin', SFZ_RUNTIME_EVENT_KIND]
]);

function jsOversamplingLatency(parameters, maximum = 8) {
    const factor = parameters.os;
    return factor === 2 || factor === 4 || factor === 8 || factor === maximum ? 64 : 0;
}

const JS_FALLBACK_LATENCY_RESOLVERS = new Map([
    ...[
        'SaturationPlugin', 'DynamicSaturationPlugin', 'ExciterPlugin',
        'HarmonicDistortionPlugin', 'MultibandSaturationPlugin'
    ].map(type => [type, (_sampleRate, parameters) => jsOversamplingLatency(parameters)]),
    ['HardClippingPlugin', (_sampleRate, parameters) => jsOversamplingLatency(parameters, 16)],
    ['BrickwallLimiterPlugin', (sampleRate, parameters) => {
        const lookahead = Math.ceil((parameters.la ?? 0) * sampleRate * 0.001);
        return (lookahead > 0 ? lookahead : 1) + jsOversamplingLatency(parameters);
    }],
    ['FrequencyShifterPlugin', sampleRate => {
        const hilbertStride = sampleRate <= 48000 ? 1 : (sampleRate <= 96000 ? 2 : 4);
        return 114 * hilbertStride;
    }]
]);

function resolveJsFallbackLatency(pluginType, sampleRate, parameters = {}) {
    if (typeof pluginType !== 'string' || !Number.isFinite(sampleRate) || sampleRate <= 0) {
        return 0;
    }
    const resolver = JS_FALLBACK_LATENCY_RESOLVERS.get(pluginType);
    return resolver ? resolver(sampleRate, parameters) >>> 0 : 0;
}

function requiresWasmExecution(plugin) {
    return plugin?.executionCapabilities?.requiresWasm === true;
}

function jsFallbackCapacityLimit(plugin) {
    const capacity = plugin?.executionCapabilities?.jsFallbackCapacity;
    if (!capacity || typeof capacity !== 'object' ||
        !Number.isFinite(capacity.maxJsFallbackSampleChannels) ||
        capacity.maxJsFallbackSampleChannels <= 0) return null;
    return capacity.maxJsFallbackSampleChannels;
}

function jsFallbackSampleChannelCost(plugin, sampleRate, outputChannelCount) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) return 0;
    const selection = workletChannelSelection(plugin.channel, outputChannelCount);
    const actualProcessingChannelCount = selection?.availableChannels === selection.requiredChannels
        ? selection.requiredChannels
        : 0;
    return sampleRate * actualProcessingChannelCount;
}

function workletChannelSelection(channel, outputChannelCount) {
    let mode;
    let firstChannel;
    let requiredChannels;
    switch (channel) {
        case 'A':
            mode = 'all';
            firstChannel = 0;
            requiredChannels = outputChannelCount;
            break;
        case 'L':
            mode = 'single';
            firstChannel = 0;
            requiredChannels = 1;
            break;
        case 'R':
            mode = 'single';
            firstChannel = 1;
            requiredChannels = 1;
            break;
        case null:
        case undefined:
            mode = outputChannelCount === 1 ? 'mono' : 'stereo-pair';
            firstChannel = 0;
            requiredChannels = outputChannelCount === 1 ? 1 : 2;
            break;
        case '34':
            mode = 'stereo-pair';
            firstChannel = 2;
            requiredChannels = 2;
            break;
        case '56':
            mode = 'stereo-pair';
            firstChannel = 4;
            requiredChannels = 2;
            break;
        case '78':
            mode = 'stereo-pair';
            firstChannel = 6;
            requiredChannels = 2;
            break;
        case '910':
        case '1112':
        case '1314':
        case '1516':
            mode = 'stereo-pair';
            firstChannel = Number(channel.slice(0, channel.length / 2)) - 1;
            requiredChannels = 2;
            break;
        default: {
            const parsedChannel = parseInt(channel, 10);
            if (isNaN(parsedChannel) || parsedChannel <= 0) return null;
            mode = 'single';
            firstChannel = parsedChannel - 1;
            requiredChannels = 1;
            break;
        }
    }
    const remainingChannels = outputChannelCount - firstChannel;
    const availableChannels = remainingChannels <= 0
        ? 0
        : (remainingChannels < requiredChannels ? remainingChannels : requiredChannels);
    return { mode, firstChannel, requiredChannels, availableChannels };
}

function workletRoutingSelection(channel, outputChannelCount, executionBypassed = false) {
    const selection = workletChannelSelection(channel, outputChannelCount);
    if (!selection) return null;
    if (selection.availableChannels === selection.requiredChannels) return selection;
    if (executionBypassed && selection.availableChannels === 1) {
        return {
            mode: 'single',
            firstChannel: selection.firstChannel,
            requiredChannels: 1,
            availableChannels: 1
        };
    }
    return null;
}

function pluginExecutionUnsupportedReason(plugin, sampleRate, outputChannelCount) {
    const capabilities = plugin?.executionCapabilities;
    if (!capabilities || typeof capabilities !== 'object') return null;
    if (Array.isArray(capabilities.supportedSampleRates) &&
        !capabilities.supportedSampleRates.includes(sampleRate)) {
        return 'unsupportedSampleRate';
    }
    if (Array.isArray(capabilities.supportedChannelModes)) {
        const selection = workletChannelSelection(plugin.channel, outputChannelCount);
        if (!selection ||
            !capabilities.supportedChannelModes.includes(selection.mode) ||
            selection.availableChannels !== selection.requiredChannels) {
            return 'unsupportedChannelMode';
        }
    }
    if (Number.isInteger(capabilities.minimumChannelCount) && outputChannelCount < capabilities.minimumChannelCount) {
        return 'unsupportedChannelMode';
    }
    return null;
}
// Port messages that change the pipeline and therefore pass the output gate.
const MUTATION_MESSAGE_TYPES = new Set([
    'updatePlugin',
    'updatePlugins',
    'batchUpdatePlugins',
    'addPlugin',
    'removePlugin',
    'reorderPlugin',
    'reset',
    'setOutputDelay',
    'setNetworkReceiveSession',
    'setNetworkOutputLocalDelay',
    'dspEnableTypes',
    'dspModule'
]);
const EMPTY_NODE_ACTIONS = new Map();
// Stands in for every delay line a candidate plan would allocate: only the
// identity change against the adopted plan matters for the predicate.
const CANDIDATE_DELAY_LINE = Object.freeze({});
// Upper bound for holding the gate closed while an inserted instance waits
// for its asset (a main-thread failure may never clear the pending flag).
const ASSET_HOLD_SECONDS = 3;
const FIR_CONVOLVER_PLUGIN_TYPES = new Set([
    'BassManagementPlugin',
    'FIRCrossoverPlugin',
    'FiveBandFIRPEQPlugin',
    'GroupDelayEqPlugin',
    'GroupDelayPEQPlugin',
    'CrosstalkCancellationPlugin',
    'HeadphoneEQPlugin',
    'RoomEqPlugin',
    'SpeakerVirtualizerPlugin'
]);
const ET_DSP_MAX_CHANNELS = 16;
const ET_DSP_DEFAULT_MAX_FRAMES = 128;
// Network Output: the final stage sends 44.1 kHz / 16-bit stereo PCM to a
// MessagePort in fixed-size packets and applies the local L0 delay stage.
const NETWORK_OUTPUT_SAMPLE_RATE = 44100;
const NETWORK_OUTPUT_PACKET_FRAMES = 2048;
const NETWORK_OUTPUT_DELAY_CAPACITY_MS = 8000;
const NETWORK_OUTPUT_RESAMPLER_TAPS = 64;
const NETWORK_OUTPUT_RESAMPLER_PHASES = 1024;

// Fixed-ratio windowed-sinc resampler from the context rate to the selected rate for the
// Network Output feed (64 taps, 1024 phases, Blackman window, per-phase unity gain).
class NetworkOutputResampler {
    constructor(sampleRate, maxFrameCount, outputRate = NETWORK_OUTPUT_SAMPLE_RATE) {
        const taps = NETWORK_OUTPUT_RESAMPLER_TAPS;
        const phases = NETWORK_OUTPUT_RESAMPLER_PHASES;
        const cutoff = 0.94 * (sampleRate > outputRate
            ? outputRate / sampleRate : 1);
        this.coefficients = new Float32Array(taps * phases);
        for (let phase = 0; phase < phases; phase++) {
            let sum = 0;
            for (let tap = 0; tap < taps; tap++) {
                const distance = tap - taps / 2 + 1 - phase / phases;
                const angle = Math.PI * cutoff * distance;
                const sinc = angle === 0 ? 1 : Math.sin(angle) / angle;
                const window = 0.42 - 0.5 * Math.cos(2 * Math.PI * tap / (taps - 1)) +
                    0.08 * Math.cos(4 * Math.PI * tap / (taps - 1));
                const value = cutoff * sinc * window;
                this.coefficients[phase * taps + tap] = value;
                sum += value;
            }
            for (let tap = 0; tap < taps; tap++) this.coefficients[phase * taps + tap] /= sum;
        }
        this.step = sampleRate / outputRate;
        // The ring keeps every block plus the kernel span around the read position.
        let ringFrames = 1;
        while (ringFrames < maxFrameCount + 2 * taps) ringFrames <<= 1;
        this.ringMask = ringFrames - 1;
        this.ringLeft = new Float32Array(ringFrames);
        this.ringRight = new Float32Array(ringFrames);
        const outputCapacity = Math.ceil(maxFrameCount / this.step) + 2;
        this.outLeft = new Float32Array(outputCapacity);
        this.outRight = new Float32Array(outputCapacity);
        this.writeFrame = 0;
        this.readPosition = 0;
    }

    // Appends one block and renders every output frame it completes into
    // outLeft/outRight. Returns the rendered frame count.
    reset() {
        this.writeFrame = 0;
        this.readPosition = 0;
    }

    process(left, right, frameCount) {
        const taps = NETWORK_OUTPUT_RESAMPLER_TAPS;
        const phases = NETWORK_OUTPUT_RESAMPLER_PHASES;
        const half = taps / 2;
        const mask = this.ringMask;
        for (let frame = 0; frame < frameCount; frame++) {
            const index = (this.writeFrame + frame) & mask;
            this.ringLeft[index] = left[frame];
            this.ringRight[index] = right[frame];
        }
        this.writeFrame += frameCount;
        let rendered = 0;
        for (;;) {
            const center = Math.floor(this.readPosition);
            if (center + half >= this.writeFrame) break;
            const phase = Math.floor((this.readPosition - center) * phases);
            const base = phase * taps;
            let l = 0, r = 0;
            for (let tap = 0; tap < taps; tap++) {
                const sourceFrame = center + tap - half + 1;
                if (sourceFrame < 0) continue;
                const index = sourceFrame & mask;
                const coefficient = this.coefficients[base + tap];
                l += this.ringLeft[index] * coefficient;
                r += this.ringRight[index] * coefficient;
            }
            this.outLeft[rendered] = l;
            this.outRight[rendered] = r;
            rendered++;
            this.readPosition += this.step;
        }
        return rendered;
    }
}
// Plugins whose analysis restarts when playback reaches the next track.
const ET_STREAM_BOUNDARY_TIMING = Object.freeze({
    RhythmAnalyzerPlugin: 'exact',
    F0SaturationPlugin: 'exact',
    NoteSpectrogramPlugin: 'quantum',
    HarmonicEQPlugin: 'quantum',
    JustIntonationPlugin: 'quantum',
    ModeSwapPlugin: 'quantum',
    PitchCorrectionPlugin: 'quantum'
});
const ET_HARMONY_BOUNDARY_TYPES = new Set(['NoteSpectrogramPlugin', 'JustIntonationPlugin', 'ModeSwapPlugin', 'PitchCorrectionPlugin']);
const ET_DSP_ERR_ARGS = -1;
const ET_DSP_TELEMETRY_BYTES = 256 * 1024;
// SFZ sample banks have a separate allowance; other assets retain their existing budget.
// The 2 GiB module ceiling leaves 896 MiB for arenas, kernels, and replacement probes.
const ET_DSP_ASSET_AGGREGATE_BUDGET_BYTES = 128 * 1024 * 1024;
const ET_DSP_SFZ_ASSET_AGGREGATE_BUDGET_BYTES = 1024 * 1024 * 1024;
const ET_DSP_FIR_REPLACEMENT_DRY_MODE = -1;
const ET_DSP_FIR_REPLACEMENT_DRY_READY = 1 << 16;
const ET_DSP_PACKET_POOL_SIZE = 3;
const ET_HQ_TELEMETRY_BYTES = 16 + 48 + 2048 * 8;
const ET_DSP_PIPELINE_FALLBACK = 0;
const ET_DSP_PIPELINE_PROCESSED = 1;
const ET_DSP_PIPELINE_ARENA_INVALID = -1;
const ET_DSP_PIPELINE_VERSION = 1;
const ET_DSP_PIPELINE_HEADER_BYTES = 8;
const ET_DSP_PIPELINE_NODE_BYTES = 12;
const ET_DSP_PIPELINE_MAX_NODES = 128;
const DISPLAY_ONLY_DSP_TYPES = new Set([
    'AnalogMeterPlugin',
    'ChromaSpiralPlugin',
    'LevelMeterPlugin',
    'NoteSpectrogramPlugin',
    'OscilloscopePlugin',
    'PitchMeterPlugin',
    'RhythmAnalyzerPlugin',
    'SpectrogramPlugin',
    'SpectrumAnalyzerPlugin',
    'StereoMeterPlugin',
    'TuningMeterPlugin'
]);
const AUDIO_PROCESSING_OVERLOAD_HEARTBEAT_SECONDS = 1;
// Render headroom, in milliseconds, that the output buffer absorbs before a
// late quantum turns into an audible dropout. The deadline credit tracks that
// headroom, so a single quantum is never judged on its own: the wall clock here
// is coarse -- AudioWorkletGlobalScope does not expose performance, so
// audioProcessingClockNow() falls back to Date.now() with 1 ms granularity,
// the same order as one quantum budget (0.67 ms at 192 kHz, 1.33 ms at 96 kHz)
// -- and only accumulating the surplus/deficit averages that rounding out.
// The main thread reports the real figure from AudioContext.baseLatency; this
// is the fallback for when it is unavailable.
const AUDIO_PROCESSING_OVERLOAD_DEFAULT_HEADROOM_MS = 10;
// Below ~8 ms the 1 ms clock granularity starts to dominate the credit, and
// above ~20 ms the warning would trail the dropout it is meant to announce.
const AUDIO_PROCESSING_OVERLOAD_MIN_HEADROOM_MS = 8;
const AUDIO_PROCESSING_OVERLOAD_MAX_HEADROOM_MS = 20;
// WebAssembly has no FTZ/DAZ control register. This inaudible Nyquist component keeps floating
// point DSP state far above the subnormal range without biasing DC or the power-policy threshold.
const ET_DENORMAL_NOISE_AMPLITUDE = 1e-19;
const ET_DENORMAL_NOISE_POWER = ET_DENORMAL_NOISE_AMPLITUDE * ET_DENORMAL_NOISE_AMPLITUDE;
const ET_DENORMAL_NOISE_OUTPUT_LIMIT = 10 ** (-288 / 20);

class WorkletSampleDelayLine {
    constructor(channelCount, maximumDelaySamples) {
        this.channelCount = channelCount;
        this.length = maximumDelaySamples + 1;
        this.samples = new Float32Array(channelCount * this.length);
        this.writeIndices = new Uint32Array(channelCount);
    }

    reset() {
        this.samples.fill(0);
        this.writeIndices.fill(0);
    }

    processChannel(audio, offset, frameCount, channel, delaySamples) {
        if (delaySamples === 0 || channel >= this.channelCount) return;
        const length = this.length;
        const channelOffset = channel * length;
        let writeIndex = this.writeIndices[channel];
        for (let frame = 0; frame < frameCount; frame++) {
            this.samples[channelOffset + writeIndex] = audio[offset + frame];
            let readIndex = writeIndex - delaySamples;
            if (readIndex < 0) readIndex += length;
            audio[offset + frame] = this.samples[channelOffset + readIndex];
            writeIndex++;
            if (writeIndex === length) writeIndex = 0;
        }
        this.writeIndices[channel] = writeIndex;
    }
}

function encodeWorkletDspChannelSpec(channel, outputChannelCount = 2) {
    if (channel === null || channel === undefined) return outputChannelCount === 1 ? 0 : -1;
    if (channel === 'A') return -2;
    if (channel === 'L') return 0;
    if (channel === 'R') return 1;
    if (channel === '34') return 17;
    if (channel === '56') return 18;
    if (channel === '78') return 19;
    if (channel === '910') return 20;
    if (channel === '1112') return 21;
    if (channel === '1314') return 22;
    if (channel === '1516') return 23;
    if (typeof channel === 'string' && /^([1-9]|1[0-6])$/.test(channel)) return Number(channel) - 1;
    throw new TypeError(`Unsupported DSP pipeline channel: ${String(channel)}`);
}

function encodeWorkletDspPipeline(nodes, outputChannelCount = 2) {
    if (nodes.length > ET_DSP_PIPELINE_MAX_NODES) {
        throw new RangeError(`DSP pipeline exceeds ${ET_DSP_PIPELINE_MAX_NODES} nodes`);
    }
    const bytes = new Uint8Array(
        ET_DSP_PIPELINE_HEADER_BYTES + nodes.length * ET_DSP_PIPELINE_NODE_BYTES
    );
    const view = new DataView(bytes.buffer);
    view.setUint32(0, ET_DSP_PIPELINE_VERSION, true);
    view.setUint32(4, nodes.length, true);
    const seenInstances = new Set();
    for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        if (!Number.isInteger(node.instanceId) || node.instanceId <= 0 || node.instanceId > 0xffffffff ||
            seenInstances.has(node.instanceId)) {
            throw new TypeError(`Invalid DSP pipeline instance at node ${index}`);
        }
        if (!Number.isInteger(node.inputBus) || node.inputBus < 0 || node.inputBus > 4 ||
            !Number.isInteger(node.outputBus) || node.outputBus < 0 || node.outputBus > 4) {
            throw new TypeError(`Invalid DSP pipeline bus at node ${index}`);
        }
        seenInstances.add(node.instanceId);
        const offset = ET_DSP_PIPELINE_HEADER_BYTES + index * ET_DSP_PIPELINE_NODE_BYTES;
        view.setUint32(offset, node.instanceId, true);
        view.setUint8(offset + 4, 1);
        view.setUint8(offset + 5, node.inputBus);
        view.setUint8(offset + 6, node.outputBus);
        view.setInt8(offset + 7, encodeWorkletDspChannelSpec(node.channel, outputChannelCount));
        view.setUint8(offset + 8, 1);
    }
    return bytes;
}

class PluginProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const requestedMaxFrameCount = options?.processorOptions?.maxFrameCount;
        this.maxFrameCount = Number.isInteger(requestedMaxFrameCount) &&
            requestedMaxFrameCount >= ET_DSP_DEFAULT_MAX_FRAMES
            ? requestedMaxFrameCount
            : ET_DSP_DEFAULT_MAX_FRAMES;
        this.plugins = [];
        this.executionPlugins = this.plugins;
        this.iosAudioUnits = new Map();
        this.iosAudioUnitGeneration = 0;
        this.iosAudioUnitLatencyRequests = new Set();
        this.iosAudioUnitBatchCount = options?.processorOptions?.offlineAudioUnits ? 1 : 3;
        this.networkSkippedIds = new Set();
        this.networkReceiveSession = { active: false, generation: 0 };
        this.networkRouteRevision = 0;
        this.networkTapRevision = 0;
        this.networkLocalDelayRevision = 0;
        this.networkSendId = null;
        this.networkReceiveId = null;
        this.networkTap = [new Float32Array(this.maxFrameCount || ET_DSP_DEFAULT_MAX_FRAMES), new Float32Array(this.maxFrameCount || ET_DSP_DEFAULT_MAX_FRAMES)];
        this.networkTapCaptured = false;
        this.frequencyPreview = { frequency: 0, sound: 'sine', gain: 0, targetGain: 0, phase: 0, buffers: [],
            noise: { frequency: 0, active: 0, fade: 1, filters: Array.from({ length: 2 }, () =>
                ({ a1: 0, a2: 0, a3: 0, scale: 0, ic1eq: 0, ic2eq: 0 })) } };
        this.FADE_DURATION = 0.010; // 10ms output gate ramp around discontinuous pipeline changes
        this.currentFrame = 0;
        this.telemetryContextFrameOffset = globalThis.currentFrame;
        this.midiScheduler = new MidiFrameScheduler(globalThis.sampleRate);
        this.sfzNoEvents = [];
        // Earliest frame at which any sample stream may need a poll.
        this.sfzNextPollFrame = 0;
        this.sfzClockScratch = {};
        this.dspRuntimeEventScratch = {};
        this.sfzResumeMarker = [{ offsetFrames: 0, status: 0, data1: 0, data2: 0, flags: 32, noteId: 0, renderFrame: 0 }];
        // Output gate. A new worklet starts settling at gain 0 so the first
        // block ramps in only after the compensation lines are primed.
        // assetHolds: inserted instances whose pending asset keeps settling.
        this.transition = {
            phase: 'settling', gain: 0, commitFrame: 0, queue: [], assetHolds: [], assetHoldStart: 0
        };
        // awaitOutputReady request IDs answered once the gate is fully open.
        this.outputReadyRequests = [];
        this.lastBlockPowerSkipped = false;
        this.pluginProcessors = new Map();
        // Source string of each compiled processor, used to skip identical re-registrations.
        this.pluginProcessorSources = new Map();
        this.pluginContexts = new Map();
        this.processorRegistrationErrors = new Set();
        this.reportedMissingProcessors = new Set();
        this.reportedInvalidChannels = new Set();
        this.masterBypass = false;
        this.processingOverloadMonitoringEnabled = false;
        this.processingOverloadMonitoringStartFrame = Number.POSITIVE_INFINITY;
        this.processingOverloadHeadroomMs = AUDIO_PROCESSING_OVERLOAD_DEFAULT_HEADROOM_MS;
        this.processingOverloadCreditMs = AUDIO_PROCESSING_OVERLOAD_DEFAULT_HEADROOM_MS;
        this.processingOverloadActive = false;
        this.processingOverloadLastReportFrame = Number.NEGATIVE_INFINITY;
        this.pipelineCpuFrames = 0;
        this.pipelineCpuElapsedMs = 0;

        // WebAssembly DSP state. The legacy processor registry remains authoritative
        // until a parity-gated type has a live instance with current packed params.
        this.dspBinding = null;
        this.dspLive = false;
        this.dspSimd = false;
        this.dspEnabledTypes = new Set();
        this.wasmKernels = new Map();
        this.wasmInstances = new Map();
        this.visualizerInstances = new Map();
        this.soundFontMidiMeteringEntries = new Set();
        this.visualizerSources = [];
        this.streamBoundaries = [];
        this.midiHarmonySeekFrame = null;
        this.visualizerTapNeedsPump = false;
        this.visualizerForceDryOutput = false;
        this.dspInstanceEpoch = 0;
        this.dspAssetCache = new Map();
        this.dspAssetStates = new Map();
        this.dspAssetStateRevisions = new Map();
        this.dspAssetStateReplayEpochs = new Map();
        this.dspDeferredAssetStages = new Map();
        this.dspRuntimeFailures = new Map();
        this.dspFailedTypes = new Set();
        this.dspReportedFailures = new Set();
        this.dspPacketPool = [];
        this.dspBoundaryPacket = new Uint8Array(ET_DSP_TELEMETRY_BYTES);
        this.hqPacketPool = null;
        this.dspTelemetryRateHz = null;
        this.dspSampleRate = globalThis.sampleRate;
        this.dspPendingInstanceDestroy = [];
        this.dspEngineNeedsCleanup = false;
        this.dspHybridInputBackup = new Float32Array(ET_DSP_MAX_CHANNELS * this.maxFrameCount);
        this.dspInitGeneration = 0;
        this.dspPipelineReady = false;
        this.dspPipelinePluginCount = 0;
        this.dspPipelineLatencySamples = 0;
        this.dspPipelineLatencyCompensated = false;
        this.dspLatencyPlan = null;
        this.executionLatencySnapshot = new Map();
        this.jsFallbackAdmissions = new Map();
        this.jsFallbackSampleChannelCosts = new Map();
        this.jsFallbackBudgetScratch = { admissions: new Map(), costs: new Map() };
        this.jsFallbackSampleChannelBudget = JS_FALLBACK_SAMPLE_CHANNEL_BUDGET;
        this.jsFallbackRequiredSampleChannels = 0;
        this.jsFallbackAdmittedSampleChannels = 0;
        this.jsFallbackCapacityExceeded = false;
        this.jsFallbackIntrinsicCapacityExceeded = false;
        this.outputDelaySamples = 0;
        this.outputDelayLine = null;
        // Network Output final stage: the send feed and the local L0 delay stage.
        // delayBuffer is allocated only while the L0 stage is active.
        this.networkOutput = {
            port: null,
            localEnabled: true,
            localGain: 1,
            pendingGainRequest: 0,
            sendPaused: false,
            resampler: null,
            packet: null,
            packetFill: 0,
            sourceEpoch: 0,
            sourceFrame: 0,
            sourceActive: false,
            outstandingPackets: new Set(),
            delayBuffer: null,
            delayChannelCount: 0,
            delayCapacity: 0,
            delaySamples: 0,
            delayTransition: null,
            delayPending: null,
            delayWritten: 0,
            delayWriteIndex: 0
        };
        this.lastBlockZeroOutput = false;
        this.dspExecutionGeneration = 0;
        this.dspExecutionStates = new Map();
        this.dspExecutionRuntimeFallbacks = new Set();
        this.dspEnableTypesReceived = false;
        this.dspExecutionInitializing = false;

        // Audio configuration
        this.outputChannelCount = options?.processorOptions?.initialOutputChannelCount ?? 2;
        this.lowLatencyMode = options?.processorOptions?.lowLatencyMode ?? false;

        // Message control
        this.lastMessageTime = 0;
        this.messageQueue = new Map();
        this.spectrumTapRoute = new Set();
        this.spectrumTaps = new Set();
        this.spectrumTapState = new Map();
        this.spectrumTapQuantum = 0;
        this.MESSAGE_INTERVAL = this.lowLatencyMode ? 8 : 16; // ms

        // Buffer management - blockSize will be updated in process
        this.blockSize = this.maxFrameCount; // Default/initial block size
        this.combinedBuffer = null;
        // this.lastChannelCount = 0; // Not used in the provided process function

        // Bus management
        this.busBuffers = new Map(); // Map to store buffers for each bus
        this.usedBuses = new Set();
        this.MAX_BUSES = 4; // Maximum number of buses (Informational, not directly used in process optimization)

        // Buffer Pool for performance optimization
        this.installBufferPool(this.createLegacyBufferPool());

        // Offline processing flag (Not used in process, but kept for context)
        // this.isOfflineProcessing = false;

        // Audio level monitoring for sleep mode
        this.audioLevelMonitoring = {
            lastInputActiveTime: 0,     // Last time input signal was detected
            lastOutputActiveTime: 0,    // Last time output signal was detected
            lastUserActivityTime: 0,    // Will be updated from main thread
            isSleepMode: false,
            SILENCE_THRESHOLD: -84,     // -84dB threshold for silence
            SILENCE_DURATION: 60,       // 60 seconds of silence before sleep
            // Cache the threshold in amplitude form
            _silenceThresholdAmplitude: Math.pow(10, -84 / 20)
        };

        // Explicit Web/PWA power protocol. It is disabled by default so the
        // Electron and rollout-off paths retain the legacy Sleep Mode above.
        // Detector arrays are allocated once; process() never grows them.
        const detectorChannelCapacity = ET_DSP_MAX_CHANNELS;
        this.powerPolicy = {
            enabled: false,
            state: 'active',
            processingDirective: 'full-process',
            workletGraphGeneration: 0,
            topologyRevision: 0,
            commandId: null,
            skipEpoch: null,
            hostResumeTerminal: null,
            arm: {
                state: 'disarmed',
                commandId: null,
                skipEpoch: null,
                armAfterRenderSequence: null
            },
            armStartFrame: null,
            lastPowerCommandId: -1,
            lastAcceptedSkipEpoch: -1,
            lastConsumedSkipEpoch: -1,
            inputSilentFrames: 0,
            outputSilentFrames: 0,
            silentSinceFrame: null,
            silenceFramesRequired: Math.round(globalThis.sampleRate * 60),
            silenceThresholdPower: Math.pow(10, -80 / 10),
            wakeFloorPower: Math.pow(10, -80 / 10),
            wakeOnAnyInput: false,
            exitThresholdPower: Math.pow(10, -74 / 10),
            inputPowerEwma: 0,
            outputPowerEwma: 0,
            inputDcX: new Float64Array(detectorChannelCapacity),
            inputDcY: new Float64Array(detectorChannelCapacity),
            outputDcX: new Float64Array(detectorChannelCapacity),
            outputDcY: new Float64Array(detectorChannelCapacity),
            inputDetectorResult: new Float64Array(3),
            outputDetectorResult: new Float64Array(3),
            dcBlockerR: Math.exp(-2 * Math.PI * 5 / globalThis.sampleRate),
            monitoringFastWakeEligible: false,
            monitoringStaticCoverageValid: false,
            monitoringFastWakeBlockerReason: 'temporal-preparation-not-worklet-local',
            monitoringPreparationRequired: false,
            monitoringPreparationPending: false,
            temporalSkipEligible: false,
            temporalCapabilities: [],
            enabledPluginCount: 0,
            uiTelemetryEnabled: true,
            displayDspBypassed: false,
            pendingObservationRequestId: null,
            pendingFirstRenderCommandId: null,
            renderSequence: 0,
            lastReportedInputActive: null,
            lastReportedOutputActive: null,
            lastHeartbeatFrame: 0,
            skippedFrameCount: 0,
            skippedFrameRemainder: 0,
            skipSampleRate: globalThis.sampleRate,
            pendingConfigWake: false,
            pendingPowerEventReason: null,
            emptyInputActive: false,
            activeFullProcessSettled: false,
            counters: {
                renderQuanta: 0,
                detectorQuanta: 0,
                fullProcessQuanta: 0,
                fullJsProcessQuanta: 0,
                fullWasmProcessQuanta: 0,
                monitoringQuanta: 0,
                bypassQuanta: 0,
                zeroOutputQuanta: 0,
                telemetryReads: 0,
                telemetryPosts: 0,
                monitoringRuntimeFailures: 0
            }
        };

        // Message handler. While the gate is closing every message waits in
        // order so mutations land only once the output has reached gain 0.
        // A processing-state reset clears the output itself, so it commits
        // the queue at once instead of waiting for the ramp.
        this.port.onmessage = (event) => {
            if (this.transition.phase === 'closing' && event.data.type !== 'resetProcessingState') {
                this.transition.queue.push(event.data);
                return;
            }
            this.handlePortMessage(event.data);
        };
        // Chromium cannot deserialize a compiled WebAssembly.Module in the
        // audio worklet scope. A compiled module is the only payload that can
        // fail here, so ask the main thread to resend it as bytes at once.
        this.port.onmessageerror = () => {
            this.port.postMessage({ type: 'dspModuleRejected' });
        };
    }

    handlePortMessage(data) {
        if (data.type === 'soundFontMidiMetering') { this.setSoundFontMidiMetering(data); return; }
        if (data.type === 'soundFontMixerAction') { this.applySoundFontMixerAction(data); return; }
        if (data.type === 'sfzGetPreparationContext') {
            const plugin = this.plugins.find(item => item.id === data.pluginId);
            const selection = plugin && workletRoutingSelection(plugin.channel, this.outputChannelCount);
            const rate = this.dspSampleRate || globalThis.sampleRate;
            this.port.postMessage({ type: 'sfzPreparationContext', requestId: data.requestId,
                ok: !!selection && rate > 0, ...(selection && { context: { sampleRate: rate,
                    processingChannels: selection.requiredChannels, maxFrames: this.maxFrameCount,
                    minimumPhysicalBpm: midiMinimumPhysicalBpm(this.midiScheduler?.timeline) } }) });
            return;
        }
        if (data.type === 'sfzAttachSupplyPort') {
            const stream = this.wasmInstances.get(data.pluginId)?.sfzSampleStream, port = data.port;
            if (!port) return;
            if (!stream || stream.generation !== data.generation || stream.operationRevision !== data.operationRevision ||
                stream.replayEpoch !== data.replayEpoch || stream.supplyPort) {
                port.postMessage({ type: 'sfzStreamStop' }); port.close(); return;
            }
            stream.supplyPort = port;
            port.onmessage = ({ data: message }) => {
                if (message?.pluginId !== data.pluginId || message.generation !== stream.generation ||
                    message.operationRevision !== stream.operationRevision || message.replayEpoch !== stream.replayEpoch ||
                    message.type !== 'sfzPublishPage' && message.type !== 'sfzPollPages' &&
                    message.type !== 'sfzStreamFailed') return;
                this.handleSfzSampleStreamControl(message, port);
            };
            port.start?.();
            return;
        }
        if (data.type === 'sfzPublishPage' || data.type === 'sfzPollPages' || data.type === 'sfzStreamFailed') {
            this.handleSfzSampleStreamControl(data); return;
        }
        if (data.type === 'sfzCaptureCheckpoints') { this.captureSfzRuntimeCheckpoints(data); return; }
        if (data.type === 'sfzStartRuntime') { this.startSfzRuntime(data); return; }
        if (data.type === 'sfzResumeRuntime') { this.requestSfzRuntimeResume(true); return; }
        if (data.type === 'midiPause') {
            const frame = this.currentFrame;
            const anchor = Number.isSafeInteger(data.delayFrames) ? frame + data.delayFrames : data.anchorFrame;
            if (!this.midiScheduler || anchor < frame ||
                !this.midiScheduler.requestPause(data.generation, anchor)) {
                this.port.postMessage({ type: 'midiCheckpointError', generation: data.generation });
            } else {
                if (this.midiHarmonySeekFrame !== null && anchor <= this.midiHarmonySeekFrame)
                    this.midiHarmonySeekFrame = null;
                this.midiCapturePending = true;
                this._invalidatePowerSkipForMutation();
            }
            return;
        }
        if (data.type === 'midiCaptureCheckpoint') {
            if (data.generation !== this.midiScheduler?.generation || this.midiScheduler.playing ||
                this.midiScheduler.mode !== 'pause') return;
            try {
                const checkpoints = [];
                for (const [pluginId, state] of this.midiScheduler.instances) {
                    if (!state.enabled || !state.paused) continue;
                    // AU instruments retain MIDI state in their renderer. A rebuilt
                    // renderer reconstructs it from the score at the paused cursor.
                    if (state.instanceId < 0) continue;
                    const plugin = this.plugins.find(item => item.id === pluginId);
                    if (!plugin) throw new Error('MIDI instrument was removed');
                    const record = this.captureSfzRuntimeCheckpoint(plugin, this.wasmInstances.get(pluginId));
                    if (record.generation !== this.midiScheduler.generation || record.token !== state.token ||
                        record.instanceId !== state.instanceId || record.clockFrame !== state.clockFrame) {
                        throw new Error('MIDI checkpoint cursor and instrument clock changed');
                    }
                    checkpoints.push({ ...record, cursor: state.cursor });
                }
                this.port.postMessage({ type: 'midiCheckpoints', generation: data.generation,
                    position: this.midiScheduler.position, checkpoints }, checkpoints.map(item => item.bytes.buffer));
            } catch (error) {
                console.error('MIDI checkpoint capture failed:', error);
                this.port.postMessage({ type: 'midiCheckpointError', generation: data.generation });
            }
            this.midiCapturePending = false;
            return;
        }
        if (data.type === 'midiInputConfigure') {
            if (!data.enabled && !this.midiScheduler.input) return;
            if (this.midiScheduler.configureInput(data)) {
                this.midiHarmonySeekFrame = null;
                this.dspBinding?.prepareMidiTransport?.([]);
                this._invalidatePowerSkipForMutation();
            }
            return;
        }
        if (data.type === 'midiInputState') {
            if (data.generation === this.midiScheduler.generation)
                this.midiScheduler.hydrateInput(data.pluginId, data.token, data.events, data.activation);
            return;
        }
        if (data.type === 'midiInputEvents') {
            const accepted = data.generation === this.midiScheduler.generation &&
                Array.isArray(data.events) &&
                this.midiScheduler.enqueueInput(data.events.map(event => ({ ...event,
                    frame: this.currentFrame + Math.max(0, event.frame - (globalThis.currentFrame ?? this.currentFrame)) })));
            if (accepted) this._invalidatePowerSkipForMutation();
            if (accepted) {
                this.midiInputAcks ??= [];
                this.midiInputAcks.push({ generation: data.generation, requestId: data.requestId,
                    serial: this.midiScheduler.input.serial });
            } else this.port.postMessage({ type: 'midiInputAccepted', generation: data.generation,
                requestId: data.requestId, accepted: false });
            return;
        }
        if (data.type === 'midiTransport') {
            if (!this.midiScheduler) this.midiScheduler = new MidiFrameScheduler(globalThis.sampleRate);
            if (this.midiScheduler.configure({ ...data, anchorFrame: Number.isSafeInteger(data.delayFrames)
                ? this.currentFrame + data.delayFrames : data.anchorFrame })) {
                this.midiHarmonySeekFrame = null;
                if (data.mode !== 'pause') this.midiCapturePending = false;
                try {
                    const previousMemory = this.dspBinding?.memory?.buffer;
                    this.dspBinding?.prepareMidiTransport?.(this.midiScheduler.transportPoints);
                    if (this.dspBinding?.memory?.buffer !== previousMemory) this.adoptDspArena();
                    if (data.mode === 'resume' && data.checkpoints) this.restoreMidiCheckpoints(data.checkpoints);
                } catch (error) {
                    console.error('MIDI transport preparation failed:', error);
                    this.midiScheduler.playing = false;
                    this.midiScheduler.preparing = false;
                    this.port.postMessage({ type: 'midiTransportError', generation: data.generation,
                        detail: 'Instrument transport could not be prepared' });
                    return;
                }
                if (data.harmonySeek === true) this.reserveStreamBoundary('harmony',
                    this.currentFrame + this.telemetryContextFrameOffset);
                this._invalidatePowerSkipForMutation();
            }
            return;
        }
        if (data.type === 'midiStart') {
            const anchor = Number.isSafeInteger(data.delayFrames) ? this.currentFrame + data.delayFrames : data.anchorFrame;
            if (this.midiScheduler?.start(data.generation, anchor)) {
                this.midiHarmonySeekFrame = data.harmonySeek === true ? anchor : null;
                this._invalidatePowerSkipForMutation();
            }
            return;
        }
        if (data.type === 'midiSpeed') {
            if (this.midiScheduler?.setSpeed(data.speed,
                this.midiScheduler.currentPosition(this.currentFrame), this.currentFrame) &&
                this.midiHarmonySeekFrame !== null) this.midiHarmonySeekFrame = this.currentFrame;
            return;
        }
        if (data.type === 'midiGain') {
            if (this.midiScheduler && Number.isFinite(data.gain)) this.midiScheduler.gain = data.gain;
            return;
        }
        if (MUTATION_MESSAGE_TYPES.has(data.type)) this.handleMutation(data);
        else this.applyPortMessage(data);
    }

    // M: a mutation that would be audible as a discontinuity closes the gate
    // first and is applied from the queue at gain 0. Nothing is gated while
    // the previous block did not execute the pipeline.
    handleMutation(data) {
        const transition = this.transition;
        const discontinuous = !(transition.phase === 'open' && this.lastBlockPowerSkipped) &&
            this.mutationDiscontinuity(data);
        if (discontinuous && (transition.phase === 'open' || transition.phase === 'opening')) {
            transition.phase = 'closing';
            transition.queue.push(data);
            return;
        }
        const previousPlugins = this.plugins;
        const previousReady = discontinuous ? this.readyWasmInstanceIds() : null;
        this.applyPortMessage(data);
        if (discontinuous && transition.phase === 'settling') {
            transition.commitFrame = this.currentFrame;
            this.holdAssetInserts(previousPlugins, previousReady);
        }
    }

    applyPortMessage(data) {
            switch(data.type) {
                case 'setSpectrumTapRoute': {
                    const wasActive = this.isSpectrumTapRoutingActive();
                    if (data.enabled) this.spectrumTapRoute.add(data.pluginId);
                    else this.spectrumTapRoute.delete(data.pluginId);
                    // Visibility changes must never rebuild latency compensation.
                    if (this.isSpectrumTapRoutingActive() !== wasActive) this.refreshDspPipeline();
                    break;
                }
                case 'setSpectrumTap':
                    if (data.enabled) {
                        this.spectrumTaps.add(data.pluginId);
                        const mode = data.mode === 'compare' ? 'compare' : 'after';
                        const quality = data.quality === 'hq' ? 'hq' : 'normal';
                        const state = this.spectrumTapState.get(data.pluginId);
                        if (!state || state.mode !== mode || state.quality !== quality) {
                            const rate = this.dspSampleRate || globalThis.sampleRate;
                            this.spectrumTapState.set(data.pluginId, {
                                generation: this.nextSpectrumTapGeneration(),
                                frameIndex: 0,
                                originFrame: globalThis.currentFrame,
                                nextQuantum: this.spectrumTapQuantum,
                                mode,
                                quality,
                                inputBuffer: mode === 'compare' ? new Float32Array(4096) : null,
                                outputBuffer: new Float32Array(4096),
                                inputDelaySamples: 0,
                                inputDelayLine: null,
                                inputBlock: null,
                                outputBlock: null,
                                inputAnalyzer: quality === 'hq' && mode === 'compare'
                                    ? new globalThis.MultiresSpectrum(rate, 4) : null,
                                outputAnalyzer: quality === 'hq'
                                    ? new globalThis.MultiresSpectrum(rate, 4) : null,
                                analysisParameters: { pt: 12, hq: true, dr: -96, channelCount: 1, blockSize: 0 },
                                position: 0,
                                primed: false
                            });
                        }
                    } else {
                        this.spectrumTaps.delete(data.pluginId);
                        this.spectrumTapState.delete(data.pluginId);
                    }
                    break;
                case 'updatePlugin':
                case 'updatePlugins':
                case 'batchUpdatePlugins':
                case 'addPlugin':
                case 'removePlugin':
                case 'reorderPlugin':
                    this._invalidatePowerSkipForMutation();
                    this.adoptPluginState(this.nextPluginState(data));
                    if (this.masterBypass) this.clearAudioProcessingOverload();
                    break;
                case 'setAudioProcessingOverloadMonitoring':
                    this.setAudioProcessingOverloadMonitoring(
                        data.enabled === true,
                        data.delaySeconds,
                        data.headroomMs
                    );
                    break;
                case 'updateAudioConfig':
                    this._invalidatePowerSkipForMutation();
                    const previousOutputChannelCount = this.outputChannelCount;
                    const previousDspSampleRate = this.dspSampleRate;
                    let dspConfigurationChanged = false;
                    if (data.outputChannels !== undefined) {
                        if (data.outputChannels !== this.outputChannelCount) {
                            this.outputChannelCount = data.outputChannels;
                            // Invalidate combined buffer if channel count changes drastically
                            this.combinedBuffer = null;
                            this.prewarmBufferPoolViews();
                            // The output delay line is sized per channel.
                            this.setOutputDelay(this.outputDelaySamples);
                            if (this.networkOutput.delayBuffer) this.allocateNetworkOutputDelay();
                            dspConfigurationChanged = true;
                            console.log(`Audio config updated: output channels = ${this.outputChannelCount}`);
                        }
                    }
                    if (data.lowLatencyMode !== undefined) {
                        this.lowLatencyMode = data.lowLatencyMode;
                        this.MESSAGE_INTERVAL = this.lowLatencyMode ? 8 : 16;
                    }
                    if (typeof data.sampleRate === 'number' && data.sampleRate > 0) {
                        if (data.sampleRate !== this.dspSampleRate) {
                            this.dspSampleRate = data.sampleRate;
                            dspConfigurationChanged = true;
                        }
                    }
                    if (dspConfigurationChanged) {
                        ++this.dspExecutionGeneration;
                        if (this.dspLive) {
                            for (const plugin of this.plugins) {
                                const wasUnsupported = pluginExecutionUnsupportedReason(
                                    plugin, previousDspSampleRate, previousOutputChannelCount) !== null;
                                const isUnsupported = pluginExecutionUnsupportedReason(
                                    plugin, this.dspSampleRate, this.outputChannelCount) !== null;
                                if (wasUnsupported !== isUnsupported) this.reconcileDspPluginSafely(plugin);
                            }
                        }
                        this.refreshDspPipeline();
                        this.publishWasmOnlyExecutionStates(true);
                    }
                    break;
                case 'iosAudioUnitPrepared': {
                    const unit = this.iosAudioUnits.get(data.id);
                    if (!unit || unit.generation !== data.generation || !globalThis.IOSAudioUnitRenderer) break;
                    if (Number.isInteger(data.nativeLatency) && data.nativeLatency >= 0 &&
                            data.nativeLatency <= (this.dspSampleRate || globalThis.sampleRate) * 5) {
                        unit.renderer = new globalThis.IOSAudioUnitRenderer({ port: this.port, id: data.id,
                            generation: unit.generation, channels: unit.channels, nativeLatency: data.nativeLatency,
                            bufferedBatches: this.iosAudioUnitBatchCount, instrument: unit.instrument });
                    } else {
                        unit.renderer = null;
                        if (unit.instrument) {
                            this.midiScheduler?.instances.delete(data.id);
                            this.midiScheduler?.stagedInstances.delete(data.id);
                        }
                    }
                    unit.settled = true;
                    this._invalidatePowerSkipForMutation();
                    this.refreshDspPipelineForLatencyChange();
                    this.flushIOSAudioUnitLatencyRequests();
                    break;
                }
                case 'iosAudioUnitRendered': {
                    const unit = this.iosAudioUnits.get(data.id);
                    if (unit?.generation === data.generation) unit.renderer?.receive(data.sequence, data.buffer);
                    break;
                }
                case 'iosAudioUnitRetry': {
                    const unit = this.iosAudioUnits.get(data.id);
                    if (unit) this.retireIOSAudioUnit(data.id, unit);
                    this.refreshDspPipeline();
                    break;
                }
                case 'dspModule':
                    this._invalidatePowerSkipForMutation();
                    this.initializeDsp(data);
                    break;
                case 'dspEnableTypes':
                    this._invalidatePowerSkipForMutation();
                    this.dspEnableTypesReceived = true;
                    this.dspEnabledTypes = new Set(
                        (Array.isArray(data.types) ? data.types : [])
                            .filter(type => !this.dspFailedTypes.has(type))
                    );
                    this.reconcileDspInstances();
                    this.reconcileVisualizerInstances();
                    this.refreshDspPipeline();
                    this.publishWasmOnlyExecutionStates();
                    break;
                case 'setVisualizerSources':
                    this.visualizerSources = Array.isArray(data.sources) ? data.sources : [];
                    this.reconcileVisualizerInstances();
                    break;
                case 'dspSetTelemetryRate':
                    if (typeof data.hz === 'number') {
                        this.dspTelemetryRateHz = data.hz;
                    }
                    if (this.dspLive && this.dspTelemetryRateHz !== null) {
                        const status = this.dspBinding.setTelemetryRate(this.dspTelemetryRateHz);
                        if (status !== 0) this.reportDspFailure('telemetry-rate', `status ${status}`);
                    }
                    break;
                case 'setPluginAsset':
                    this._invalidatePowerSkipForMutation();
                    this.setPluginAsset(data);
                    break;
                case 'clearPluginAsset':
                    this._invalidatePowerSkipForMutation();
                    this.clearPluginAsset(data);
                    break;
                case 'dspTelemetryReturn':
                    if (data.packet instanceof ArrayBuffer && data.packet.byteLength === ET_HQ_TELEMETRY_BYTES && this.hqPacketPool) {
                        if (this.hqPacketPool.length < ET_DSP_PACKET_POOL_SIZE) {
                            this.hqPacketPool.push({ bytes: new Uint8Array(data.packet), header: new DataView(data.packet) });
                        }
                    } else if (data.packet instanceof ArrayBuffer && this.dspPacketPool.length < ET_DSP_PACKET_POOL_SIZE) {
                        this.dspPacketPool.push(new Uint8Array(data.packet));
                    }
                    break;
                case 'dspCleanupFailed':
                    this.cleanupDspFailures();
                    break;
                case 'requestDspLatency':
                    if (!this.iosAudioUnitLatencyPending()) this.replyDspLatency(data.requestId);
                    else {
                        const requests = this.iosAudioUnitLatencyRequests;
                        if (requests.size >= 16) requests.delete(requests.values().next().value);
                        requests.add(data.requestId);
                    }
                    break;
                case 'setVisualSync':
                    if (this.visualSyncEnabled !== (data.enabled === true)) {
                        this.visualSyncEnabled = data.enabled === true;
                        this.updateNetworkRoute();
                        this.publishNetworkPaths();
                    }
                    break;
                case 'setOutputDelay':
                    this.setOutputDelay(data.samples);
                    this.updateNetworkRoute();
                    this.publishNetworkPaths();
                    this.port.postMessage({
                        type: 'outputDelaySet',
                        requestId: data.requestId,
                        samples: this.outputDelaySamples
                    });
                    break;
                case 'awaitOutputReady':
                    this.outputReadyRequests.push(data.requestId);
                    break;
                case 'requestJsFallbackBudgetState':
                    this.publishJsFallbackBudgetState(data.requestId);
                    break;
                case 'configureJsFallbackBudget':
                    this.configureJsFallbackBudget(data);
                    break;
                case 'registerProcessor':
                    this._invalidatePowerSkipForMutation();
                    this.registerPluginProcessor(data.pluginType, data.processor);
                    break;
                case 'resetProcessingState':
                    this.resetConfiguredProcessingState(data.requestId);
                    break;
                case 'resetPluginState':
                    this._resetTemporalPlugin(data.pluginId);
                    break;
                case 'streamBoundary':
                    if (Object.hasOwn(data, 'frame')) this.reserveStreamBoundary('start', data.frame);
                    if (Object.hasOwn(data, 'endFrame')) this.reserveStreamBoundary('end', data.endFrame);
                    if (Object.hasOwn(data, 'harmonyFrame')) this.reserveStreamBoundary('harmony', data.harmonyFrame);
                    break;
                case 'reset':
                    this.frequencyPreview.targetGain = 0;
                    this._invalidatePowerSkipForMutation();
                    this.clearAudioProcessingOverload();
                    ++this.dspExecutionGeneration;
                    this.publishWasmOnlyExecutionStates(true, true);
                    this.destroyAllDspInstances();
                    if (this.dspLive) this.dspBinding.reset();
                    this.reconcileVisualizerInstances();
                    this.plugins = [];
                    this.pluginContexts.clear();
                    this.dspAssetCache.clear();
                    this.dspAssetStates.clear();
                    this.dspAssetStateRevisions.clear();
                    this.dspAssetStateReplayEpochs.clear();
                    this.dspDeferredAssetStages.clear();
                    this.masterBypass = false;
                    this.resetDspLatencyPlan();
                    this.setOutputDelay(0);
                    this.updateNetworkRoute();
                    this.publishDspPipelineLatency(0, false);
                    break;
                case 'frequencyPreview': {
                    const preview = this.frequencyPreview;
                    const valid = Number.isFinite(data.frequency) && data.frequency > 0 &&
                        data.frequency < globalThis.sampleRate * 0.5;
                    if (valid) {
                        const sound = data.sound === 'bandpassNoise' ? 'bandpassNoise' : 'sine';
                        if (preview.sound !== sound || (!preview.targetGain && !preview.gain)) {
                            preview.noise.frequency = 0;
                            preview.noise.fade = 1;
                        }
                        preview.frequency = data.frequency;
                        preview.sound = sound;
                    }
                    const wasActive = preview.targetGain > 0;
                    preview.targetGain = valid ? 1 : 0;
                    if (wasActive !== valid) {
                        for (const plugin of this.plugins) {
                            if (plugin.type === 'TonalBalanceEQPlugin') this.reconcileDspPluginSafely(plugin);
                        }
                    }
                    break;
                }
                case 'userActivity':
                    { // Block scope for const time
                        // Use performance.now() or a similar high-resolution timer if available and appropriate
                        // For AudioWorklet, using currentFrame / sampleRate is standard practice.
                        const time = this.currentFrame / globalThis.sampleRate;
                        const monitoring = this.audioLevelMonitoring;
                        monitoring.lastUserActivityTime = time;

                        if (monitoring.isSleepMode) {
                            console.log("User activity detected, exiting sleep mode.");
                            monitoring.isSleepMode = false;
                            this.port.postMessage({
                                type: 'sleepModeChanged',
                                isSleepMode: false
                            });
                        }
                    }
                    break;
                // Add a case to update SILENCE_THRESHOLD dynamically if needed
                case 'updateSilenceThreshold':
                    if (typeof data.threshold === 'number') {
                         this.audioLevelMonitoring.SILENCE_THRESHOLD = data.threshold;
                         this.audioLevelMonitoring._silenceThresholdAmplitude = Math.pow(10, data.threshold / 20);
                    }
                     break;
                case 'setLowLatencyMode':
                    this.lowLatencyMode = !!data.enabled;
                    this.MESSAGE_INTERVAL = this.lowLatencyMode ? 8 : 16;
                    break;
                case 'configurePowerPolicy': {
                    const wasDisplayDspBypassed = this.powerPolicy.displayDspBypassed;
                    this.configurePowerPolicy(data);
                    if (this.powerPolicy.displayDspBypassed !== wasDisplayDspBypassed) {
                        this.refreshDisplayDspRouting();
                    }
                    break;
                }
                case 'setPowerProcessingState':
                    this.setPowerProcessingState(data);
                    break;
                case 'setUiTelemetryEnabled':
                    if (this._matchesPowerIdentity(data)) {
                        this.powerPolicy.uiTelemetryEnabled = data.enabled === true;
                        this.port.postMessage({
                            type: 'powerStateAck',
                            commandId: data.commandId ?? null,
                            workletGraphGeneration: this.powerPolicy.workletGraphGeneration,
                            topologyRevision: this.powerPolicy.topologyRevision,
                            renderSequence: this.powerPolicy.renderSequence,
                            uiTelemetryEnabled: this.powerPolicy.uiTelemetryEnabled
                        });
                    }
                    break;
                case 'setDisplayDspBypassed':
                    if (this._matchesPowerIdentity(data)) {
                        const bypassed = data.bypassed === true;
                        if (this.powerPolicy.displayDspBypassed !== bypassed) {
                            this.powerPolicy.displayDspBypassed = bypassed;
                            this.refreshDisplayDspRouting();
                        }
                    }
                    break;
                case 'requestPowerObservation':
                    if (this._matchesPowerIdentity(data)) {
                        this.powerPolicy.pendingObservationRequestId = data.observationRequestId ?? null;
                    }
                    break;
                case 'prepareTemporalStateAndResume':
                    this.prepareTemporalStateAndResume(data);
                    break;
                case 'setNetworkReceiveSession':
                    if (Number.isSafeInteger(data.generation) && data.generation >= this.networkReceiveSession.generation) {
                        this.networkReceiveSession = { active: data.active === true, generation: data.generation };
                        this._invalidatePowerSkipForMutation();
                        this.refreshDspPipeline();
                    }
                    break;
                case 'setNetworkOutputPort':
                    this.setNetworkOutputPort(data.port ?? null);
                    break;
                case 'setNetworkOutputLocalDelay':
                    this.setNetworkOutputLocalDelay(data.active === true, data.delayMs, data.localEnabled !== false, data.requestId);
                    this.updateNetworkRoute();
                    this.publishNetworkPaths();
                    break;
                case 'setNetworkOutputSendPaused': {
                    const paused = data.paused === true;
                    if (paused !== this.networkOutput.sendPaused) {
                        if (paused && this.networkOutput.sourceActive) this.networkOutput.sourceEpoch++;
                        this.networkOutput.sourceActive = false;
                        this.networkOutput.sourceFrame = 0;
                        this.networkOutput.packetFill = 0;
                        this.networkOutput.resamplerOrigin = null;
                        this.networkOutput.resampler?.reset();
                    }
                    this.networkOutput.sendPaused = paused;
                    break;
                }
            }
    }

    updateNetworkRoute() {
        let sectionEnabled = true;
        let sendId = null;
        let receiveIndex = -1;
        for (let index = 0; index < this.plugins.length; index++) {
            const plugin = this.plugins[index];
            if (plugin.type === 'SectionPlugin') { sectionEnabled = Boolean(plugin.enabled); continue; }
            if (!plugin.enabled || !sectionEnabled || this.masterBypass) continue;
            if (sendId === null && plugin.type === 'NetworkSendPlugin') sendId = plugin.id;
            if (receiveIndex < 0 && plugin.type === 'NetworkReceivePlugin') receiveIndex = index;
        }
        const receiveId = this.networkReceiveSession.active && receiveIndex >= 0
            ? this.plugins[receiveIndex].id : null;
        const tapKey = JSON.stringify([sendId, receiveId, this.networkReceiveSession.active,
            this.networkReceiveSession.generation, this.outputDelaySamples, this.networkRouting(this.plugins)]);
        if (tapKey !== this.networkTapKey) { this.networkTapKey = tapKey; this.networkTapRevision++; }
        const markerRoute = sendId !== null || receiveId !== null;
        const key = JSON.stringify([tapKey, markerRoute ? this.networkOutput.delaySamples : null,
            markerRoute ? this.networkOutput.localEnabled : null,
            Boolean(this.networkOutput.delayBuffer), this.visualSyncEnabled]);
        if (key !== this.networkRouteKey) {
            const skippedIds = new Set(receiveId === null ? [] : this.plugins.slice(0, receiveIndex).map(plugin => plugin.id));
            this.networkRouteKey = key;
            this.networkSendId = sendId;
            this.networkReceiveId = receiveId;
            this.executionPlugins = receiveId === null ? this.plugins : this.plugins.slice(receiveIndex);
            this.advanceNetworkRouteRevision();
            // Only plugins entering or leaving the prefix skipped by Receive change state here;
            // ordinary additions and removals keep their own lifecycle.
            for (const plugin of this.plugins) {
                if (skippedIds.has(plugin.id) === this.networkSkippedIds.has(plugin.id)) continue;
                this._resetTemporalPlugin(plugin.id);
                const tap = this.spectrumTapState.get(plugin.id);
                if (tap) this.resetSpectrumTapState(tap);
            }
            this.networkSkippedIds = skippedIds;
            if (this.networkRouteReceiveActive !== this.networkReceiveSession.active) {
                this.networkOutput.packetFill = 0;
                if (this.networkOutput.port && globalThis.sampleRate !== this.networkOutput.rate) {
                    this.networkOutput.resampler = new NetworkOutputResampler(globalThis.sampleRate, this.maxFrameCount, this.networkOutput.rate);
                }
                this.networkOutput.resamplerOrigin = null;
                this.networkRouteReceiveActive = this.networkReceiveSession.active;
            }
            this.postNetworkRoute();
        }
        this.executionPlugins = receiveId === null ? this.plugins : this.plugins.slice(receiveIndex);
    }

    // Order, enable state and buses of every node; parameters do not move the network route.
    networkRouting(plugins) {
        return plugins.map(plugin => [plugin.id, plugin.type, plugin.enabled,
            plugin.inputBus, plugin.outputBus, plugin.channel]);
    }

    visualizerTapStage() {
        if (!this.networkOutput?.delayBuffer) return 'pipeline';
        if (!this.visualSyncEnabled) return 'local';
        return this.networkSendId != null && !this.networkReceiveSession?.active ? 'send' : 'network';
    }

    postNetworkRoute() {
        this.port.postMessage({ type: 'networkRoute', sendId: this.networkSendId, receiveId: this.networkReceiveId,
            receiveActive: this.networkReceiveSession.active, generation: this.networkReceiveSession.generation,
            revision: this.networkRouteRevision,
            localDelaySamples: this.networkOutput.delayBuffer ? this.networkOutput.delaySamples : 0,
            visualizerTapStage: this.visualizerTapStage() });
    }

    advanceNetworkRouteRevision() {
        this.networkRouteRevision++;
        for (const queued of this.messageQueue.values()) {
            globalThis.MultiresSpectrum?.releaseMeasurements(queued.measurements);
        }
        this.messageQueue.clear();
        this.dspTelemetryBacklogFrame = null;
        if (this.dspLive && this.dspBinding && this.dspBoundaryPacket) {
            for (let count = 0; count < 8; count++) {
                if (this.dspBinding.telemetryRead(this.dspBoundaryPacket) <= 0) break;
            }
        }
    }

    setNetworkOutputPort(port, rate = NETWORK_OUTPUT_SAMPLE_RATE, bits = 16) {
        const feed = this.networkOutput;
        if (feed.port && feed.port !== port) feed.port.close();
        feed.port = port;
        feed.rate = rate;
        feed.bits = bits;
        feed.outstandingPackets.clear();
        if (port) {
            port.onmessage = ({ data }) => {
                if (feed.port === port && data?.type === 'setNetworkOutputPort' &&
                    [44100, 48000, 88200, 96000, 176400, 192000].includes(data.sampleRate) &&
                    (data.bitDepth === 16 || data.bitDepth === 24)) {
                    this.setNetworkOutputPort(port, data.sampleRate, data.bitDepth);
                    return;
                }
                if (feed.port !== port || data?.type !== 'pcm-ack'  ||
                    !Number.isSafeInteger(data.sourceEpoch) || !Number.isSafeInteger(data.sourceFrame)) return;
                feed.outstandingPackets.delete(`${data.sourceEpoch}:${data.sourceFrame}`);
            };
        }
        feed.packet = port ? new (bits === 24 ? Int32Array : Int16Array)(NETWORK_OUTPUT_PACKET_FRAMES * 2) : null;
        feed.packetFill = 0;
        feed.sourceEpoch++;
        feed.sourceFrame = 0;
        feed.sourceActive = false;
        feed.resamplerOrigin = null;
        feed.resampler = port && globalThis.sampleRate !== rate
            ? new NetworkOutputResampler(globalThis.sampleRate, this.maxFrameCount, rate)
            : null;
    }

    setNetworkOutputLocalDelay(active, delayMs, localEnabled = true, requestId = 0) {
        const feed = this.networkOutput;
        const previousEnabled = feed.localEnabled;
        feed.localEnabled = localEnabled;
        if (active && (!feed.delayBuffer || feed.delayChannelCount !== this.outputChannelCount)) {
            this.allocateNetworkOutputDelay();
            const requested = Math.round((Number.isFinite(delayMs) ? delayMs : 0) * globalThis.sampleRate / 1000);
            const samples = requested < 0 ? 0 : requested > feed.delayCapacity ? feed.delayCapacity : requested;
            if (samples) this.startNetworkDelayTransition({ active, samples, requestId });
            else this.postNetworkDelayApplied(requestId);
        } else if (feed.delayBuffer) {
            const requested = Math.round((Number.isFinite(delayMs) ? delayMs : 0) * globalThis.sampleRate / 1000);
            const samples = active ? (requested < 0 ? 0 : requested > feed.delayCapacity ? feed.delayCapacity : requested) : 0;
            const target = { active, samples, requestId };
            if (feed.delayTransition) feed.delayPending = target;
            else if (samples !== feed.delaySamples || !active) this.startNetworkDelayTransition(target);
            else this.postNetworkDelayApplied(requestId);
        } else {
            this.postNetworkDelayApplied(requestId);
        }
        if (previousEnabled !== localEnabled) this.networkLocalDelayRevision++;
    }

    startNetworkDelayTransition(target) {
        this.networkOutput.delayTransition = { ...target, progress: 0 };
    }

    postNetworkDelayApplied(requestId) {
        if (Number.isSafeInteger(requestId) && requestId > 0) {
            if (this.networkOutput.localGain !== (this.networkOutput.localEnabled ? 1 : 0)) {
                this.networkOutput.pendingGainRequest = requestId;
                return;
            }
            this.port.postMessage({ type: 'networkDelayApplied', requestId,
                localDelaySamples: this.networkOutput.delayBuffer ? this.networkOutput.delaySamples : 0 });
        }
    }

    // One extra slot per channel lets the delay span the full capacity while
    // every block is written before it is read (delay 0 passes the block through).
    allocateNetworkOutputDelay() {
        const feed = this.networkOutput;
        const previous = feed.delayBuffer ? (feed.delayPending || feed.delayTransition ||
            { active: true, samples: feed.delaySamples, requestId: 0 }) : null;
        feed.delayCapacity = Math.round(NETWORK_OUTPUT_DELAY_CAPACITY_MS * globalThis.sampleRate / 1000);
        feed.delayChannelCount = this.outputChannelCount;
        feed.delayBuffer = new Float32Array((feed.delayCapacity + 1) * feed.delayChannelCount);
        feed.delayWriteIndex = 0;
        feed.delayWritten = 0;
        feed.delaySamples = 0;
        feed.delayTransition = null;
        feed.delayPending = null;
        if (previous?.active && previous.samples > 0) this.startNetworkDelayTransition(previous);
    }

    // Final stage after the transition gate: send PCM, tap the selected visualizer source, and delay local output.
    processNetworkOutputStage(output, blockStart, frameCount) {
        // Prototype-only processors in tests have no feed; the stage then has nothing to do.
        const feed = this.networkOutput;
        const channelCount = output?.length ?? 0;
        if (!feed || channelCount === 0 || frameCount > this.maxFrameCount) return;
        const sending = Boolean(feed.port && feed.outstandingPackets.size < 8 && !feed.sendPaused && !this.blockNetworkReceiveActive && !this.lastBlockZeroOutput &&
            (!this.blockNetworkSendId || this.networkTapCaptured || this.lastBlockPowerSkipped));
        if (sending !== feed.sourceActive) {
            if (!sending) feed.sourceEpoch++;
            feed.sourceFrame = 0;
            feed.sourceActive = sending;
            feed.packetFill = 0;
            feed.resamplerOrigin = null;
            feed.resampler?.reset();
        }
        if (sending) {
            const left = this.networkTapCaptured ? this.networkTap[0] : output[0];
            const right = this.networkTapCaptured ? this.networkTap[1] : (channelCount > 1 ? output[1] : output[0]);
            if (feed.resampler) {
                if (feed.resamplerOrigin === null) feed.resamplerOrigin = globalThis.currentFrame - feed.resampler.writeFrame;
                const firstFrame = feed.resamplerOrigin + feed.resampler.readPosition;
                const rendered = feed.resampler.process(left, right, frameCount);
                this.writeNetworkOutputFrames(feed.resampler.outLeft, feed.resampler.outRight, rendered, firstFrame, feed.resampler.step);
            } else {
                this.writeNetworkOutputFrames(left, right, frameCount, globalThis.currentFrame, 1);
            }
        }
        if (feed.delayBuffer) {
            const stage = this.visualizerTapStage();
            if (stage === 'send') {
                if (sending && this.networkTapCaptured) this.tapVisualizerInstances(this.networkTap, 2, frameCount, blockStart);
            } else if (stage === 'network') {
                this.tapVisualizerInstances(output, channelCount, frameCount, blockStart);
            }
            this.applyNetworkOutputDelay(output, channelCount, frameCount);
            if (stage === 'local') this.tapVisualizerInstances(output, channelCount, frameCount, blockStart);
        }
        const localTarget = feed.localEnabled ? 1 : 0;
        if (feed.localGain !== localTarget) {
            const step = 1 / 256;
            const start = feed.localGain;
            for (let channel = 0; channel < channelCount; channel++) {
                let gain = start;
                for (let frame = 0; frame < frameCount; frame++) {
                    gain = localTarget ? (gain + step < 1 ? gain + step : 1) : (gain - step > 0 ? gain - step : 0);
                    output[channel][frame] *= gain;
                }
            }
            const gain = start + (localTarget ? step : -step) * frameCount;
            feed.localGain = gain < 0 ? 0 : gain > 1 ? 1 : gain;
            if (feed.localGain === localTarget && feed.pendingGainRequest) {
                const requestId = feed.pendingGainRequest;
                feed.pendingGainRequest = 0;
                this.postNetworkDelayApplied(requestId);
            }
        } else if (!localTarget) {
            for (let channel = 0; channel < channelCount; channel++) output[channel].fill(0, 0, frameCount);
        }
    }

    // Clip, round to 16-bit without dither, interleave L/R and post full packets.
    writeNetworkOutputFrames(left, right, frameCount, firstFrame = 0, frameStep = 1) {
        const feed = this.networkOutput;
        let packet = feed.packet;
        let fill = feed.packetFill;
        for (let frame = 0; frame < frameCount; frame++) {
            if (fill === 0) {
                if (feed.outstandingPackets.size >= 8) {
                    feed.sourceEpoch++;
                    feed.sourceFrame = 0;
                    feed.sourceActive = false;
                    feed.packetFill = 0;
                    feed.resamplerOrigin = null;
                    feed.resampler?.reset();
                    return;
                }
                feed.packetFirstFrame = firstFrame + frame * frameStep;
                feed.packetRouteRevision = this.blockNetworkRouteRevision;
            }
            feed.packetLastRouteRevision = this.blockNetworkRouteRevision;
            const rawLeft = left[frame];
            const rawRight = right[frame];
            const l = rawLeft < -1 ? -1 : rawLeft > 1 ? 1 : rawLeft;
            const r = rawRight < -1 ? -1 : rawRight > 1 ? 1 : rawRight;
            if (feed.bits === 24) {
                packet[fill++] = l >= 8388607 / 8388608 ? 8388607 : Math.round(l * 8388608);
                packet[fill++] = r >= 8388607 / 8388608 ? 8388607 : Math.round(r * 8388608);
            } else {
                packet[fill++] = Math.round(l < 0 ? l * 0x8000 : l * 0x7fff);
                packet[fill++] = Math.round(r < 0 ? r * 0x8000 : r * 0x7fff);
            }
            if (fill === packet.length) {
                // Post a structured clone instead of transferring the buffer: a message that
                // carries a transferred ArrayBuffer arrives empty at Electron's MessagePortMain, so the
                // host would never see PCM. The packet buffer is reused for the next packet.
                feed.outstandingPackets.add(`${feed.sourceEpoch}:${feed.sourceFrame}`);
                feed.port.postMessage({
                    type: 'pcm',
                    sampleRate: feed.rate,
                    bitDepth: feed.bits,
                    channelCount: 2,
                    frames: NETWORK_OUTPUT_PACKET_FRAMES,
                    sourceEpoch: feed.sourceEpoch,
                    sourceFrame: feed.sourceFrame,
                    contextFrame: feed.packetFirstFrame,
                    contextFrameStep: frameStep,
                    contextSampleRate: globalThis.sampleRate,
                    routeRevision: feed.packetRouteRevision,
                    routeRevisionEnd: feed.packetLastRouteRevision,
                    data: packet.buffer
                });
                feed.sourceFrame += NETWORK_OUTPUT_PACKET_FRAMES;
                fill = 0;
            }
        }
        feed.packetFill = fill;
    }

    applyNetworkOutputDelay(output, channelCount, frameCount) {
        const feed = this.networkOutput;
        const ring = feed.delayBuffer;
        const ringLength = feed.delayCapacity + 1;
        const delay = feed.delaySamples;
        const transition = feed.delayTransition;
        const transitionFrames = 256;
        const channels = channelCount < feed.delayChannelCount ? channelCount : feed.delayChannelCount;
        for (let channel = 0; channel < channels; channel++) {
            const data = output[channel];
            const base = channel * ringLength;
            let write = feed.delayWriteIndex;
            for (let frame = 0; frame < frameCount; frame++) {
                ring[base + write] = data[frame];
                let read = write - delay;
                if (read < 0) read += ringLength;
                let value = ring[base + read];
                if (transition) {
                    let targetRead = write - transition.samples;
                    if (targetRead < 0) targetRead += ringLength;
                    const progress = transition.progress + frame + 1;
                    const mix = progress < transitionFrames ? progress / transitionFrames : 1;
                    const age = feed.delayWritten + frame + 1 - transition.samples;
                    const available = transition.samples === 0 ? 1 : age <= 0 ? 0 : age < transitionFrames ? age / transitionFrames : 1;
                    value += (ring[base + targetRead] * available - value) * mix;
                }
                data[frame] = value;
                write++;
                if (write === ringLength) write = 0;
            }
        }
        let next = feed.delayWriteIndex + frameCount;
        if (next >= ringLength) next -= ringLength;
        feed.delayWriteIndex = next;
        feed.delayWritten += frameCount;
        if (feed.delayWritten > feed.delayCapacity + transitionFrames) feed.delayWritten = feed.delayCapacity + transitionFrames;
        if (transition) {
            transition.progress += frameCount;
            if (transition.progress >= transitionFrames &&
                (transition.samples === 0 || feed.delayWritten >= transition.samples + transitionFrames)) {
                feed.delaySamples = transition.samples;
                feed.delayTransition = null;
                this.networkLocalDelayRevision++;
                const pending = feed.delayPending;
                feed.delayPending = null;
                if (pending && (pending.samples !== feed.delaySamples || !pending.active)) {
                    this.startNetworkDelayTransition(pending);
                } else if (!transition.active && !pending?.active) {
                    feed.delayBuffer = null;
                }
                this.updateNetworkRoute();
                this.publishNetworkPaths();
                this.postNetworkDelayApplied(transition.requestId);
                if (pending && !feed.delayTransition) this.postNetworkDelayApplied(pending.requestId);
            }
        }
    }

    // Stream boundaries follow the same path as the audio being analyzed.
    visualizerTapInputDelay() {
        const feed = this.networkOutput;
        if (this.visualizerTapStage() === 'send') return this.dspLatencyPlan?.tapPositions?.[this.networkSendId]?.input ?? 0;
        return (this.dspLatencyPlan?.totalSamples ?? 0) +
            (feed.delayBuffer ? this.outputDelaySamples + (this.visualSyncEnabled ? 0 : feed.delaySamples) : 0);
    }

    _matchesPowerIdentity(data) {
        const power = this.powerPolicy;
        return data?.workletGraphGeneration === power.workletGraphGeneration &&
            data?.topologyRevision === power.topologyRevision;
    }

    _disarmAutomaticMonitoring() {
        const power = this.powerPolicy;
        power.arm.state = 'disarmed';
        power.arm.commandId = null;
        power.arm.skipEpoch = null;
        power.arm.armAfterRenderSequence = null;
        power.armStartFrame = null;
        power.monitoringPreparationPending = false;
    }

    _clearPowerSkipOwnership() {
        const power = this.powerPolicy;
        power.commandId = null;
        power.skipEpoch = null;
        power.hostResumeTerminal = null;
        power.skippedFrameCount = 0;
        power.skippedFrameRemainder = 0;
        power.lastConsumedSkipEpoch = -1;
        power.skipSampleRate = globalThis.sampleRate;
        this._disarmAutomaticMonitoring();
    }

    _invalidatePowerSkipForMutation() {
        this.cancelSfzPowerCheckpoint();
        const power = this.powerPolicy;
        if (!power?.enabled) return;
        power.state = 'active';
        power.processingDirective = 'full-process';
        power.temporalSkipEligible = false;
        power.temporalCapabilities = [];
        power.monitoringPreparationRequired = false;
        power.monitoringStaticCoverageValid = false;
        power.monitoringFastWakeEligible = false;
        power.monitoringFastWakeBlockerReason = 'temporal-preparation-not-worklet-local';
        power.pendingConfigWake = true;
        power.activeFullProcessSettled = false;
        this._clearPowerSkipOwnership();
        this._resetPowerSilenceWindow();
    }

    _resetPowerSilenceWindow() {
        const power = this.powerPolicy;
        power.inputSilentFrames = 0;
        power.outputSilentFrames = 0;
        power.silentSinceFrame = null;
        power.inputPowerEwma = 0;
        power.outputPowerEwma = 0;
    }

    _getEnabledPowerPluginIds() {
        const ids = [];
        let sectionEnabled = true;
        for (const plugin of (this.executionPlugins || this.plugins)) {
            if (plugin?.type === 'SectionPlugin') {
                sectionEnabled = plugin.enabled !== false;
                continue;
            }
            if (plugin?.enabled !== false && sectionEnabled) ids.push(plugin.id);
        }
        return ids;
    }

    _normalizeTemporalCapability(entry) {
        if (!entry || (entry.pluginId === null || entry.pluginId === undefined)) return null;
        const capability = entry.capability;
        if (capability === 'stateless') {
            return { pluginId: entry.pluginId, capability, descriptor: null };
        }
        if (capability === 'reset-on-resume') {
            const descriptor = entry.descriptor;
            if (descriptor !== null && descriptor !== undefined &&
                (descriptor.primitive !== 'canonical-reset' ||
                    !Number.isSafeInteger(descriptor.fixedOperations) ||
                    descriptor.fixedOperations < 1)) return null;
            return {
                pluginId: entry.pluginId,
                capability,
                descriptor: {
                    primitive: 'canonical-reset',
                    fixedOperations: descriptor?.fixedOperations || 1
                }
            };
        }
        if (capability !== 'age-by-skipped-frames') return null;
        const descriptor = entry.descriptor;
        if (!descriptor || descriptor.primitive !== 'analytic-age' ||
            descriptor.allocationFree !== true ||
            descriptor.parameterTimeline !== 'topology-invalidates-skip' ||
            descriptor.resetFallback !== 'canonical-reset' ||
            !Array.isArray(descriptor.stateFields) || descriptor.stateFields.length === 0 ||
            !Number.isSafeInteger(descriptor.fixedOperations) ||
            descriptor.fixedOperations !== descriptor.stateFields.length) return null;
        const keys = new Set();
        const stateFields = [];
        for (const field of descriptor.stateFields) {
            if (!field || typeof field.key !== 'string' || field.key.length === 0 ||
                keys.has(field.key) || !Number.isFinite(field.incrementPerFrame)) return null;
            const modulo = field.modulo === null || field.modulo === undefined
                ? null
                : field.modulo;
            if (modulo !== null && (!Number.isFinite(modulo) || modulo <= 0)) return null;
            keys.add(field.key);
            stateFields.push({
                key: field.key,
                incrementPerFrame: field.incrementPerFrame,
                modulo
            });
        }
        return {
            pluginId: entry.pluginId,
            capability,
            descriptor: {
                primitive: 'analytic-age',
                fixedOperations: descriptor.fixedOperations,
                resetFallback: 'canonical-reset',
                stateFields
            }
        };
    }

    _resetTemporalPlugin(pluginId) {
        this.pluginContexts.delete(pluginId);
        const wasmInstance = this.wasmInstances.get(pluginId);
        if (!wasmInstance) return true;
        if (!this.dspBinding) return false;
        if (['SoundFontPlayerPlugin', 'SFZNotePlayerPlugin'].includes(wasmInstance.type)) {
            if ((this.dspBinding.instanceAssetState(wasmInstance.id, 0) & 255) === 3) return !!wasmInstance.sfzRuntimeFrozen;
        }
        return this.dspBinding.resetInstance(wasmInstance.id) === 0;
    }

    reserveStreamBoundary(kind, frame) {
        for (const boundary of this.streamBoundaries) {
            if (boundary.frame > globalThis.currentFrame) boundary[kind] = false;
        }
        this.streamBoundaries = this.streamBoundaries.filter(boundary => boundary.start || boundary.end || boundary.harmony);
        if (!Number.isFinite(frame)) return;
        const target = Math.round(frame);
        let boundary = this.streamBoundaries.find(item => item.frame === target);
        if (!boundary) {
            boundary = { frame: target, start: false, end: false, harmony: false, done: new Set() };
            this.streamBoundaries.push(boundary);
            this.streamBoundaries.sort((a, b) => a.frame - b.frame);
        }
        boundary[kind] = true;
    }

    // Rhythm EOF and F0 analysis windows need a sample split after upstream delay compensation.
    applyStreamBoundaries(blockSize, processingCompleted = false) {
        const boundaries = this.streamBoundaries;
        const due = globalThis.currentFrame + (blockSize >> 1);
        let kept = 0;
        for (const boundary of boundaries) {
            if (this.applyStreamBoundary(boundary, due, processingCompleted ? blockSize : null)) {
                boundaries[kept++] = boundary;
            }
        }
        boundaries.length = kept;
    }

    // Returns whether any reset of this boundary is still pending.
    applyStreamBoundary(boundary, due, completedBlockSize = null) {
        let pending = boundary.frame > (completedBlockSize === null
            ? due : globalThis.currentFrame + completedBlockSize);
        for (const plugin of this.plugins) {
            const timing = ET_STREAM_BOUNDARY_TIMING[plugin.type];
            if (!timing || boundary.done.has(plugin.id) ||
                (!boundary.start && !boundary.end && !ET_HARMONY_BOUNDARY_TYPES.has(plugin.type))) continue;
            if (timing === 'exact') {
                const entry = this.wasmInstances.get(plugin.id);
                if (!this.completeExactStreamBoundary(boundary, plugin.id, entry,
                    this.dspLatencyPlan?.tapPositions?.[plugin.id]?.input ?? 0, completedBlockSize)) pending = true;
                continue;
            }
            if (completedBlockSize !== null) {
                pending = true;
                continue;
            }
            if (boundary.frame + (this.dspLatencyPlan?.tapPositions?.[plugin.id]?.input ?? 0) > due) {
                pending = true;
            } else {
                const instance = this.wasmInstances.get(plugin.id);
                if (instance && !this.finishStreamBoundaryInstance(instance.id, plugin.type)) {
                    pending = true;
                    continue;
                }
                this.pluginContexts.delete(plugin.id);
                boundary.done.add(plugin.id);
            }
        }
        const visualizerInputDelay = this.visualizerTapInputDelay();
        const visualizerFrame = boundary.frame + visualizerInputDelay;
        for (const [tapId, entry] of this.visualizerInstances) {
            const timing = ET_STREAM_BOUNDARY_TIMING[entry.type];
            if (!timing || boundary.done.has(tapId) ||
                (!boundary.start && !boundary.end && !ET_HARMONY_BOUNDARY_TYPES.has(entry.type))) continue;
            if (timing === 'exact') {
                if (!this.completeExactStreamBoundary(boundary, tapId, entry,
                    visualizerInputDelay, completedBlockSize)) pending = true;
                continue;
            }
            if (completedBlockSize !== null) {
                pending = true;
                continue;
            }
            if (visualizerFrame > due) {
                pending = true;
            } else {
                if (!this.finishStreamBoundaryInstance(entry.id, entry.type)) {
                    pending = true;
                    continue;
                }
                boundary.done.add(tapId);
            }
        }
        return pending;
    }

    completeExactStreamBoundary(boundary, key, entry, inputDelay, completedBlockSize) {
        if (entry && entry.lastStreamBoundaryFrame !== boundary.frame) {
            // Exact audio processing owns the boundary first. After the quantum, a remaining
            // reached boundary belongs to an instance skipped by the actual execution path.
            if (completedBlockSize === null ||
                boundary.frame + inputDelay > globalThis.currentFrame + completedBlockSize ||
                !this.finishStreamBoundaryInstance(entry.id, entry.type, completedBlockSize)) {
                return false;
            }
            entry.lastStreamBoundaryFrame = boundary.frame;
            this.pluginContexts.delete(key);
        }
        boundary.done.add(key);
        return true;
    }

    finishStreamBoundaryInstance(instanceId, type, blockSize = 0) {
        let status = this.dspBinding.streamBoundaryInstance(instanceId);
        if (type !== 'RhythmAnalyzerPlugin') return true;
        // EOF events must leave the kernel before its next generation starts.
        // Reading the existing ring also makes room for a backpressured final batch.
        this.pumpDspTelemetry(blockSize, true);
        if (status !== 0) status = this.dspBinding.streamBoundaryInstance(instanceId);
        if (status === 0) this.pumpDspTelemetry(blockSize, true);
        return status === 0;
    }

    exactBoundaryDue(key, entry, inputDelay, blockSize) {
        const end = globalThis.currentFrame + blockSize;
        return this.streamBoundaries.some(boundary => (boundary.start || boundary.end) && !boundary.done.has(key) &&
            entry.lastStreamBoundaryFrame !== boundary.frame && boundary.frame + inputDelay <= end);
    }

    processExactStreamBlock(key, entry, audioPtr, channels, frames, time, inputDelay) {
        if (!this.exactBoundaryDue(key, entry, inputDelay, frames)) {
            return this.dspBinding.instanceProcess(entry.id, audioPtr, channels, frames, time);
        }
        let first = 0;
        for (const boundary of this.streamBoundaries) {
            if ((!boundary.start && !boundary.end) || boundary.done.has(key)) continue;
            if (entry.lastStreamBoundaryFrame === boundary.frame) {
                boundary.done.add(key);
                continue;
            }
            const offset = Math.max(0, boundary.frame + inputDelay - globalThis.currentFrame);
            if (offset > frames) break;
            if (offset > first) {
                const status = this.dspBinding.instanceProcessSpan(
                    entry.id, audioPtr, channels, frames, first, offset - first, time);
                if (status !== 0) return status;
            }
            if (!this.finishStreamBoundaryInstance(entry.id, entry.type, frames)) return -2;
            entry.lastStreamBoundaryFrame = boundary.frame;
            boundary.done.add(key);
            this.pluginContexts.delete(key);
            first = offset;
        }
        return this.dspBinding.instanceProcessSpan(entry.id, audioPtr, channels, frames,
            first, frames - first, time);
    }

    nextSpectrumTapGeneration() {
        this.spectrumTapGeneration = (this.spectrumTapGeneration || 0) + 1;
        return this.spectrumTapGeneration;
    }

    resetSpectrumTapState(tap) {
        tap.generation = this.nextSpectrumTapGeneration();
        tap.frameIndex = 0;
        tap.originFrame = globalThis.currentFrame;
        tap.nextQuantum = this.spectrumTapQuantum;
        tap.inputBuffer?.fill(0);
        tap.outputBuffer.fill(0);
        tap.inputDelayLine?.reset();
        tap.inputAnalyzer?.configure(12, false);
        tap.outputAnalyzer?.configure(12, false);
        tap.position = 0;
        tap.primed = false;
    }

    resetConfiguredProcessingState(requestId = null) {
        let ok = true;
        let error = null;
        try {
            // The reset is a commit point: queued mutations land first so the
            // state they create is cleared below, then the gate opens because
            // only fresh signal from the cleared state follows.
            if (this.transition.phase === 'closing') this.commitTransitionQueue();
            if (this.dspLive && this.dspBinding) {
                const status = this.dspBinding.reset();
                if (status !== 0) throw new Error(`DSP reset failed with status ${status}`);
            }
            this.pluginContexts.clear();
            for (const plugin of this.plugins) this.prepareSpectrumAnalyzerContext(plugin);
            this.currentFrame = 0;
            this.telemetryContextFrameOffset = globalThis.currentFrame;
            this.midiHarmonySeekFrame = null;
            this.clearAudioProcessingOverload();
            this.audioLevelMonitoring.lastInputActiveTime = 0;
            this.audioLevelMonitoring.lastOutputActiveTime = 0;
            this.audioLevelMonitoring.lastUserActivityTime = 0;
            this.audioLevelMonitoring.isSleepMode = false;
            this.combinedBuffer?.fill(0);
            for (const buffer of this.busBuffers.values()) buffer.fill(0);
            for (const action of this.dspLatencyPlan?.nodeActions?.values() || []) {
                action.delayLine?.reset();
                action.inputDelayLine?.reset();
            }
            this.dspLatencyPlan?.outputDelayLine?.reset();
            for (const tap of this.spectrumTapState.values()) {
                this.resetSpectrumTapState(tap);
            }
            this.outputDelayLine?.reset();
            this.transition.phase = 'open';
            this.transition.gain = 1;
            this.transition.commitFrame = 0;
            this.transition.assetHolds.length = 0;
        } catch (resetError) {
            ok = false;
            error = resetError?.message || String(resetError);
            console.error(`Configured processing-state reset failed: ${error}`);
        }
        this.port.postMessage({
            type: 'processingStateReset',
            requestId,
            ok,
            ...(error && { error })
        });
    }

    _prepareAutomaticMonitoringState() {
        const sfz = this.powerPolicy.temporalCapabilities.some(entry =>
            ['SoundFontPlayerPlugin', 'SFZNotePlayerPlugin'].includes(this.wasmInstances.get(entry.pluginId)?.type));
        if (sfz && this.sfzPowerCheckpoint?.status !== 'ready') {
            if (!this.sfzPowerCheckpoint) {
                const power = this.powerPolicy;
                const proof = { workletGraphGeneration: power.workletGraphGeneration, topologyRevision: power.topologyRevision,
                    commandId: power.commandId, skipEpoch: power.skipEpoch, activityEpoch: this.sfzPowerActivityEpoch ?? 0,
                    runtimeRevision: this.sfzRuntimeRevision ?? 0, midiGeneration: this.midiScheduler.generation };
                this.sfzPowerCheckpoint = { status: 'requested', proof };
                this.port.postMessage({ type: 'sfzCheckpointNeeded', proof });
            }
            return 'pending';
        }
        for (const entry of this.powerPolicy.temporalCapabilities) {
            if (entry.capability === 'stateless') continue;
            if (entry.capability !== 'reset-on-resume' ||
                entry.descriptor?.primitive !== 'canonical-reset' ||
                !this._resetTemporalPlugin(entry.pluginId)) return false;
        }
        return true;
    }

    _ageTemporalPlugin(entry, skippedFrameCount) {
        if (this.wasmInstances.has(entry.pluginId)) return false;
        const context = this.pluginContexts.get(entry.pluginId);
        if (!context) return true;
        const nextValues = [];
        for (const field of entry.descriptor.stateFields) {
            const current = context[field.key];
            if (!Number.isFinite(current)) return false;
            let next = current + skippedFrameCount * field.incrementPerFrame;
            if (!Number.isFinite(next)) return false;
            if (field.modulo !== null) {
                next -= Math.floor(next / field.modulo) * field.modulo;
                if (next < 0) next += field.modulo;
            }
            nextValues.push(next);
        }
        for (let index = 0; index < entry.descriptor.stateFields.length; index++) {
            context[entry.descriptor.stateFields[index].key] = nextValues[index];
        }
        return true;
    }

    _prepareTemporalCapabilities(skippedFrameCount, { ageBySkippedFrames }) {
        const power = this.powerPolicy;
        const capabilities = power.temporalCapabilities;
        const counts = {
            stateless: 0,
            resetOnResume: 0,
            agedBySkippedFrames: 0,
            mustProcess: 0
        };
        const actualIds = this._getEnabledPowerPluginIds();
        const actualIdSet = new Set(actualIds);
        const uniqueIds = new Set();
        let coverageValid = Number.isSafeInteger(skippedFrameCount) && skippedFrameCount >= 0 &&
            capabilities.length === power.enabledPluginCount &&
            actualIds.length === power.enabledPluginCount;
        for (const entry of capabilities) {
            const identity = entry?.pluginId;
            if (identity === null || identity === undefined || uniqueIds.has(identity) ||
                !actualIdSet.has(identity)) coverageValid = false;
            else uniqueIds.add(identity);
            if (entry.capability !== 'stateless' &&
                entry.capability !== 'reset-on-resume' &&
                entry.capability !== 'age-by-skipped-frames') coverageValid = false;
        }
        if (!coverageValid) {
            return {
                success: false,
                errorCode: 'temporal-prevalidated-coverage-mismatch',
                counts,
                coveredPluginCount: uniqueIds.size
            };
        }
        try {
            for (const entry of capabilities) {
                if (entry.capability === 'stateless') {
                    counts.stateless++;
                } else if (entry.capability === 'reset-on-resume' || !ageBySkippedFrames) {
                    if (!this._resetTemporalPlugin(entry.pluginId)) {
                        throw new Error('temporal reset failed');
                    }
                    counts.resetOnResume++;
                } else {
                    if (!this._ageTemporalPlugin(entry, skippedFrameCount)) {
                        throw new Error('temporal analytic age failed');
                    }
                    counts.agedBySkippedFrames++;
                }
            }
            return {
                success: true,
                errorCode: null,
                counts,
                coveredPluginCount: uniqueIds.size
            };
        } catch (_) {
            return {
                success: false,
                errorCode: 'temporal-preparation-runtime-failed',
                counts,
                coveredPluginCount: uniqueIds.size
            };
        }
    }

    configurePowerPolicy(data) {
        const power = this.powerPolicy;
        const enabled = data?.enabled === true;
        if (!enabled) {
            this.cancelSfzPowerCheckpoint();
            power.enabled = false;
            power.state = 'active';
            power.processingDirective = 'full-process';
            power.uiTelemetryEnabled = true;
            power.displayDspBypassed = false;
            this._clearPowerSkipOwnership();
            return;
        }
        if (!Number.isInteger(data.workletGraphGeneration) || data.workletGraphGeneration < 0 ||
            !Number.isInteger(data.topologyRevision) || data.topologyRevision < 0) return;

        const powerIdentityCurrent =
            data.workletGraphGeneration === power.workletGraphGeneration &&
            data.topologyRevision === power.topologyRevision;
        if (!powerIdentityCurrent) this.cancelSfzPowerCheckpoint();
        const previousDirective = power.processingDirective;
        const previousHostSkipActive = power.commandId !== null && (
            previousDirective === 'force-monitoring' ||
            previousDirective === 'zero-output-transport' ||
            previousDirective === 'bypass-transport'
        );
        const hostGuardDirective = data.hostGuardDirective;
        const hostGuardRequested = hostGuardDirective === 'force-monitoring' ||
            hostGuardDirective === 'zero-output-transport' ||
            hostGuardDirective === 'bypass-transport';
        const hostGuardValid = hostGuardRequested &&
            Number.isSafeInteger(data.commandId) && data.commandId >= 0 &&
            Number.isSafeInteger(data.hostGuardSkipEpoch) && data.hostGuardSkipEpoch >= 0 &&
            (!powerIdentityCurrent ||
                data.commandId > power.lastPowerCommandId &&
                data.hostGuardSkipEpoch > power.lastAcceptedSkipEpoch);
        if (hostGuardRequested && !hostGuardValid) return;
        const preserveHostSkipFrames = hostGuardValid && data.preserveHostSkipState === true &&
            previousHostSkipActive && previousDirective === hostGuardDirective;
        const preservedSkippedFrameCount = power.skippedFrameCount;
        const preservedSkippedFrameRemainder = power.skippedFrameRemainder;
        const preservedSkipSampleRate = power.skipSampleRate;
        const preservedCommandId = power.commandId;
        const preservedSkipEpoch = power.skipEpoch;
        const preservedHostResumeTerminal = power.hostResumeTerminal;

        power.enabled = true;
        this.audioLevelMonitoring.isSleepMode = false;
        power.workletGraphGeneration = data.workletGraphGeneration;
        power.topologyRevision = data.topologyRevision;
        if (typeof data.uiTelemetryEnabled === 'boolean') {
            power.uiTelemetryEnabled = data.uiTelemetryEnabled;
        }
        if (typeof data.displayDspBypassed === 'boolean') {
            power.displayDspBypassed = data.displayDspBypassed;
        }
        const thresholdDb = Number.isFinite(data.silenceThresholdDb) ? data.silenceThresholdDb : -80;
        const wakeGainMarginDb = Number.isFinite(data.wakeGainMarginDb) ? data.wakeGainMarginDb : 0;
        const silenceSeconds = Number.isFinite(data.silenceDurationSeconds) && data.silenceDurationSeconds >= 0
            ? data.silenceDurationSeconds
            : 60;
        power.silenceThresholdPower = Math.pow(10, thresholdDb / 10);
        const wakeFloorDb = thresholdDb - wakeGainMarginDb;
        power.wakeFloorPower = Math.pow(10, wakeFloorDb / 10);
        power.wakeOnAnyInput = data.wakeOnAnyInput === true;
        power.exitThresholdPower = Math.pow(10, (thresholdDb + 6) / 10);
        power.silenceFramesRequired = Math.round(globalThis.sampleRate * silenceSeconds);
        const capabilities = Array.isArray(data.monitoringPreparationCapabilities)
            ? data.monitoringPreparationCapabilities
            : [];
        const normalizedCapabilities = [];
        let descriptorsValid = true;
        for (const capability of capabilities) {
            const normalized = this._normalizeTemporalCapability(capability);
            if (!normalized) {
                descriptorsValid = false;
                continue;
            }
            normalizedCapabilities.push(normalized);
        }
        power.temporalCapabilities = normalizedCapabilities;
        power.enabledPluginCount = Number.isSafeInteger(data.enabledPluginCount) &&
            data.enabledPluginCount >= 0 ? data.enabledPluginCount : 0;
        const actualPluginIds = this._getEnabledPowerPluginIds();
        const actualPluginIdSet = new Set(actualPluginIds);
        const capabilityIds = new Set();
        let exactCoverageValid = descriptorsValid &&
            normalizedCapabilities.length === power.enabledPluginCount &&
            actualPluginIds.length === power.enabledPluginCount;
        for (const capability of normalizedCapabilities) {
            if (capabilityIds.has(capability.pluginId) ||
                !actualPluginIdSet.has(capability.pluginId)) {
                exactCoverageValid = false;
                break;
            }
            capabilityIds.add(capability.pluginId);
        }
        let staticCoverageValid = exactCoverageValid;
        for (let index = 0; index < normalizedCapabilities.length; index++) {
            const capability = normalizedCapabilities[index];
            if (capability.capability !== 'stateless' &&
                (capability.capability !== 'reset-on-resume' ||
                    capability.descriptor?.primitive !== 'canonical-reset')) {
                staticCoverageValid = false;
                break;
            }
        }
        power.monitoringStaticCoverageValid = staticCoverageValid;
        power.monitoringPreparationRequired = normalizedCapabilities.some(
            capability => capability.capability === 'reset-on-resume'
        );
        power.monitoringFastWakeEligible = data.monitoringFastWakeEligible === true &&
            staticCoverageValid;
        power.monitoringFastWakeBlockerReason = power.monitoringFastWakeEligible
            ? null
            : (staticCoverageValid
                ? (data.monitoringFastWakeBlockerReason || 'temporal-preparation-not-worklet-local')
                : 'temporal-preparation-not-worklet-local');
        const temporalCoverageValid = exactCoverageValid &&
            normalizedCapabilities.every(capability => capability && (
                capability.capability === 'stateless' ||
                capability.capability === 'reset-on-resume' ||
                capability.capability === 'age-by-skipped-frames'
            ));
        power.temporalSkipEligible = data.temporalSkipEligible === true && temporalCoverageValid;
        power.dcBlockerR = Math.exp(-2 * Math.PI * 5 / globalThis.sampleRate);
        power.skipSampleRate = globalThis.sampleRate;
        power.pendingConfigWake = true;
        power.activeFullProcessSettled = false;
        this._resetPowerSilenceWindow();
        if (!powerIdentityCurrent) {
            power.lastPowerCommandId = -1;
            power.lastAcceptedSkipEpoch = -1;
        }
        if (hostGuardValid) {
            power.state = hostGuardDirective === 'force-monitoring' ? 'monitoring' : 'active';
            power.processingDirective = hostGuardDirective;
            power.commandId = data.commandId;
            power.skipEpoch = data.hostGuardSkipEpoch;
            power.lastPowerCommandId = data.commandId;
            power.lastAcceptedSkipEpoch = data.hostGuardSkipEpoch;
            power.hostResumeTerminal = null;
            power.skippedFrameCount = preserveHostSkipFrames
                ? preservedSkippedFrameCount
                : 0;
            power.skippedFrameRemainder = preserveHostSkipFrames
                ? preservedSkippedFrameRemainder
                : 0;
            power.skipSampleRate = preserveHostSkipFrames
                ? preservedSkipSampleRate
                : globalThis.sampleRate;
            this._disarmAutomaticMonitoring();
            power.pendingFirstRenderCommandId = data.commandId;
        } else if (powerIdentityCurrent && previousHostSkipActive) {
            power.state = previousDirective === 'force-monitoring' ? 'monitoring' : 'active';
            power.processingDirective = previousDirective;
            power.commandId = preservedCommandId;
            power.skipEpoch = preservedSkipEpoch;
            power.hostResumeTerminal = preservedHostResumeTerminal;
            power.skippedFrameCount = preservedSkippedFrameCount;
            power.skippedFrameRemainder = preservedSkippedFrameRemainder;
            power.skipSampleRate = preservedSkipSampleRate;
            this._disarmAutomaticMonitoring();
        } else {
            power.state = 'active';
            power.processingDirective = 'full-process';
            this._clearPowerSkipOwnership();
        }
        this.port.postMessage({
            type: 'powerStateAck',
            commandId: data.commandId ?? null,
            workletGraphGeneration: power.workletGraphGeneration,
            topologyRevision: power.topologyRevision,
            renderSequence: power.renderSequence,
            configured: true,
            skipEpoch: power.skipEpoch,
            state: power.state,
            processingDirective: power.processingDirective,
            monitoringFastWakeEligible: power.monitoringFastWakeEligible,
            monitoringFastWakeBlockerReason: power.monitoringFastWakeBlockerReason
        });
    }

    setPowerProcessingState(data) {
        const power = this.powerPolicy;
        if (!power.enabled || !this._matchesPowerIdentity(data)) return;
        const directive = data.processingDirective;
        if (directive !== 'full-process' && directive !== 'allow-automatic' &&
            directive !== 'force-monitoring' && directive !== 'bypass-transport' &&
            directive !== 'zero-output-transport') return;

        const deliberateSkipDirective = directive === 'force-monitoring' ||
            directive === 'bypass-transport' || directive === 'zero-output-transport';
        const skipOwnershipDirective = deliberateSkipDirective || directive === 'allow-automatic';
        const commandIdValid = Number.isSafeInteger(data.commandId) && data.commandId >= 0 &&
            data.commandId > power.lastPowerCommandId;
        const skipEpochValid = !skipOwnershipDirective ||
            Number.isSafeInteger(data.skipEpoch) && data.skipEpoch >= 0 &&
            data.skipEpoch > power.lastAcceptedSkipEpoch;
        if (!commandIdValid || !skipEpochValid) {
            this.port.postMessage({
                type: 'powerStateAck',
                commandId: data.commandId ?? null,
                skipEpoch: power.skipEpoch,
                workletGraphGeneration: power.workletGraphGeneration,
                topologyRevision: power.topologyRevision,
                processingDirective: power.processingDirective,
                state: power.state,
                renderSequence: power.renderSequence,
                armStartFrame: power.armStartFrame,
                automaticMonitoringArm: { ...power.arm },
                automaticArmAccepted: directive === 'allow-automatic' ? false : null,
                commandAccepted: false,
                commandRejectedReason: 'stale-power-command'
            });
            return;
        }
        power.lastPowerCommandId = data.commandId;
        const previousDirective = power.processingDirective;
        const enteringNewSkipEpoch = deliberateSkipDirective &&
            (previousDirective !== directive || power.skipEpoch !== data.skipEpoch);
        const hostSkipActive = power.commandId !== null && (
            previousDirective === 'force-monitoring' ||
            previousDirective === 'zero-output-transport' ||
            previousDirective === 'bypass-transport'
        );
        const preserveHostSkipState = data.preserveHostSkipState === true &&
            deliberateSkipDirective && hostSkipActive && previousDirective === directive;
        let automaticArmAccepted = null;
        let commandAccepted = false;
        let commandRejectedReason = 'unsafe-power-command';
        if (directive === 'full-process' && hostSkipActive) {
            commandRejectedReason = 'atomic-temporal-resume-required';
        } else if ((directive === 'allow-automatic' && !power.monitoringFastWakeEligible) ||
            ((directive === 'force-monitoring' || directive === 'zero-output-transport' ||
                directive === 'bypass-transport') && !power.temporalSkipEligible &&
                !preserveHostSkipState)) {
            power.state = 'active';
            power.processingDirective = 'full-process';
            this._clearPowerSkipOwnership();
        } else {
            power.processingDirective = directive;
            if (directive === 'force-monitoring') {
                power.state = 'monitoring';
                commandAccepted = true;
                if (enteringNewSkipEpoch) {
                    if (!preserveHostSkipState) {
                        power.skippedFrameCount = 0;
                        power.skippedFrameRemainder = 0;
                        power.skipSampleRate = globalThis.sampleRate;
                    }
                    power.hostResumeTerminal = null;
                }
                this._disarmAutomaticMonitoring();
            } else if (directive === 'allow-automatic') {
                power.state = 'active';
                const isFreshArm = data.state === 'active' && previousDirective === 'full-process' &&
                    power.activeFullProcessSettled &&
                    Number.isSafeInteger(data.armAfterRenderSequence) &&
                    power.renderSequence >= data.armAfterRenderSequence &&
                    power.monitoringStaticCoverageValid;
                if (isFreshArm) {
                    automaticArmAccepted = true;
                    commandAccepted = true;
                    power.arm.state = 'armed';
                    power.arm.commandId = data.commandId;
                    power.arm.skipEpoch = data.skipEpoch;
                    power.arm.armAfterRenderSequence = data.armAfterRenderSequence;
                    power.armStartFrame = this.currentFrame;
                    power.skipSampleRate = globalThis.sampleRate;
                    power.skippedFrameCount = 0;
                    power.skippedFrameRemainder = 0;
                    power.hostResumeTerminal = null;
                    this._resetPowerSilenceWindow();
                } else {
                    automaticArmAccepted = false;
                    power.processingDirective = 'full-process';
                    power.activeFullProcessSettled = false;
                    this._clearPowerSkipOwnership();
                }
            } else {
                power.state = 'active';
                commandAccepted = true;
                if (directive === 'full-process') {
                    power.activeFullProcessSettled = false;
                    this._clearPowerSkipOwnership();
                }
                if (enteringNewSkipEpoch &&
                    (directive === 'zero-output-transport' || directive === 'bypass-transport')) {
                    if (!preserveHostSkipState) {
                        power.skippedFrameCount = 0;
                        power.skippedFrameRemainder = 0;
                        power.skipSampleRate = globalThis.sampleRate;
                    }
                    power.hostResumeTerminal = null;
                }
                if (directive !== 'full-process') {
                    this._disarmAutomaticMonitoring();
                }
            }
        }
        if (commandAccepted) {
            if (directive === 'full-process') this.requestSfzRuntimeResume();
            if (skipOwnershipDirective) power.lastAcceptedSkipEpoch = data.skipEpoch;
            power.commandId = data.commandId;
            power.skipEpoch = skipOwnershipDirective ? data.skipEpoch : null;
        }
        power.pendingFirstRenderCommandId = data.commandId;
        this.port.postMessage({
            type: 'powerStateAck',
            commandId: data.commandId,
            skipEpoch: power.skipEpoch,
            workletGraphGeneration: power.workletGraphGeneration,
            topologyRevision: power.topologyRevision,
            processingDirective: power.processingDirective,
            state: power.state,
            renderSequence: power.renderSequence,
            armStartFrame: power.armStartFrame,
            automaticMonitoringArm: { ...power.arm },
            automaticArmAccepted,
            commandAccepted,
            commandRejectedReason: commandAccepted ? null : commandRejectedReason
        });
    }

    prepareTemporalStateAndResume(data) {
        const power = this.powerPolicy;
        if (!power.enabled || !this._matchesPowerIdentity(data)) return;
        const requestIdentityValid = data.origin === 'deliberate' &&
            data.ownerOperationId !== null && data.ownerOperationId !== undefined &&
            Number.isSafeInteger(data.commandId) && data.commandId >= 0 &&
            Number.isSafeInteger(data.skipEpoch) && data.skipEpoch >= 0 &&
            Number.isSafeInteger(data.resumeCommandId) && data.resumeCommandId >= 0 &&
            (Number.isSafeInteger(data.ackCommandId) ||
                typeof data.ackCommandId === 'string' && data.ackCommandId.length > 0);
        if (!requestIdentityValid) return;

        const terminal = power.hostResumeTerminal;
        if (terminal?.commandId === data.commandId && terminal.skipEpoch === data.skipEpoch) {
            if (terminal.state === 'acknowledged') {
                power.pendingFirstRenderCommandId = terminal.resumeCommandId;
            }
            this.port.postMessage({
                type: 'temporalStateResumed',
                ...terminal,
                ownerOperationId: data.ownerOperationId,
                ackCommandId: data.ackCommandId
            });
            return;
        }

        const hostSkipActive = power.processingDirective === 'force-monitoring' ||
            power.processingDirective === 'zero-output-transport' ||
            power.processingDirective === 'bypass-transport';
        const commandIdentityValid = hostSkipActive &&
            data.commandId === power.commandId && data.skipEpoch === power.skipEpoch &&
            data.resumeCommandId > power.lastPowerCommandId;
        if (!commandIdentityValid) return;
        power.lastPowerCommandId = data.resumeCommandId;

        const liveSkippedFrameCount = power.skippedFrameCount;
        const baseFrameCountValid = Number.isSafeInteger(liveSkippedFrameCount) &&
            liveSkippedFrameCount >= 0;
        const elapsedVerified = data.elapsedContinuity === 'verified' &&
            Number.isFinite(data.suspendedElapsedMs) && data.suspendedElapsedMs >= 0 &&
            Number.isFinite(data.resumeSampleRate) && data.resumeSampleRate > 0 &&
            data.resumeSampleRate === power.skipSampleRate &&
            data.resumeSampleRate === globalThis.sampleRate;
        const elapsedUnknown = data.elapsedContinuity === 'unknown' &&
            data.suspendedElapsedMs === 0;
        let derivedFrames = 0;
        if (elapsedVerified) {
            const exactFrames = data.suspendedElapsedMs * data.resumeSampleRate / 1000 +
                power.skippedFrameRemainder;
            derivedFrames = Math.floor(exactFrames);
        }
        const totalSkippedFrameCount = liveSkippedFrameCount + derivedFrames;
        const elapsedValid = baseFrameCountValid && (elapsedVerified || elapsedUnknown) &&
            Number.isSafeInteger(derivedFrames) && derivedFrames >= 0 &&
            Number.isSafeInteger(totalSkippedFrameCount) && totalSkippedFrameCount >= 0;
        const preparation = elapsedValid
            ? this._prepareTemporalCapabilities(totalSkippedFrameCount, {
                ageBySkippedFrames: elapsedVerified
            })
            : {
                success: false,
                errorCode: 'temporal-prevalidated-coverage-mismatch',
                counts: {
                    stateless: 0,
                    resetOnResume: 0,
                    agedBySkippedFrames: 0,
                    mustProcess: 0
                },
                coveredPluginCount: 0
            };
        const state = preparation.success ? 'acknowledged' : 'error';
        const result = {
            state,
            origin: 'deliberate',
            ownerOperationId: data.ownerOperationId ?? null,
            commandId: data.commandId ?? null,
            resumeCommandId: data.resumeCommandId,
            ackCommandId: data.ackCommandId ?? null,
            skipEpoch: data.skipEpoch ?? null,
            workletGraphGeneration: power.workletGraphGeneration,
            topologyRevision: power.topologyRevision,
            enabledPluginCount: power.enabledPluginCount,
            coveredPluginCount: preparation.coveredPluginCount,
            appliedPolicyCounts: preparation.counts,
            skippedFrameCount: state === 'acknowledged'
                ? totalSkippedFrameCount
                : power.skippedFrameCount,
            renderSequence: power.renderSequence,
            errorCode: preparation.errorCode,
            monitoringFastWakeEligible: preparation.success
                ? power.monitoringFastWakeEligible
                : false,
            monitoringFastWakeBlockerReason: preparation.success
                ? power.monitoringFastWakeBlockerReason
                : 'temporal-preparation-runtime-failed'
        };
        if (preparation.success) {
            this.requestSfzRuntimeResume();
            power.state = 'active';
            power.processingDirective = 'full-process';
            power.activeFullProcessSettled = false;
            power.pendingConfigWake = false;
            this._clearPowerSkipOwnership();
            power.pendingFirstRenderCommandId = data.resumeCommandId;
            this._resetPowerSilenceWindow();
        } else {
            power.monitoringFastWakeEligible = false;
            power.monitoringFastWakeBlockerReason = 'temporal-preparation-runtime-failed';
            power.counters.monitoringRuntimeFailures++;
            power.pendingConfigWake = false;
        }
        power.hostResumeTerminal = {
            ...result,
            ownerOperationId: null,
            ackCommandId: null
        };
        this.port.postMessage({ type: 'temporalStateResumed', ...result });
    }

    async initializeDsp(data) {
        const generation = ++this.dspInitGeneration;
        this.port.postMessage({
            type: 'dspInitializing',
            ...(Number.isInteger(data?.token) ? { token: data.token } : {})
        });
        ++this.dspExecutionGeneration;
        this.dspExecutionInitializing = true;
        this.dspExecutionRuntimeFallbacks.clear();
        this.publishWasmOnlyExecutionStates(true);
        const moduleOrBytes = data?.module ?? data?.bytes;
        if (!moduleOrBytes) {
            this.dspExecutionInitializing = false;
            this.disableDspEngine();
            this.reportDspFailure('instantiate', 'module payload is missing');
            this.publishWasmOnlyExecutionStates(true);
            return;
        }

        this.disableDspEngine();
        let binding = null;
        try {
            binding = await instantiateDspBinding(moduleOrBytes, {
                onUnexpectedMemoryGrowth: () => {
                    this.failDspEngine('runtime', 'memory grew outside prepare');
                }
            });
            if (generation !== this.dspInitGeneration) {
                binding.close();
                return;
            }
            binding.createEngine();
            const status = binding.prepare(
                this.dspSampleRate || globalThis.sampleRate,
                ET_DSP_MAX_CHANNELS,
                this.maxFrameCount,
                ET_DSP_TELEMETRY_BYTES
            );
            if (status !== 0) {
                binding.close();
                throw new Error(`prepare returned ${status}`);
            }

            const capabilities = binding.getCapabilities();
            binding.prepareMidiTransport(this.midiScheduler?.transportPoints);
            this.dspBinding = binding;
            this.dspLive = true;
            if (this.dspTelemetryRateHz !== null) {
                const telemetryStatus = binding.setTelemetryRate(this.dspTelemetryRateHz);
                if (telemetryStatus !== 0) {
                    this.reportDspFailure('telemetry-rate', `status ${telemetryStatus}`);
                }
            }
            this.dspSimd = data.simd ?? capabilities.simd;
            this.wasmKernels = new Map(
                capabilities.kernels.map(kernel => [kernel.name, {
                    paramsHash: kernel.hash >>> 0,
                    byteCapacity: kernel.byteCapacity ?? 0,
                    assetCapacity: kernel.assetCapacity ?? 0
                }])
            );
            this.adoptDspArena();
            this.dspPacketPool = Array.from(
                { length: ET_DSP_PACKET_POOL_SIZE },
                () => new Uint8Array(ET_DSP_TELEMETRY_BYTES)
            );
            this.reconcileDspInstances();
            this.reconcileVisualizerInstances();
            this.dspExecutionInitializing = false;
            this.refreshDspPipeline();
            this.publishWasmOnlyExecutionStates();
            this.port.postMessage({
                type: 'dspReady',
                abiVersion: capabilities.abiVersion,
                sfzSampleStreaming: binding.hasSfzSampleStreaming?.() === true,
                kernels: capabilities.kernels.map(kernel => ({
                    name: kernel.name,
                    hash: kernel.hash >>> 0,
                    byteCapacity: kernel.byteCapacity ?? 0,
                    assetCapacity: kernel.assetCapacity ?? 0
                })),
                simd: this.dspSimd
            });
        } catch (error) {
            if (generation !== this.dspInitGeneration) {
                try { binding?.close(); } catch (_) { /* stale initialization cleanup */ }
                return;
            }
            this.dspExecutionInitializing = false;
            this.disableDspEngine();
            this.reportDspFailure('instantiate', error?.message || String(error));
            this.publishWasmOnlyExecutionStates(true);
        }
    }

    createLegacyBufferPool() {
        const buses = new Map();
        for (let bus = 1; bus <= 4; bus++) {
            buses.set(bus, new Float32Array(ET_DSP_MAX_CHANNELS * this.maxFrameCount));
        }
        return {
            combined: new Float32Array(ET_DSP_MAX_CHANNELS * this.maxFrameCount),
            allChannels: new Float32Array(ET_DSP_MAX_CHANNELS * this.maxFrameCount),
            stereo: new Float32Array(2 * this.maxFrameCount),
            mono: new Float32Array(this.maxFrameCount),
            mixing: new Float32Array(ET_DSP_MAX_CHANNELS * this.maxFrameCount),
            buses
        };
    }

    installBufferPool(bufferPool) {
        this.bufferPool = bufferPool;
        this.bufferPoolViews = new Map();
        this.prewarmBufferPoolViews();
    }

    getBufferPoolView(key, buffer, length) {
        if (buffer.length === length) return buffer;
        let viewsByLength = this.bufferPoolViews.get(key);
        if (!viewsByLength) {
            viewsByLength = new Map();
            this.bufferPoolViews.set(key, viewsByLength);
        }
        let view = viewsByLength.get(length);
        if (!view) {
            view = buffer.subarray(0, length);
            viewsByLength.set(length, view);
        }
        return view;
    }

    prewarmBufferPoolViews() {
        if (!this.bufferPool || !Number.isInteger(this.outputChannelCount) ||
            this.outputChannelCount < 1 || this.outputChannelCount > ET_DSP_MAX_CHANNELS) return;
        const totalSize = this.outputChannelCount * this.maxFrameCount;
        this.getBufferPoolView('combined', this.bufferPool.combined, totalSize);
        this.getBufferPoolView('allChannels', this.bufferPool.allChannels, totalSize);
        this.getBufferPoolView('mixing', this.bufferPool.mixing, totalSize);
        this.getBufferPoolView('stereo', this.bufferPool.stereo, 2 * this.maxFrameCount);
        this.getBufferPoolView('mono', this.bufferPool.mono, this.maxFrameCount);
        for (const [bus, buffer] of this.bufferPool.buses) {
            this.getBufferPoolView(`bus:${bus}`, buffer, totalSize);
        }
    }

    adoptDspArena() {
        const arena = this.dspBinding.getArenaViews();
        this.installBufferPool({
            combined: arena.combined,
            allChannels: arena.scratch.allChannels,
            stereo: arena.scratch.stereo,
            mono: arena.scratch.mono,
            mixing: arena.scratch.mixing,
            buses: new Map(Array.from(arena.buses).filter(([bus]) => bus !== 0))
        });
        this.combinedBuffer = null;
    }

    disableDspEngine() {
        this.destroyAllDspInstances();
        this.dspDeferredAssetStages.clear();
        if (this.dspBinding) {
            try {
                this.dspBinding.close();
            } catch (error) {
                this.reportDspFailure('destroy', error?.message || String(error));
            }
        }
        this.dspBinding = null;
        this.dspLive = false;
        this.dspPipelineReady = false;
        this.wasmKernels.clear();
        this.dspPacketPool = [];
        this.dspPendingInstanceDestroy = [];
        this.dspEngineNeedsCleanup = false;
        this.installBufferPool(this.createLegacyBufferPool());
        this.rebuildDspLatencyPlan();
    }

    failDspEngine(stage, error) {
        if (!this.dspLive) return;
        this.dspDeferredAssetStages.clear();
        this.dspLive = false;
        this.dspPipelineReady = false;
        for (const [pluginId, entry] of this.wasmInstances) this.stopSfzSampleStream(pluginId, entry);
        this.wasmInstances.clear();
        this.visualizerInstances.clear();
        this.soundFontMidiMeteringEntries.clear();
        this.dspPendingInstanceDestroy = [];
        this.dspEngineNeedsCleanup = true;
        this.installBufferPool(this.createLegacyBufferPool());
        this.reportDspFailure(stage, error);
        for (const plugin of this.plugins) {
            if (requiresWasmExecution(plugin)) {
                this.dspExecutionRuntimeFallbacks.add(plugin.id);
            }
        }
        ++this.dspExecutionGeneration;
        this.rebuildDspLatencyPlan();
        this.publishWasmOnlyExecutionStates(true);
        this.port.postMessage({ type: 'dspCleanupNeeded' });
    }

    cleanupDspFailures() {
        if (this.dspEngineNeedsCleanup) {
            if (this.dspBinding) {
                try {
                    this.dspBinding.close();
                } catch (error) {
                    console.warn(`[dsp-wasm] Deferred engine cleanup failed: ${error?.message || String(error)}`);
                }
            }
            this.dspBinding = null;
            this.dspEngineNeedsCleanup = false;
            this.dspPendingInstanceDestroy = [];
            return;
        }
        if (!this.dspBinding) {
            this.dspPendingInstanceDestroy = [];
            return;
        }
        for (const instanceId of this.dspPendingInstanceDestroy) {
            this.dspBinding.destroyInstance(instanceId);
        }
        this.dspPendingInstanceDestroy = [];
    }

    reportDspFailure(stage, error) {
        const key = `${stage}:${error}`;
        if (this.dspReportedFailures.has(key)) return;
        this.dspReportedFailures.add(key);
        console.warn(`[dsp-wasm] ${stage} failed: ${error}`);
        this.port.postMessage({ type: 'dspFailed', stage, error: String(error) });
    }

    destroyAllDspInstances() {
        this.dspPipelineReady = false;
        if (this.dspBinding) {
            for (const [pluginId, entry] of this.wasmInstances) {
                this.stopSfzSampleStream(pluginId, entry);
                this.dspBinding.destroyInstance(entry.id);
            }
            for (const entry of this.visualizerInstances.values()) {
                this.dspBinding.destroyInstance(entry.id);
            }
        }
        this.wasmInstances.clear();
        this.visualizerInstances.clear();
        this.soundFontMidiMeteringEntries.clear();
    }

    reconcileVisualizerInstances() {
        if (!this.dspLive) {
            this.visualizerInstances.clear();
            return;
        }
        const wanted = new Map();
        for (const source of this.visualizerSources) {
            if (!Number.isInteger(source.tapId) || source.tapId < 0xf0000000 ||
                source.tapId > 0xffffffff || !(source.params instanceof Float32Array) ||
                !this.dspEnabledTypes.has(source.type) || this.dspFailedTypes.has(source.type) ||
                this.wasmKernels.get(source.type)?.paramsHash !== (source.paramsHash >>> 0)) continue;
            wanted.set(source.tapId, { ...source,
                gain: Number.isFinite(source.gain) && source.gain > 0 ? source.gain : 1 });
        }
        for (const [tapId, entry] of this.visualizerInstances) {
            const source = wanted.get(tapId);
            if (source && entry.type === source.type && entry.channel === source.channel &&
                entry.gain === source.gain &&
                entry.paramsHash === source.paramsHash &&
                entry.params.length === source.params.length) {
                if (entry.params.every((value, index) => value === source.params[index])) continue;
                // Keep the tracker and its history when only display options change.
                const displayOnly = (entry.type === 'RhythmAnalyzerPlugin' && entry.params.length === 4) ||
                    (entry.type === 'NoteSpectrogramPlugin' && entry.params.length === 6);
                const displayStart = entry.type === 'RhythmAnalyzerPlugin' ? 3 : 4;
                if (displayOnly && entry.params.every((value, index) => index >= displayStart || value === source.params[index]) &&
                    this.dspBinding.instanceSetParams(entry.id, source.params, source.paramsHash) === 0) {
                    entry.params = source.params;
                    continue;
                }
            }
            this.dspBinding.destroyInstance(entry.id);
            this.visualizerInstances.delete(tapId);
        }
        for (const [tapId, source] of wanted) {
            if (this.visualizerInstances.has(tapId)) continue;
            const previousMemory = this.bufferPool.combined?.buffer;
            let id = 0;
            try {
                id = this.dspBinding.createInstance(source.type);
            } finally {
                if (this.dspBinding.memory?.buffer !== previousMemory) this.adoptDspArena();
            }
            if (!id) continue;
            if (this.dspBinding.instanceSetTap(id, tapId) !== 0 ||
                this.dspBinding.instanceSetParams(id, source.params, source.paramsHash) !== 0) {
                this.dspBinding.destroyInstance(id);
                continue;
            }
            this.visualizerInstances.set(tapId, {
                id, type: source.type, paramsHash: source.paramsHash,
                params: source.params, channel: source.channel, gain: source.gain,
                channels: source.channel === 'L' ? [0, 0] :
                    source.channel === 'R' ? [1, 1] :
                    source.channel == null ? [0, 1] :
                    (['34', '56', '78', '910', '1112', '1314', '1516'].includes(source.channel)
                        ? [Number(source.channel.slice(0, source.channel.length / 2)) - 1,
                            Number(source.channel.slice(source.channel.length / 2)) - 1]
                        : [Number(source.channel) - 1, Number(source.channel) - 1])
            });
        }
    }

    destroyDspInstance(pluginId) {
        if (['SoundFontPlayerPlugin', 'SFZNotePlayerPlugin'].includes(this.wasmInstances.get(pluginId)?.type)) {
            this.sfzRuntimeRevision = (this.sfzRuntimeRevision ?? 0) + 1;
        }
        this.midiScheduler?.instances.delete(pluginId);
        this.midiScheduler?.stagedInstances.delete(pluginId);
        this.dspPipelineReady = false;
        const entry = this.wasmInstances.get(pluginId);
        if (!entry) return;
        this.stopSfzSampleStream(pluginId, entry);
        if (this.dspBinding) this.dspBinding.destroyInstance(entry.id);
        this.soundFontMidiMeteringEntries.delete(entry);
        this.wasmInstances.delete(pluginId);
        // A replacement no longer needs a dry ramp once its processing instance is gone.
        for (const deferred of this.dspDeferredAssetStages.values()) {
            if (deferred.pluginId !== pluginId) continue;
            this.commitDspAssetCandidate(pluginId, deferred.slot, deferred.candidate);
        }
    }

    postDspRuntimeEvent(plugin, entry, force = false) {
        if (!plugin || !entry?.id || !this.dspBinding) return;
        const kind = DSP_RUNTIME_EVENT_KINDS.get(plugin.type);
        if (!kind) return;
        const state = this.dspBinding.instanceRuntimeEvent(entry.id, this.dspRuntimeEventScratch);
        if (!state) return;
        if (!force && entry.runtimeEventGeneration === state.generation) return;
        const cause = kind.causes[state.cause];
        if (!cause || state.generation < 0 || state.generation > 0xffffffff) return;
        entry.runtimeEventGeneration = state.generation;
        this.port.postMessage({
            type: kind.type,
            pluginId: plugin.id,
            pluginType: plugin.type,
            instanceEpoch: entry.instanceEpoch,
            generation: state.generation,
            latched: state.latched,
            cause
        });
    }

    pollDspRuntimeEvents(force = false) {
        for (const plugin of this.plugins) {
            const entry = this.wasmInstances.get(plugin.id);
            if (entry?.ready) {
                this.postDspRuntimeEvent(plugin, entry, force);
            }
        }
    }

    reconcileDspInstances() {
        if (!this.dspLive) return false;
        const currentIds = new Set(this.plugins.map(plugin => plugin.id));
        for (const pluginId of this.dspAssetCache.keys()) {
            if (!currentIds.has(pluginId)) {
                this.dspAssetCache.delete(pluginId);
                this.dspAssetStates.delete(pluginId);
                this.dspAssetStateRevisions.delete(pluginId);
                this.dspAssetStateReplayEpochs.delete(pluginId);
            }
        }
        for (const [key, deferred] of this.dspDeferredAssetStages) {
            if (!currentIds.has(deferred.pluginId)) this.dspDeferredAssetStages.delete(key);
        }
        try {
            for (const pluginId of this.wasmInstances.keys()) {
                if (!currentIds.has(pluginId)) this.destroyDspInstance(pluginId);
            }
        } catch (error) {
            this.failDspEngine('reconcile', error?.message || String(error));
            return false;
        }
        let reconciled = true;
        for (const plugin of this.plugins) {
            if (!this.reconcileDspPluginSafely(plugin)) reconciled = false;
            if (!this.dspLive) break;
        }
        return reconciled;
    }

    reconcileDspPluginSafely(plugin) {
        try {
            this.reconcileDspPlugin(plugin);
            return true;
        } catch (error) {
            this.dspPipelineReady = false;
            if (this.dspLive) {
                this.runtimeFallback(
                    plugin,
                    `reconcile failed: ${error?.message || String(error)}`,
                    'reconcile'
                );
            }
            return false;
        }
    }

    reconcileDspPlugin(plugin) {
        if (!plugin) return;
        const kernel = this.wasmKernels.get(plugin.type);
        const eligible = this.dspLive && this.dspEnabledTypes.has(plugin.type) &&
            !this.dspFailedTypes.has(plugin.type) && kernel &&
            !pluginExecutionUnsupportedReason(plugin, this.dspSampleRate, this.outputChannelCount);
        let entry = this.wasmInstances.get(plugin.id);
        if (!eligible) {
            if (entry) this.destroyDspInstance(plugin.id);
            return;
        }
        if (entry && entry.type !== plugin.type) {
            this.destroyDspInstance(plugin.id);
            entry = null;
        }
        const wasReady = entry?.ready === true;
        if (!entry) {
            const previousMemory = this.bufferPool.combined?.buffer;
            let id = 0;
            try {
                id = this.dspBinding.createInstance(plugin.type);
            } finally {
                const currentMemory = this.dspBinding.memory?.buffer;
                if (currentMemory && previousMemory !== currentMemory) {
                    this.adoptDspArena();
                }
            }
            if (!id) {
                if (requiresWasmExecution(plugin)) {
                    this.dspExecutionRuntimeFallbacks.add(plugin.id);
                }
                this.reportDspFailure(`instance:${plugin.id}`, `unable to create ${plugin.type}`);
                return;
            }
            this.dspInstanceEpoch = (this.dspInstanceEpoch + 1) >>> 0;
            entry = {
                id,
                type: plugin.type,
                ready: false,
                instanceEpoch: this.dspInstanceEpoch,
                runtimeEventGeneration: null
            };
            this.wasmInstances.set(plugin.id, entry);
            const tapStatus = this.dspBinding.instanceSetTap(id, plugin.id >>> 0);
            if (tapStatus !== 0) {
                this.reportDspFailure(`instance:${plugin.id}`, `tap binding returned ${tapStatus}`);
            }
            this.postDspRuntimeEvent(plugin, entry, true);
        }

        if (plugin.wasmParams instanceof Float32Array && (plugin.wasmParamsHash >>> 0) === kernel.paramsHash) {
            let wasmParams = FIR_CONVOLVER_PLUGIN_TYPES.has(plugin.type) &&
                this.dspDeferredAssetStages.has(`${plugin.id}:0`)
                ? this.firReplacementDryParams(plugin.wasmParams)
                : plugin.wasmParams;
            if (plugin.type === 'TonalBalanceEQPlugin') {
                // measurementPaused is the final host-owned field; keep saved parameters intact.
                const paused = this.frequencyPreview.targetGain > 0 ? 1 : 0;
                if (wasmParams[wasmParams.length - 1] !== paused) {
                    wasmParams = wasmParams.slice();
                    wasmParams[wasmParams.length - 1] = paused;
                }
            }
            const previousMemory = this.bufferPool.combined?.buffer;
            let numericStatus;
            try {
                numericStatus = this.dspBinding.instanceSetParams(
                    entry.id,
                    wasmParams,
                    plugin.wasmParamsHash >>> 0
                );
            } finally {
                // Resizable parameters may grow WASM memory and detach the adopted arena.
                const currentMemory = this.dspBinding.memory?.buffer;
                if (currentMemory && previousMemory !== currentMemory) this.adoptDspArena();
            }
            let byteStatus = 0;
            if (numericStatus === 0 && kernel.byteCapacity > 0) {
                if (!(plugin.wasmParamBytes instanceof Uint8Array) ||
                    plugin.wasmParamBytes.byteLength > kernel.byteCapacity) {
                    byteStatus = ET_DSP_ERR_ARGS;
                } else {
                    byteStatus = this.dspBinding.instanceSetParamBytes(
                        entry.id,
                        plugin.wasmParamBytes,
                        plugin.wasmParamsHash >>> 0
                    );
                }
            }
            entry.ready = numericStatus === 0 && byteStatus === 0;
            if (requiresWasmExecution(plugin)) {
                if (entry.ready) {
                    this.dspExecutionRuntimeFallbacks.delete(plugin.id);
                } else {
                    this.dspExecutionRuntimeFallbacks.add(plugin.id);
                }
            }
            if (numericStatus !== 0) {
                this.reportDspFailure(
                    `instance:${plugin.id}`,
                    `set_params returned ${numericStatus}`
                );
            } else if (byteStatus !== 0) {
                this.reportDspFailure(
                    `instance:${plugin.id}`,
                    `set_param_bytes returned ${byteStatus}`
                );
            }
        } else {
            entry.ready = false;
        }
        if (!wasReady && entry.ready) this.restageDspAssets(plugin.id);
        if (['SoundFontPlayerPlugin', 'SFZNotePlayerPlugin'].includes(plugin.type) && !entry.sfzIdentityPosted) {
            entry.sfzIdentityPosted = true;
            this.port.postMessage({ type: 'sfzRuntimeIdentity', pluginId: plugin.id, instanceId: entry.id,
                instanceEpoch: entry.instanceEpoch ?? 0,
                token: this.dspAssetCache.get(plugin.id)?.get(0)?.operationRevision ?? 0 });
        }
        if (plugin.type === 'SoundFontPlayerPlugin' && entry.ready) {
            const previous = this.midiScheduler.instances.get(plugin.id);
            if (!previous || previous.instanceId !== entry.id) {
                this.dspBinding.instanceSetSeed?.(entry.id, 0x4d494449, 1);
                this.midiScheduler.register(plugin.id, entry.id);
            }
        }
    }

    normalizeAssetOperationRevision(value) {
        return Number.isSafeInteger(value) && value > 0 ? value : null;
    }

    normalizeAssetReplayEpoch(value) {
        return Number.isSafeInteger(value) && value > 0 ? value : null;
    }

    postAssetState(
        pluginId,
        slot,
        state,
        operationRevision = null,
        force = false,
        replayEpoch = null
    ) {
        operationRevision = this.normalizeAssetOperationRevision(operationRevision);
        replayEpoch = this.normalizeAssetReplayEpoch(replayEpoch);
        let states = this.dspAssetStates.get(pluginId);
        if (!states) {
            states = new Map();
            this.dspAssetStates.set(pluginId, states);
        }
        let revisions = this.dspAssetStateRevisions.get(pluginId);
        if (!revisions) {
            revisions = new Map();
            this.dspAssetStateRevisions.set(pluginId, revisions);
        }
        let replayEpochs = this.dspAssetStateReplayEpochs.get(pluginId);
        if (!replayEpochs) {
            replayEpochs = new Map();
            this.dspAssetStateReplayEpochs.set(pluginId, replayEpochs);
        }
        if (!force && states.get(slot) === state && revisions.has(slot) &&
            revisions.get(slot) === operationRevision && replayEpochs.has(slot) &&
            replayEpochs.get(slot) === replayEpoch) return false;
        states.set(slot, state);
        revisions.set(slot, operationRevision);
        replayEpochs.set(slot, replayEpoch);
        this.port.postMessage({
            type: 'assetState',
            pluginId,
            slot,
            state,
            ...(operationRevision !== null && { operationRevision }),
            ...(replayEpoch !== null && { replayEpoch })
        });
        return true;
    }

    postAssetLoadRejected(
        pluginId,
        slot,
        reason,
        operationRevision = null,
        retention = {},
        replayEpoch = null
    ) {
        operationRevision = this.normalizeAssetOperationRevision(operationRevision);
        replayEpoch = this.normalizeAssetReplayEpoch(replayEpoch);
        const retainedOperationRevision = this.normalizeAssetOperationRevision(
            retention.retainedOperationRevision
        );
        const retainedReplayEpoch = this.normalizeAssetReplayEpoch(
            retention.retainedReplayEpoch
        );
        const retainedAssetState = Number.isInteger(retention.retainedAssetState)
            ? retention.retainedAssetState >>> 0
            : 0;
        const retainedStatus = retainedAssetState & 0xff;
        const residentRetained = retention.residentRetained === true &&
            retainedOperationRevision !== null && retainedStatus >= 1 && retainedStatus <= 3;
        const replayFailure = retention.replayFailure === true;
        this.port.postMessage({
            type: 'assetLoadRejected',
            pluginId,
            slot,
            reason,
            residentRetained,
            replayFailure,
            ...(residentRetained && { retainedOperationRevision }),
            ...(residentRetained && { retainedAssetState }),
            ...(residentRetained && retainedReplayEpoch !== null && { retainedReplayEpoch }),
            ...(operationRevision !== null && { operationRevision }),
            ...(replayEpoch !== null && { replayEpoch })
        });
    }

    pruneDspAssetSlot(pluginId, slot) {
        this.dspDeferredAssetStages.delete(`${pluginId}:${slot}`);
        const slots = this.dspAssetCache.get(pluginId);
        slots?.delete(slot);
        if (slots?.size === 0) this.dspAssetCache.delete(pluginId);
        const states = this.dspAssetStates.get(pluginId);
        states?.delete(slot);
        if (states?.size === 0) this.dspAssetStates.delete(pluginId);
        const revisions = this.dspAssetStateRevisions.get(pluginId);
        revisions?.delete(slot);
        if (revisions?.size === 0) this.dspAssetStateRevisions.delete(pluginId);
        const replayEpochs = this.dspAssetStateReplayEpochs.get(pluginId);
        replayEpochs?.delete(slot);
        if (replayEpochs?.size === 0) this.dspAssetStateReplayEpochs.delete(pluginId);
    }

    rejectDspAssetCandidate(
        pluginId,
        slot,
        reason,
        operationRevision,
        previousDescriptor = null,
        replayFailure = false,
        nativeAttempted = false,
        replayEpoch = null
    ) {
        const retainedOperationRevision = this.normalizeAssetOperationRevision(
            previousDescriptor?.operationRevision
        );
        const retainedReplayEpoch = this.normalizeAssetReplayEpoch(previousDescriptor?.replayEpoch);
        const previousState = this.dspAssetStates.get(pluginId)?.get(slot) ?? 0;
        const previousStateRevision = this.dspAssetStateRevisions.get(pluginId)?.get(slot);
        const entry = this.wasmInstances.get(pluginId);
        let nativeState = 0;
        if (entry && this.dspLive && this.dspBinding) {
            nativeState = this.dspBinding.instanceAssetState(entry.id, slot) >>> 0;
        }
        const metadataMatches = previousDescriptor !== null && retainedOperationRevision !== null &&
            previousStateRevision === retainedOperationRevision;
        const retainedAssetState = !replayFailure && metadataMatches
            ? (entry && this.dspLive && this.dspBinding
                ? nativeState
                : (!nativeAttempted ? 1 : 0))
            : 0;
        const retainedStatus = retainedAssetState & 0xff;
        const previousStatus = previousState & 0xff;
        const residentRetained = retainedStatus >= 1 && retainedStatus <= 3 &&
            (Boolean(entry) || previousStatus >= 1 && previousStatus <= 3);
        if (residentRetained) {
            this.dspAssetStates.get(pluginId)?.set(slot, retainedAssetState);
            this.dspAssetStateRevisions.get(pluginId)?.set(slot, retainedOperationRevision);
        } else {
            this.pruneDspAssetSlot(pluginId, slot);
        }
        this.postAssetLoadRejected(pluginId, slot, reason, operationRevision, {
            residentRetained,
            retainedOperationRevision,
            retainedAssetState,
            retainedReplayEpoch,
            replayFailure
        }, replayEpoch);
        this.releaseAssetHold(pluginId);
    }

    dspAssetFootprintBytes(excludedPluginId = null, excludedSlot = null, sfzOnly = null) {
        let total = 0;
        const included = pluginId => sfzOnly === null ||
            (['SFZNotePlayerPlugin', 'SoundFontPlayerPlugin'].includes(this.plugins.find(plugin => plugin.id === pluginId)?.type)) === sfzOnly;
        for (const [pluginId, slots] of this.dspAssetCache) {
            if (!included(pluginId)) continue;
            for (const [slot, asset] of slots) {
                if (pluginId === excludedPluginId && slot === excludedSlot) continue;
                const deferred = this.dspDeferredAssetStages.get(`${pluginId}:${slot}`);
                total += deferred?.candidate?.footprintBytes ?? asset.footprintBytes;
            }
        }
        for (const deferred of this.dspDeferredAssetStages.values()) {
            if (!included(deferred.pluginId)) continue;
            if (deferred.pluginId === excludedPluginId && deferred.slot === excludedSlot) continue;
            if (this.dspAssetCache.get(deferred.pluginId)?.has(deferred.slot)) continue;
            total += deferred.candidate.footprintBytes;
        }
        return total;
    }

    setPluginAsset(data) {
        const pluginId = data?.pluginId;
        const slot = data?.slot >>> 0;
        const payload = data?.payload;
        const operationRevision = this.normalizeAssetOperationRevision(data?.operationRevision);
        const replayEpoch = this.normalizeAssetReplayEpoch(data?.replayEpoch);
        const invalidRevision = data?.operationRevision !== undefined && operationRevision === null;
        const invalidReplayEpoch = data?.replayEpoch !== undefined && replayEpoch === null;
        const previousDescriptor = Number.isInteger(pluginId)
            ? this.dspAssetCache.get(pluginId)?.get(slot) || null
            : null;
        if (!Number.isInteger(pluginId) || !(payload instanceof ArrayBuffer) || payload.byteLength < 32) {
            console.warn('[dsp-wasm] Ignored an invalid plugin asset payload.');
            if (Number.isInteger(pluginId)) {
                this.rejectDspAssetCandidate(
                    pluginId, slot, 'invalid-asset', operationRevision, previousDescriptor,
                    replayEpoch !== null, false, replayEpoch
                );
            }
            return;
        }
        const header = new DataView(payload);
        const channels = header.getUint32(4, true);
        const frames = header.getUint32(8, true);
        const topology = header.getUint32(16, true);
        const pathCount = data.pathCount >>> 0;
        const processingChannels = data.processingChannels >>> 0;
        const footprintBytes = data.footprintBytes;
        const pathBytes = topology === 4 ? pathCount * 12 : 0;
        const expectedBytes = 32 + pathBytes + channels * frames * 4;
        if (header.getUint32(0, true) !== 0x31415445 || channels === 0 || channels > ET_DSP_MAX_CHANNELS ||
            frames === 0 || topology > 4 || expectedBytes !== payload.byteLength ||
            processingChannels === 0 || processingChannels > ET_DSP_MAX_CHANNELS ||
            !Number.isSafeInteger(footprintBytes) || footprintBytes < payload.byteLength ||
            invalidRevision || invalidReplayEpoch) {
            console.warn('[dsp-wasm] Rejected a malformed plugin asset payload.');
            this.rejectDspAssetCandidate(
                pluginId, slot, 'invalid-asset', operationRevision, previousDescriptor,
                replayEpoch !== null, false, replayEpoch
            );
            return;
        }
        const sfz = ['SFZNotePlayerPlugin', 'SoundFontPlayerPlugin'].includes(this.plugins.find(plugin => plugin.id === pluginId)?.type);
        const aggregateFootprint = this.dspAssetFootprintBytes(pluginId, slot, sfz) + footprintBytes;
        const aggregateBudget = sfz ? ET_DSP_SFZ_ASSET_AGGREGATE_BUDGET_BYTES :
            ET_DSP_ASSET_AGGREGATE_BUDGET_BYTES;
        if (aggregateFootprint > aggregateBudget) {
            console.warn('[dsp-wasm] Plugin asset load exceeds the module asset budget.');
            this.rejectDspAssetCandidate(
                pluginId, slot, 'module-budget', operationRevision, previousDescriptor,
                replayEpoch !== null, false, replayEpoch
            );
            return;
        }
        const candidate = {
            payload: new Uint8Array(payload),
            beginInfo: {
                channels,
                frames,
                topology,
                headBlock: data.headBlock >>> 0,
                rateDivider: data.rateDivider >>> 0,
                pathCount,
                inputCount: data.inputCount >>> 0,
                processingChannels,
                ...(data.preparationContext && { preparationContext: data.preparationContext }),
                footprintBytes
            },
            formatTag: data.formatTag >>> 0,
            footprintBytes,
            operationRevision,
            replayEpoch
        };
        if (this.shouldDeferDspAssetStage(pluginId, slot, candidate, previousDescriptor)) {
            if (!this.requestFirReplacementDry(pluginId)) {
                this.rejectDspAssetCandidate(
                    pluginId, slot, 'transition', operationRevision, previousDescriptor,
                    false, false, replayEpoch
                );
                return;
            }
            this.dspDeferredAssetStages.set(`${pluginId}:${slot}`, {
                pluginId,
                slot,
                candidate
            });
            if (this.isDspAssetWakeEligible(pluginId)) {
                this.audioLevelMonitoring.isSleepMode = false;
                this.powerPolicy.pendingConfigWake = true;
            }
            return;
        }
        this.commitDspAssetCandidate(pluginId, slot, candidate);
    }

    shouldDeferDspAssetStage(pluginId, slot, candidate, previousDescriptor) {
        if (candidate.replayEpoch !== null || !previousDescriptor) return false;
        const entry = this.wasmInstances.get(pluginId);
        if (!entry?.ready || !this.dspLive || !this.dspBinding) return false;
        const plugin = this.plugins.find(entry => entry.id === pluginId);
        if (!FIR_CONVOLVER_PLUGIN_TYPES.has(plugin?.type)) return false;
        const previousState = this.dspAssetStates.get(pluginId)?.get(slot) ?? 0;
        const previousRevision = this.dspAssetStateRevisions.get(pluginId)?.get(slot);
        return (previousState & 0xff) === 3 &&
            previousRevision === previousDescriptor.operationRevision &&
            (this.dspBinding.instanceAssetState(entry.id, slot) & 0xff) === 3;
    }

    firReplacementDryParams(params) {
        if (!(params instanceof Float32Array) || params.length < 1) return null;
        const dryParams = params.slice();
        dryParams[0] = ET_DSP_FIR_REPLACEMENT_DRY_MODE;
        return dryParams;
    }

    requestFirReplacementDry(pluginId) {
        const plugin = this.plugins.find(entry => entry.id === pluginId);
        const entry = this.wasmInstances.get(pluginId);
        const dryParams = this.firReplacementDryParams(plugin?.wasmParams);
        if (!FIR_CONVOLVER_PLUGIN_TYPES.has(plugin?.type) ||
            !entry || !this.dspLive || !this.dspBinding ||
            !dryParams) return false;
        return this.dspBinding.instanceSetParams(
            entry.id,
            dryParams,
            plugin.wasmParamsHash >>> 0
        ) === 0;
    }

    restoreFirParams(pluginId) {
        const plugin = this.plugins.find(entry => entry.id === pluginId);
        const entry = this.wasmInstances.get(pluginId);
        if (!FIR_CONVOLVER_PLUGIN_TYPES.has(plugin?.type) ||
            !entry || !this.dspLive || !this.dspBinding ||
            !(plugin.wasmParams instanceof Float32Array)) return;
        this.dspBinding.instanceSetParams(
            entry.id,
            plugin.wasmParams,
            plugin.wasmParamsHash >>> 0
        );
    }

    commitDspAssetCandidate(pluginId, slot, candidate) {
        const wasDeferred = this.dspDeferredAssetStages.delete(`${pluginId}:${slot}`);
        try {
            const stageResult = this.stageDspAsset(pluginId, slot, candidate);
            if (stageResult === false) return;
            let slots = this.dspAssetCache.get(pluginId);
            if (!slots) {
                slots = new Map();
                this.dspAssetCache.set(pluginId, slots);
            }
            slots.set(slot, candidate);
            if (stageResult === null) {
                this.postAssetState(
                    pluginId,
                    slot,
                    1,
                    candidate.operationRevision,
                    true,
                    candidate.replayEpoch
                );
            }
            if (this.isDspAssetWakeEligible(pluginId)) {
                this.audioLevelMonitoring.isSleepMode = false;
                this.powerPolicy.pendingConfigWake = true;
            }
            return true;
        } finally {
            if (wasDeferred) this.restoreFirParams(pluginId);
        }
    }

    flushDeferredDspAssetStages() {
        for (const deferred of this.dspDeferredAssetStages.values()) {
            const entry = this.wasmInstances.get(deferred.pluginId);
            if (entry?.ready && this.dspLive && this.dspBinding &&
                (this.dspBinding.instanceAssetState(entry.id, deferred.slot) &
                    ET_DSP_FIR_REPLACEMENT_DRY_READY) === 0) continue;
            this.commitDspAssetCandidate(deferred.pluginId, deferred.slot, deferred.candidate);
        }
    }

    stageDspAsset(pluginId, slot, candidate = null) {
        const replayFailure = candidate === null || candidate?.replayEpoch !== null;
        const previousDescriptor = this.dspAssetCache.get(pluginId)?.get(slot) || null;
        const cached = candidate || this.dspAssetCache.get(pluginId)?.get(slot);
        const entry = this.wasmInstances.get(pluginId);
        if (!cached || !entry || !this.dspLive || !this.dspBinding) {
            return cached ? null : false;
        }
        const previousMemory = this.bufferPool.combined?.buffer;
        let status;
        try {
            status = this.dspBinding.instanceSetAsset(
                entry.id,
                slot,
                cached.payload,
                cached.beginInfo,
                cached.formatTag
            );
        } finally {
            if (this.dspBinding.memory?.buffer !== previousMemory) this.adoptDspArena();
        }
        if (status !== 0) {
            console.warn(`[dsp-wasm] Asset staging failed for plugin ${pluginId}, slot ${slot}.`);
            this.rejectDspAssetCandidate(
                pluginId,
                slot,
                'capacity',
                cached.operationRevision,
                previousDescriptor,
                replayFailure,
                true,
                cached.replayEpoch
            );
            this.refreshDspPipelineForLatencyChange();
            return false;
        }
        if (slot === 0) {
            this.stopSfzSampleStream(pluginId, entry);
            const header = cached.payload.byteLength >= 96
                ? new DataView(cached.payload.buffer, cached.payload.byteOffset + 32, 64) : null;
            const version = header?.getUint32(4, true);
            if (header?.getUint32(0, true) === 0x53465a && (version === 8 || version === 9 || version === 10) && (header.getUint32(60, true) & (version === 10 ? 2 : 1))) {
                const generation = this.sfzSampleStreamGeneration = (this.sfzSampleStreamGeneration || 0) + 1;
                const configured = this.dspBinding.configureSfzSampleStream?.(entry.id, generation);
                if (this.dspBinding.memory?.buffer !== previousMemory) this.adoptDspArena();
                if (configured !== 0) {
                    this.dspBinding.instanceAssetAbort(entry.id, slot);
                    this.rejectDspAssetCandidate(pluginId, slot, 'capacity', cached.operationRevision,
                        previousDescriptor, replayFailure, true, cached.replayEpoch);
                    return false;
                }
                entry.sfzSampleStream = { generation, operationRevision: cached.operationRevision, replayEpoch: cached.replayEpoch };
                this.sfzNextPollFrame = 0;
                this.port.postMessage({ type: 'sfzStreamReady', pluginId, ...entry.sfzSampleStream });
            }
        }
        this.postAssetState(pluginId, slot,
            this.dspBinding.instanceAssetState(entry.id, slot), cached.operationRevision, true,
            cached.replayEpoch);
        this.refreshDspPipelineForLatencyChange();
        return true;
    }

    restageDspAssets(pluginId) {
        const slots = this.dspAssetCache.get(pluginId);
        if (!slots) return;
        for (const slot of slots.keys()) this.stageDspAsset(pluginId, slot);
    }

    clearPluginAsset(data) {
        const pluginId = data?.pluginId;
        const slot = data?.slot >>> 0;
        const operationRevision = this.normalizeAssetOperationRevision(data?.operationRevision);
        const replayEpoch = this.normalizeAssetReplayEpoch(data?.replayEpoch);
        if (!Number.isInteger(pluginId) ||
            (data?.operationRevision !== undefined && operationRevision === null) ||
            (data?.replayEpoch !== undefined && replayEpoch === null)) {
            return;
        }
        this.releaseAssetHold(pluginId);
        const deferredKey = `${pluginId}:${slot}`;
        const replacementDeferred = this.dspDeferredAssetStages.delete(deferredKey);
        if (replacementDeferred) this.restoreFirParams(pluginId);
        const slots = this.dspAssetCache.get(pluginId);
        slots?.delete(slot);
        if (slots?.size === 0) this.dspAssetCache.delete(pluginId);
        const entry = this.wasmInstances.get(pluginId);
        if (slot === 0) this.stopSfzSampleStream(pluginId, entry);
        if (entry && this.dspBinding) this.dspBinding.instanceAssetAbort(entry.id, slot);
        this.postAssetState(pluginId, slot, 0, operationRevision, false, replayEpoch);
        this.refreshDspPipelineForLatencyChange();
    }

    stopSfzSampleStream(pluginId, entry) {
        if (!entry?.sfzSampleStream) return;
        entry.sfzSampleStream.supplyPort?.postMessage({ type: 'sfzStreamStop' });
        entry.sfzSampleStream.supplyPort?.close();
        this.port.postMessage({ type: 'sfzStreamStop', pluginId, generation: entry.sfzSampleStream.generation });
        entry.sfzSampleStream = null;
    }

    reportSfzScriptFailure(pluginId, entry, assetState) {
        if (!entry || (assetState & 255) !== 4) return false;
        const plugin = this.plugins.find(item => item.id === pluginId);
        if ((plugin?.type !== 'SoundFontPlayerPlugin' && plugin?.type !== 'SFZNotePlayerPlugin') ||
            !(this.dspBinding.instanceMidiState?.(entry.id) & 8)) return false;
        const cached = this.dspAssetCache.get(pluginId)?.get(0);
        if (!cached) return false;
        const scheduler = this.midiScheduler;
        const state = scheduler?.instances.get(pluginId);
        const wasPlaying = plugin.type === 'SoundFontPlayerPlugin' &&
            (state?.enabled === true || state?.failed === true) && (scheduler.playing || scheduler.preparing);
        if (plugin.type === 'SoundFontPlayerPlugin') {
            plugin.runtimeAssetErrorRevision = cached.operationRevision;
            scheduler?.retireFailedInstance(pluginId);
        }
        const changed = this.postAssetState(pluginId, 0, assetState,
            cached.operationRevision, false, cached.replayEpoch);
        this.stopSfzSampleStream(pluginId, entry);
        // Terminal diagnostics must reach Console even while UI telemetry is idle.
        if (changed) {
            this.pumpDspTelemetry(0, true);
            // Only the owner knows whether another current worklet is healthy.
            // Retire this instrument while leaving the common song clock alone.
            if (wasPlaying) this.port.postMessage({ type: 'midiTransportError', generation: scheduler.generation,
                detail: 'Instrument playback stopped', pluginId,
                operationRevision: cached.operationRevision, replayEpoch: cached.replayEpoch ?? null });
        }
        return changed;
    }

    isSfzInstrumentJoinReady(plugin, entry) {
        const stream = entry.sfzSampleStream;
        if (!stream) return true;
        const forecast = stream.forecast, snapshot = stream.readiness;
        if (forecast?.pressure && forecast.generation === this.midiScheduler?.generation &&
            forecast.timeline === this.midiScheduler?.timeline && forecast.speed === this.midiScheduler?.speed &&
            forecast.channel === (plugin.parameters?.mco ?? 0)) return true;
        if (!forecast?.ready || !snapshot || snapshot.pendingPages || snapshot.generation !== forecast.nativeGeneration ||
            forecast.channel !== (plugin.parameters?.mco ?? 0)) return false;
        if (plugin.type === 'SFZNotePlayerPlugin') return forecast.freeze === entry.sfzRuntimeFrozen;
        return forecast.generation === this.midiScheduler?.generation && forecast.timeline === this.midiScheduler?.timeline &&
            forecast.speed === this.midiScheduler?.speed && (snapshot.scope !== 1 || snapshot.readyAheadFrames > 0);
    }

    // CONTROL owns exact native admission. Event offsets use the same processed
    // output sample axis as delivery; neither horizon nor refill follows wall time.
    advanceSfzSampleForecast(pluginId, entry) {
        const plugin = this.plugins.find(item => item.id === pluginId), scheduler = this.midiScheduler;
        if (!plugin || plugin.enabled === false || this.masterBypass || !entry.sfzSampleStream ||
            plugin.type !== 'SoundFontPlayerPlugin' && plugin.type !== 'SFZNotePlayerPlugin') return;
        const note = plugin.type === 'SFZNotePlayerPlugin', input = scheduler?.input?.enabled === true;
        // A keyboard preview plays keys outside the song, like live input.
        const preview = (plugin.parameters?.pm ?? -1) >= 0;
        const known = !note && !input && !preview && !!scheduler?.timeline && !!scheduler.generation && (scheduler.preparing || scheduler.playing);
        const nativeGeneration = this.dspBinding.instanceMidiClock(entry.id, this.sfzClockScratch).generation;
        const generation = scheduler?.generation ?? 0;
        const timeline = scheduler?.timeline ?? null, speed = scheduler?.speed ?? 1;
        const stream = entry.sfzSampleStream, rate = this.dspSampleRate || globalThis.sampleRate, frame = this.currentFrame;
        const scope = known ? 1 : 2;
        // One readiness object per stream; `snapshot` is read only before any refetch.
        const readiness = stream.readinessScratch ??= {};
        const snapshot = stream.readiness = this.dspBinding.instanceStreamReadiness(entry.id, readiness);
        let forecast = stream.forecast;
        const goal = stream.forecastGoal, channel = plugin.parameters?.mco ?? 0;
        const changedGoal = !goal || goal.generation !== generation || goal.nativeGeneration !== nativeGeneration ||
            goal.timeline !== timeline || goal.scope !== scope || goal.speed !== speed ||
            goal.channel !== channel || note && goal.freeze !== entry.sfzRuntimeFrozen;
        if (changedGoal) {
            stream.forecastGoal = { generation, nativeGeneration, timeline, scope, speed, channel, freeze: entry.sfzRuntimeFrozen };
            stream.limited = false;
        }
        const changed = changedGoal || !forecast || forecast.ready && snapshot.scope !== forecast.nativeScope;
        // Refill while half the window remains ready: each refill still loads a long contiguous
        // span per sample (few seeks), and slow storage gets that half to deliver it in time.
        const refill = forecast?.ready && (forecast.nativeScope === 1
            ? snapshot.readyAheadFrames <= Math.ceil(forecast.windowFrames / 2) : !!(this.dspBinding.instanceMidiState(entry.id) & 7) && frame >= forecast.refreshFrame);
        if (changed || refill || forecast?.pressure && frame >= forecast.retryFrame) {
            const delay = this.dspLatencyPlan?.tapPositions?.[pluginId]?.input ?? 0;
            const position = known ? scheduler.currentPosition(frame, delay) : 0;
            const state = scheduler?.instances.get(pluginId);
            // Until the instance syncs to this generation, its cursor may index the previous timeline.
            const cursor = known && state?.enabled && state.generation === generation ? state.cursor : 0;
            forecast = stream.forecast = { generation, nativeGeneration, timeline, speed, scope,
                channel: plugin.parameters?.mco ?? 0, freeze: entry.sfzRuntimeFrozen,
                position, frame, delay, initialCursor: cursor, cursor, windowIndex: 0,
                windowFrames: Math.ceil(rate * 1.5), horizon: position + 1.5 * speed,
                reset: true, scanned: !known, ready: false, pressure: false,
                // Prefetch copies events synchronously, so one pool serves every forecast.
                events: stream.forecastEvents ??= Array.from({ length: 256 }, () => ({ offsetFrames: 0, status: 0,
                    data1: 0, data2: 0, noteId: 0, flags: 0, renderFrame: 0 })) };
        }
        if (forecast.ready || forecast.pressure) return;
        const pressure = () => {
            const windows = [Math.ceil(rate * 1.5), Math.ceil(rate), Math.ceil(rate * .25)];
            if (++forecast.windowIndex < windows.length) {
                forecast.windowFrames = windows[forecast.windowIndex];
                forecast.horizon = forecast.position + forecast.windowFrames / rate * speed;
                forecast.cursor = forecast.initialCursor; forecast.reset = true; forecast.scanned = !known;
            } else {
                stream.limited = true;
                forecast.pressure = true; forecast.retryFrame = frame + Math.ceil(rate * .5);
            }
        };
        const stale = result => {
            if (result !== -2) return false;
            stream.readiness = this.dspBinding.instanceStreamReadiness(entry.id, readiness);
            if (stream.readiness.scope !== 0 &&
                this.dspBinding.instanceMidiClock(entry.id, this.sfzClockScratch).generation === nativeGeneration) return false;
            stream.forecast = null;
            return true;
        };
        const commit = () => {
            const result = this.dspBinding.prefetchSfzSampleStream(entry.id, forecast.events, nativeGeneration, forecast.windowFrames, 6, 0);
            if (result === -3) { pressure(); return; }
            if (result === 1 || stale(result)) return;
            if (result !== 0) throw new Error('Sample forecast could not be committed');
            stream.readiness = this.dspBinding.instanceStreamReadiness(entry.id, readiness);
            forecast.nativeScope = stream.readiness.scope;
            forecast.ready = forecast.nativeScope !== 0 && stream.readiness.pendingPages === 0 &&
                (forecast.nativeScope !== 1 || stream.readiness.readyAheadFrames > 0);
            // Expired coverage can discard a candidate without changing its goal's admission result.
            if (forecast.windowIndex > 0) stream.limited = true;
            else if (forecast.ready) stream.limited = false;
            forecast.refreshFrame = frame + Math.ceil(rate * .5);
            if (!forecast.ready) stream.forecast = null;
        };
        if (forecast.scanned && !forecast.reset) { commit(); return; }
        const events = known ? timeline.events : this.sfzNoEvents;
        let count = 0, cursor = forecast.cursor, visited = 0;
        while (cursor < events.length && events[cursor].seconds < forecast.horizon && visited++ < 256) {
            const event = events[cursor++];
            const kind = event.status & 0xf0;
            if (event.seconds < forecast.position && (kind === 0x80 || kind === 0x90)) continue;
            const target = forecast.events[count];
            target.status = event.status; target.data1 = event.data1; target.data2 = event.data2 ?? 0;
            target.flags = event.systemReset ? MIDI_SYSTEM_RESET : event.drumMode ? MIDI_DRUM_MODE : 0; target.noteId = event.systemReset || 0;
            target.offsetFrames = known ? Math.max(0, scheduler.playing
                ? scheduler.anchorFrame + Math.round((event.seconds - scheduler.position) * rate / speed) + forecast.delay - forecast.frame
                : Math.round((event.seconds - forecast.position) * rate / speed)) : 0;
            if (target.offsetFrames >= forecast.windowFrames) { cursor--; forecast.scanned = true; break; }
            count++;
        }
        const flags = forecast.reset ? scope === 2 ? 13 : 5 : 4;
        const result = this.dspBinding.prefetchSfzSampleStream(entry.id, forecast.events, nativeGeneration, forecast.windowFrames, flags, count);
        if (result === -3) { pressure(); return; }
        if (stale(result)) return;
        if (result !== 0) throw new Error('Sample forecast could not be admitted');
        forecast.cursor = cursor; forecast.reset = false;
        forecast.scanned ||= !known || cursor === events.length || events[cursor].seconds >= forecast.horizon;
        if (forecast.scanned) commit();
    }

    handleSfzSampleStreamControl(data, replyPort = this.port) {
        const entry = this.wasmInstances.get(data.pluginId), stream = entry?.sfzSampleStream;
        const current = stream && stream.generation === data.generation &&
            (!replyPort || replyPort === this.port || stream.supplyPort === replyPort);
        if (current && data.type === 'sfzPollPages') {
            stream.pollPending = false;
            stream.nextPollFrame = this.currentFrame +
                Math.ceil((this.dspSampleRate || globalThis.sampleRate) * .01);
            if (stream.nextPollFrame < this.sfzNextPollFrame) this.sfzNextPollFrame = stream.nextPollFrame;
        }
        if (data.type === 'sfzStreamFailed') {
            if (current) this.clearPluginAsset({ pluginId: data.pluginId, slot: 0,
                operationRevision: stream.operationRevision,
                ...(stream.replayEpoch !== null && stream.replayEpoch !== undefined && { replayEpoch: stream.replayEpoch }) });
            return;
        }
        let ok = false, requests = SFZ_NO_PAGE_REQUESTS;
        try {
            if (current && this.dspLive && this.dspBinding) {
                const assetState = this.dspBinding.instanceAssetState(entry.id, 0);
                if ((assetState & 255) === 4 && (this.dspBinding.instanceMidiState?.(entry.id) & 8)) {
                    this.reportSfzScriptFailure(data.pluginId, entry, assetState);
                } else if (data.type === 'sfzPublishPage') {
                    const previousMemory = this.dspBinding.memory?.buffer;
                    ok = data.operationRevision === stream.operationRevision && data.replayEpoch === stream.replayEpoch &&
                        data.page?.generation === stream.generation && this.dspBinding.publishSfzSamplePage(entry.id, data.page) === 0;
                    if (this.dspBinding.memory?.buffer !== previousMemory) this.adoptDspArena();
                } else {
                    // The host polls again only after acknowledging every page
                    // returned by its previous poll, so each take is consumed once.
                    // Advance the forecast even while pages are owed: on slow storage
                    // the queue never drains, and a stalled forecast would leave
                    // every voice on seek-bound single-page reads.
                    requests = this.dspBinding.takeSfzSampleRequests(entry.id);
                    this.advanceSfzSampleForecast(data.pluginId, entry);
                    const forecastRequests = this.dspBinding.takeSfzSampleRequests(entry.id);
                    if (forecastRequests.length) requests = requests.length ? requests.concat(forecastRequests) : forecastRequests;
                    ok = true;
                }
            }
        } catch (error) { console.error('SFZ sample control failed:', error); }
        if (current && this.dspBinding && this.currentFrame >= (stream.nextStatusFrame ?? 0)) {
            const readiness = stream.readiness = this.dspBinding.instanceStreamReadiness(entry.id, stream.readinessScratch ??= {});
            stream.nextStatusFrame = this.currentFrame + Math.ceil((this.dspSampleRate || globalThis.sampleRate) / 30);
            this.port.postMessage({ type: 'sfzStreamReadiness', pluginId: data.pluginId,
                generation: stream.generation, operationRevision: stream.operationRevision, replayEpoch: stream.replayEpoch,
                readiness, limited: stream.limited === true });
        }
        const reply = { type: data.type === 'sfzPublishPage' ? 'sfzStreamPagesPublished' : 'sfzStreamRequests',
            requestId: data.requestId, ok };
        if (data.type === 'sfzPollPages') reply.requests = requests;
        replyPort.postMessage(reply);
    }

    notifySfzSampleStreamPolls(frame) {
        if (!this.dspLive || frame < this.sfzNextPollFrame) return;
        let next = Infinity;
        for (const [pluginId, entry] of this.wasmInstances) {
            const stream = entry.sfzSampleStream;
            if (!stream || stream.pollPending) continue;
            const due = stream.nextPollFrame ?? 0;
            if (frame < due) { if (due < next) next = due; continue; }
            stream.pollPending = true;
            (stream.supplyPort || this.port).postMessage({ type: 'sfzStreamPollNeeded', pluginId, generation: stream.generation });
        }
        // A poll acknowledgement or a new stream lowers this again.
        this.sfzNextPollFrame = next;
    }

    isDspAssetWakeEligible(pluginId) {
        if (this.masterBypass) return false;
        let sectionEnabled = true;
        for (const plugin of this.plugins) {
            if (plugin.type === 'SectionPlugin') {
                sectionEnabled = Boolean(plugin.enabled);
            } else if (plugin.id === pluginId) {
                return Boolean(plugin.enabled) && sectionEnabled;
            }
        }
        return false;
    }

    pollDspAssetStates() {
        let preparing = false;
        let changed = false;
        if (this.dspLive && this.dspBinding) {
            for (const [pluginId, slots] of this.dspAssetCache) {
                const entry = this.wasmInstances.get(pluginId);
                if (!entry) continue;
                // The wake check walks the plugin list, so evaluate it only for a preparing slot.
                let wakeEligible;
                for (const [slot, cached] of slots) {
                    const state = this.dspBinding.instanceAssetState(entry.id, slot);
                    if (slot === 0 && this.reportSfzScriptFailure(pluginId, entry, state)) changed = true;
                    if (this.postAssetState(
                        pluginId,
                        slot,
                        state,
                        cached.operationRevision,
                        false,
                        cached.replayEpoch
                    )) changed = true;
                    if ((state & 0xff) === 2 && (wakeEligible ??= this.isDspAssetWakeEligible(pluginId))) preparing = true;
                }
            }
        }
        if (preparing) {
            this.audioLevelMonitoring.isSleepMode = false;
            this.powerPolicy.pendingConfigWake = true;
        }
        if (changed) this.refreshDspPipelineForLatencyChange();
        return preparing;
    }

    // Pure with respect to processor state: the adopter writes the statistics.
    // `budget` lets the per-quantum refresh reuse its maps.
    captureJsFallbackAdmissions(plugins, budget = { admissions: new Map(), costs: new Map() }) {
        const { admissions, costs } = budget;
        admissions.clear();
        costs.clear();
        const sampleRate = this.dspSampleRate || globalThis.sampleRate;
        let usedSampleChannels = 0;
        let intrinsicUsedSampleChannels = 0;
        let requiredSampleChannels = 0;
        let capacityExceeded = false;
        let intrinsicCapacityExceeded = false;
        let insideSection = false;
        let sectionEnabled = true;
        for (const plugin of plugins) {
            if (plugin.type === 'SectionPlugin') {
                insideSection = true;
                sectionEnabled = Boolean(plugin.enabled);
                continue;
            }
            if (this.isDisplayDspExecutionBypassed(plugin)) {
                admissions.set(plugin.id, true);
                costs.set(plugin.id, 0);
                continue;
            }
            const capacityLimit = jsFallbackCapacityLimit(plugin);
            if (capacityLimit === null) continue;
            const entry = this.dspLive ? this.wasmInstances.get(plugin.id) : null;
            if (!plugin.enabled || (insideSection && !sectionEnabled) || entry?.ready) {
                admissions.set(plugin.id, true);
                costs.set(plugin.id, 0);
                continue;
            }
            const cost = jsFallbackSampleChannelCost(
                plugin,
                sampleRate,
                this.outputChannelCount
            );
            costs.set(plugin.id, cost);
            requiredSampleChannels += cost;
            const intrinsicAdmitted = intrinsicUsedSampleChannels + cost <= capacityLimit;
            if (intrinsicAdmitted) {
                intrinsicUsedSampleChannels += cost;
            } else {
                intrinsicCapacityExceeded = true;
            }
            const branchLimit = this.jsFallbackSampleChannelBudget < capacityLimit
                ? this.jsFallbackSampleChannelBudget
                : capacityLimit;
            const admitted = usedSampleChannels + cost <= branchLimit;
            admissions.set(plugin.id, admitted);
            if (admitted) {
                usedSampleChannels += cost;
            } else {
                capacityExceeded = true;
            }
        }
        budget.requiredSampleChannels = requiredSampleChannels;
        budget.admittedSampleChannels = usedSampleChannels;
        budget.capacityExceeded = capacityExceeded;
        budget.intrinsicCapacityExceeded = intrinsicCapacityExceeded;
        return budget;
    }

    publishJsFallbackBudgetState(requestId) {
        this.refreshJsFallbackAdmissions();
        this.port.postMessage({
            type: 'jsFallbackBudgetState',
            requestId,
            budgetSampleChannels: this.jsFallbackSampleChannelBudget,
            requiredSampleChannels: this.jsFallbackRequiredSampleChannels,
            admittedSampleChannels: this.jsFallbackAdmittedSampleChannels,
            capacityExceeded: this.jsFallbackCapacityExceeded,
            intrinsicCapacityExceeded: this.jsFallbackIntrinsicCapacityExceeded,
            generation: this.dspExecutionGeneration
        });
    }

    configureJsFallbackBudget(data) {
        const requested = data?.budgetSampleChannels;
        if (!Number.isFinite(requested) || requested < 0) return;
        this.jsFallbackSampleChannelBudget = requested < JS_FALLBACK_SAMPLE_CHANNEL_BUDGET
            ? requested
            : JS_FALLBACK_SAMPLE_CHANNEL_BUDGET;
        ++this.dspExecutionGeneration;
        this.refreshDspPipeline();
        this.publishWasmOnlyExecutionStates(true);
        if (Number.isInteger(data.requestId)) {
            this.publishJsFallbackBudgetState(data.requestId);
        }
    }

    refreshJsFallbackAdmissions() {
        const budget = this.captureJsFallbackAdmissions(this.executionPlugins || this.plugins, this.jsFallbackBudgetScratch);
        const changed = !this.executionAdmissionSnapshotsEqual(
            this.jsFallbackAdmissions,
            budget.admissions
        );
        // Adopt a scratch map only when its contents changed and give the
        // scratch a fresh map, so an adopted map is never mutated afterwards.
        if (changed) {
            this.jsFallbackAdmissions = budget.admissions;
            budget.admissions = new Map();
        }
        if (!this.executionAdmissionSnapshotsEqual(this.jsFallbackSampleChannelCosts, budget.costs)) {
            this.jsFallbackSampleChannelCosts = budget.costs;
            budget.costs = new Map();
        }
        this.jsFallbackRequiredSampleChannels = budget.requiredSampleChannels;
        this.jsFallbackAdmittedSampleChannels = budget.admittedSampleChannels;
        this.jsFallbackCapacityExceeded = budget.capacityExceeded;
        this.jsFallbackIntrinsicCapacityExceeded = budget.intrinsicCapacityExceeded;
        return changed;
    }

    executionAdmissionSnapshotsEqual(left, right) {
        if (!(left instanceof Map) || left.size !== right.size) return false;
        for (const [pluginId, admitted] of right) {
            if (left.get(pluginId) !== admitted) return false;
        }
        return true;
    }

    isJsFallbackAdmitted(plugin, admissions = this.jsFallbackAdmissions) {
        return admissions.get(plugin.id) !== false;
    }

    captureExecutionLatencySnapshot(plugins = this.executionPlugins || this.plugins, admissions = this.jsFallbackAdmissions) {
        const snapshot = new Map();
        const sampleRate = this.dspSampleRate || globalThis.sampleRate;
        for (const plugin of plugins) {
            if (this.isPluginExecutionBypassed(plugin, admissions)) continue;
            const iosRenderer = this.iosAudioUnits?.get(plugin.id)?.renderer;
            if (iosRenderer) {
                snapshot.set(plugin.id, iosRenderer.latency);
                continue;
            }
            const entry = this.dspLive && this.dspBinding
                ? this.wasmInstances.get(plugin.id)
                : null;
            if (entry?.ready) {
                try {
                    snapshot.set(plugin.id, this.dspBinding.instanceLatency(entry.id) >>> 0);
                } catch (error) {
                    this.reportDspFailure(`latency:${plugin.id}`, error?.message || String(error));
                }
                continue;
            }
            const fallbackLatency = resolveJsFallbackLatency(plugin.type, sampleRate, plugin.parameters);
            if (fallbackLatency > 0) snapshot.set(plugin.id, fallbackLatency);
        }
        return snapshot;
    }

    executionLatencySnapshotsEqual(left, right) {
        if (!(left instanceof Map) || left.size !== right.size) return false;
        for (const [pluginId, samples] of right) {
            if (left.get(pluginId) !== samples) return false;
        }
        return true;
    }

    // D: latency that changed inside the instances (asset stages, kernel
    // reconfiguration, admission) is adopted through the gate when the plan
    // difference is audible; a closing gate adopts it once the queue drains.
    refreshDspPipelineForLatencyChange() {
        const transition = this.transition;
        if (transition.phase === 'closing') return false;
        this.refreshJsFallbackAdmissions();
        const snapshot = this.captureExecutionLatencySnapshot();
        if (this.executionLatencySnapshotsEqual(this.executionLatencySnapshot, snapshot)) {
            return false;
        }
        // A settling gate is silent already: adopt directly and re-prime it.
        let discontinuous = transition.phase === 'settling';
        if (!discontinuous && !(transition.phase === 'open' && this.lastBlockPowerSkipped)) {
            const candidate = this.masterBypass ? null : this.computeDspLatencyPlan(
                this.plugins, snapshot, this.jsFallbackAdmissions, this.dspLatencyPlan, false);
            discontinuous = this.latencyPlansDiffer(this.dspLatencyPlan, candidate, false);
        }
        if (discontinuous && (transition.phase === 'open' || transition.phase === 'opening')) {
            transition.phase = 'closing';
            return false;
        }
        if (this.dspPipelineReady) {
            this.refreshDspPipeline(snapshot);
        } else {
            this.rebuildDspLatencyPlan(snapshot);
        }
        if (discontinuous && transition.phase === 'settling') transition.commitFrame = this.currentFrame;
        return true;
    }

    // Allocation-free check run after every executing block. The master
    // bypass and sleep dry copies do not execute the pipeline.
    hasExecutionLatencyDrift() {
        if (!this.dspLive || this.masterBypass || this.audioLevelMonitoring.isSleepMode) return false;
        const snapshot = this.executionLatencySnapshot;
        try {
            for (const plugin of this.plugins) {
                const entry = this.wasmInstances.get(plugin.id);
                if (!entry?.ready) continue;
                const expected = snapshot.get(plugin.id);
                if (expected === undefined) continue;
                if ((this.dspBinding.instanceLatency(entry.id) >>> 0) !== expected) return true;
            }
        } catch (error) {
            this.reportDspFailure('latency', error?.message || String(error));
        }
        return false;
    }

    refreshDisplayDspRouting() {
        ++this.dspExecutionGeneration;
        if (this.spectrumTapRoute.size === 0 && !this.hasActiveDisplayDspExecutionBypass(true)) return;
        this.refreshDspPipeline();
    }

    refreshDspPipeline(latencySnapshot = null) {
        this.updateNetworkRoute();
        this.syncIOSAudioUnits();
        if (!(latencySnapshot instanceof Map)) {
            this.refreshJsFallbackAdmissions();
            latencySnapshot = this.captureExecutionLatencySnapshot();
        }
        this.dspPipelineReady = false;
        this.dspPipelinePluginCount = 0;
        this.rebuildDspLatencyPlan(latencySnapshot);
        if (!this.dspLive || !this.dspBinding) {
            return;
        }

        if (this.masterBypass || this.networkSendId) return;

        // Compensation history must keep one owner when display routing changes.
        // Individual WASM effects still run on the hybrid path; graphs without
        // compensation can switch paths without losing delay-line history.
        if (this.dspLatencyPlan?.nodeActions.size || this.dspLatencyPlan?.outputDelayLine) return;

        // Preserve analyzer dry channel and bus routing while display DSP is bypassed.
        if (this.hasActiveDisplayDspExecutionBypass()) return;

        const nodes = [];
        let insideSection = false;
        let sectionEnabled = true;
        for (const plugin of (this.executionPlugins || this.plugins)) {
            if (plugin.type === 'SectionPlugin') {
                insideSection = true;
                sectionEnabled = Boolean(plugin.enabled);
                continue;
            }
            if (!plugin.enabled || (insideSection && !sectionEnabled)) continue;
            if (pluginExecutionUnsupportedReason(
                plugin,
                this.dspSampleRate,
                this.outputChannelCount
            )) return;

            const selection = workletRoutingSelection(
                plugin.channel,
                this.outputChannelCount
            );
            if (!selection) continue;

            const entry = this.wasmInstances.get(plugin.id);
            if (!entry?.ready) return;
            nodes.push({
                instanceId: entry.id,
                inputBus: plugin.inputBus,
                outputBus: plugin.outputBus,
                channel: plugin.channel
            });
        }

        try {
            const status = this.dspBinding.pipelineConfigure(
                encodeWorkletDspPipeline(nodes, this.outputChannelCount)
            );
            if (status !== 0) {
                this.reportDspFailure('pipeline-configure', `status ${status}`);
                return;
            }
            this.adoptDspArena();
            this.dspPipelinePluginCount = nodes.length;
            this.dspPipelineReady = !this.isSpectrumTapRoutingActive();
            this.publishDspPipelineLatency(this.dspBinding.pipelineLatency(), true);
        } catch (error) {
            this.reportDspFailure('pipeline-configure', error?.message || String(error));
        }
    }

    retireIOSAudioUnit(id, unit) {
        this.iosAudioUnits.delete(id);
        if (unit.instrument) {
            this.midiScheduler?.instances.delete(id);
            this.midiScheduler?.stagedInstances.delete(id);
        }
        this.port.postMessage({ type: 'iosAudioUnitRetire', id, generation: unit.generation });
    }

    syncIOSAudioUnits() {
        if (!globalThis.IOSAudioUnitRenderer) return;
        const active = new Set();
        let sectionEnabled = true;
        const sampleRate = this.dspSampleRate || globalThis.sampleRate;
        let upstream = '';
        for (const plugin of this.executionPlugins || this.plugins) {
            if (plugin.type === 'SectionPlugin') sectionEnabled = Boolean(plugin.enabled);
            upstream += `${plugin.id}:${plugin.enabled}:${plugin.channel}:${plugin.inputBus}:${plugin.outputBus};`;
            if (!plugin.iosAudioUnit || plugin.unavailable || !plugin.enabled || !sectionEnabled || this.masterBypass) continue;
            const channels = workletRoutingSelection(plugin.channel, this.outputChannelCount)?.requiredChannels;
            if (!channels) continue;
            active.add(plugin.id);
            const cid = plugin.parameters?.cid;
            const instrument = plugin.parameters?.kd === 'inst';
            const signature = `${cid}:${instrument}:${channels}:${sampleRate}:${plugin.stateRev}:${upstream}`;
            const previous = this.iosAudioUnits.get(plugin.id);
            if (previous?.signature === signature) continue;
            if (previous) this.retireIOSAudioUnit(plugin.id, previous);
            const generation = ++this.iosAudioUnitGeneration;
            this.iosAudioUnits.set(plugin.id, { signature, generation, channels, instrument, renderer: null, settled: false });
            this.port.postMessage({ type: 'iosAudioUnitPrepare', id: plugin.id, generation, cid, channels, sampleRate,
                frames: globalThis.IOSAudioUnitRenderer.frames, bufferFrames: globalThis.IOSAudioUnitRenderer.frames *
                    this.iosAudioUnitBatchCount, stateRev: plugin.stateRev });
        }
        for (const [id, unit] of this.iosAudioUnits) {
            if (!active.has(id)) this.retireIOSAudioUnit(id, unit);
        }
    }

    iosAudioUnitLatencyPending() {
        for (const [id, unit] of this.iosAudioUnits) {
            if (!unit.settled || (unit.renderer?.latency ?? 0) !== (this.executionLatencySnapshot.get(id) ?? 0)) return true;
        }
        return false;
    }

    replyDspLatency(requestId) {
        this.port.postMessage({ type: 'dspLatencyResponse', requestId,
            samples: this.dspPipelineLatencySamples, compensated: this.dspPipelineLatencyCompensated });
    }

    flushIOSAudioUnitLatencyRequests() {
        const requests = this.iosAudioUnitLatencyRequests;
        if (!requests.size || this.iosAudioUnitLatencyPending()) return;
        for (const requestId of requests) this.replyDspLatency(requestId);
        requests.clear();
    }

    publishDspPipelineLatency(samples, compensated = false) {
        const normalized = !this.masterBypass && Number.isInteger(samples) && samples > 0
            ? samples
            : 0;
        const normalizedCompensated = !this.masterBypass && compensated === true;
        const taps = {};
        if (!this.masterBypass && this.dspLatencyPlan?.tapPositions) {
            for (const [id, position] of Object.entries(this.dspLatencyPlan.tapPositions)) {
                taps[id] = { input: Math.max(0, normalized - position.input),
                    output: Math.max(0, normalized - position.output), execution: position.execution,
                    instanceId: position.execution === 'wasm' ? this.wasmInstances.get(Number(id))?.id : 0 };
            }
        }
        const tapsKey = JSON.stringify(taps);
        const unchanged = normalized === this.dspPipelineLatencySamples &&
            normalizedCompensated === this.dspPipelineLatencyCompensated &&
            tapsKey === this.dspPipelineLatencyTapsKey;
        this.dspPipelineLatencyTapsKey = tapsKey;
        this.dspPipelineLatencySamples = normalized;
        this.dspPipelineLatencyCompensated = normalizedCompensated;
        this.flushIOSAudioUnitLatencyRequests();
        if (unchanged) return;
        this.port.postMessage({
            type: 'dspLatency',
            samples: normalized,
            sampleRate: this.dspSampleRate || globalThis.sampleRate,
            compensated: normalizedCompensated,
            taps
        });
    }

    resetDspLatencyPlan() {
        this.dspLatencyPlan = null;
    }

    rebuildDspLatencyPlan(latencySnapshot = null) {
        if (!(latencySnapshot instanceof Map)) {
            this.refreshJsFallbackAdmissions();
            latencySnapshot = this.captureExecutionLatencySnapshot();
        }
        this.executionLatencySnapshot = latencySnapshot;
        const analysisSources = this.findNoteAnalysisSources();
        this.noteAnalysisProducers = new Set(analysisSources.values());
        // The current plan is always the history: delay lines whose delays and
        // targets are unchanged keep their queued audio across any mutation.
        const plan = this.masterBypass ? null : this.computeDspLatencyPlan(
            this.executionPlugins || this.plugins, latencySnapshot, this.jsFallbackAdmissions, this.dspLatencyPlan);
        this.dspLatencyPlan = plan;
        let removedSource = false;
        for (const [consumer, producer] of analysisSources) {
            if (!plan || plan.tapPositions[consumer]?.input === undefined ||
                plan.tapPositions[consumer].input !== plan.tapPositions[producer]?.input) {
                analysisSources.delete(consumer);
                removedSource = true;
            }
        }
        this.noteAnalysisProducers = new Set(analysisSources.values());
        if (removedSource && !this.masterBypass) {
            this.dspLatencyPlan = this.computeDspLatencyPlan(
                this.executionPlugins || this.plugins, latencySnapshot, this.jsFallbackAdmissions, this.dspLatencyPlan);
        }
        if (this.dspLive && this.dspBinding) {
            for (const plugin of (this.executionPlugins || this.plugins)) {
                if (plugin.type !== 'SFZNotePlayerPlugin' && plugin.type !== 'SwingPlugin') continue;
                const entry = this.wasmInstances.get(plugin.id);
                if (!entry?.ready) continue;
                const producer = this.wasmInstances.get(analysisSources.get(plugin.id));
                const status = this.dspBinding.instanceSetAnalysisSource(entry.id, producer?.id || 0);
                if (status !== 0) this.reportDspFailure('analysis-source', `status ${status}`);
            }
        }
        this.publishNetworkPaths();
        if (this.dspLatencyPlan) {
            this.publishDspPipelineLatency(this.dspLatencyPlan.totalSamples,
                this.dspLive || this.dspLatencyPlan.totalSamples > 0);
        } else {
            this.publishDspPipelineLatency(0, false);
        }
    }

    // Trace one tap through the same bus, channel, and compensation operations
    // used by the hybrid renderer. A null path means that sample cannot reach
    // the output; latency is relative to the tapped sample, not pipeline input.
    traceNetworkPath(startIndex, tap, nodes) {
        const channels = this.outputChannelCount;
        const paths = Array.from({ length: 5 }, () => Array(channels).fill(null));
        const start = nodes[startIndex];
        if (!start) return { localSamples: null, networkSamples: null };
        const bus = tap === 'output' ? start.outputBus : start.inputBus;
        for (let ch = start.first; ch < start.end; ch++) paths[bus][ch] = 0;
        let networkSamples = null;
        for (let index = tap === 'output' ? startIndex + 1 : startIndex; index < nodes.length; index++) {
            const node = nodes[index];
            if (node.plugin.id === this.networkSendId) {
                for (let ch = 0; ch < channels && ch < 2; ch++) {
                    const value = paths[0][ch];
                    if (value !== null && (networkSamples === null || value > networkSamples)) networkSamples = value;
                }
            }
            let incoming = null;
            for (let ch = node.first; ch < node.end; ch++) {
                const value = paths[node.inputBus][ch];
                if (value === null) continue;
                const aligned = value + (node.action?.inputDelays[ch] || 0);
                if (incoming === null || aligned > incoming) incoming = aligned;
            }
            if (incoming !== null) incoming += node.latency;
            for (let ch = node.first; ch < node.end; ch++) {
                if (node.inputBus === node.outputBus) {
                    paths[node.outputBus][ch] = incoming;
                    continue;
                }
                let destination = paths[node.outputBus][ch];
                let source = incoming;
                const delay = node.action?.delays[ch] || 0;
                if (node.action?.targets[ch] === 1 && destination !== null) destination += delay;
                if (node.action?.targets[ch] === 2 && source !== null) source += delay;
                paths[node.outputBus][ch] = destination === null ? source : source === null ? destination
                    : destination > source ? destination : source;
            }
        }
        let localSamples = null;
        for (let ch = 0; ch < channels; ch++) {
            const value = paths[0][ch];
            if (value === null) continue;
            const delayed = value + (this.dspLatencyPlan?.outputDelays[ch] || 0);
            if (localSamples === null || delayed > localSamples) localSamples = delayed;
        }
        return { localSamples, networkSamples };
    }

    publishNetworkPaths() {
        const nodes = [];
        let sectionEnabled = true;
        for (const plugin of (this.executionPlugins || this.plugins)) {
            if (plugin.type === 'SectionPlugin') { sectionEnabled = Boolean(plugin.enabled); continue; }
            if (!plugin.enabled || !sectionEnabled) continue;
            const bypassed = this.isPluginExecutionBypassed(plugin);
            const selection = workletRoutingSelection(plugin.channel, this.outputChannelCount, bypassed);
            if (!selection || !Number.isInteger(plugin.inputBus) || plugin.inputBus < 0 || plugin.inputBus > 4 ||
                !Number.isInteger(plugin.outputBus) || plugin.outputBus < 0 || plugin.outputBus > 4) continue;
            nodes.push({ plugin, inputBus: plugin.inputBus, outputBus: plugin.outputBus,
                first: selection.firstChannel, end: selection.firstChannel + selection.requiredChannels,
                latency: bypassed ? 0 : (this.executionLatencySnapshot.get(plugin.id) || 0),
                action: this.dspLatencyPlan?.nodeActions.get(plugin.id) });
        }
        const taps = {};
        for (let index = 0; index < nodes.length; index++) {
            const node = nodes[index];
            taps[node.plugin.id] = {
                input: this.traceNetworkPath(index, 'input', nodes),
                output: this.traceNetworkPath(index, 'output', nodes)
            };
        }
        const send = taps[this.networkSendId]?.input ?? null;
        const receive = taps[this.networkReceiveId]?.input ?? null;
        const localDelaySamples = this.networkOutput.delayBuffer ? this.networkOutput.delaySamples : 0;
        const tapKey = JSON.stringify({ send, receive, taps, outputDelaySamples: this.outputDelaySamples });
        if (this.networkPathsTapKey !== undefined && tapKey !== this.networkPathsTapKey &&
            this.networkPathsTapRevision === this.networkTapRevision) this.networkTapRevision++;
        this.networkPathsTapKey = tapKey;
        this.networkPathsTapRevision = this.networkTapRevision;
        const visualizerTapStage = this.visualizerTapStage();
        const key = JSON.stringify({ tapKey, localDelaySamples, visualizerTapStage });
        if (key !== this.networkPathsKey || this.networkPathsRevision !== this.networkRouteRevision) {
            if ((this.networkSendId !== null || this.networkReceiveId !== null) &&
                this.networkPathsKey !== undefined && key !== this.networkPathsKey &&
                this.networkPathsRevision === this.networkRouteRevision) {
                this.advanceNetworkRouteRevision();
                this.postNetworkRoute();
            }
            this.networkPathsKey = key;
            this.networkPathsRevision = this.networkRouteRevision;
            this.port.postMessage({ type: 'networkPaths', revision: this.networkRouteRevision,
                sampleRate: this.dspSampleRate || globalThis.sampleRate,
                tapRevision: this.networkTapRevision, outputDelaySamples: this.outputDelaySamples, localDelaySamples,
                localDelayRevision: this.networkLocalDelayRevision, visualizerTapStage, send, receive, taps });
        }
    }

    findNoteAnalysisSources() {
        const sources = new Map();
        if (!this.dspLive || this.masterBypass) return sources;
        const active = [];
        let sectionEnabled = true;
        for (const plugin of (this.executionPlugins || this.plugins)) {
            if (plugin.type === 'SectionPlugin') {
                sectionEnabled = Boolean(plugin.enabled);
            } else if (plugin.enabled && sectionEnabled) {
                active.push(plugin);
            }
        }
        const ready = plugin => this.wasmInstances.get(plugin.id)?.ready &&
            !pluginExecutionUnsupportedReason(plugin, this.dspSampleRate, this.outputChannelCount);
        for (let index = 0; index < active.length; index++) {
            const consumer = active[index];
            if ((consumer.type !== 'SFZNotePlayerPlugin' && consumer.type !== 'SwingPlugin') || !ready(consumer)) continue;
            const producer = findUpstreamAnalysisSource(active, index, plugin => this.isPureDisplayDsp(plugin), ready);
            if (producer) sources.set(consumer.id, producer.id);
        }
        return sources;
    }

    // Pure plan computation: nothing on the processor changes, so a candidate
    // plan for a pending mutation can be compared against the current one.
    // A candidate (allocateLines false) marks each new line with a shared
    // placeholder, which differs by identity exactly as a fresh line would.
    computeDspLatencyPlan(plugins, latencySnapshot, admissions, previousPlan, allocateLines = true) {
        const createLine = (count, maximum) => (allocateLines
            ? new WorkletSampleDelayLine(count, maximum)
            : CANDIDATE_DELAY_LINE);
        const channelCount = Number.isInteger(this.outputChannelCount) &&
            this.outputChannelCount > 0 && this.outputChannelCount <= ET_DSP_MAX_CHANNELS
            ? this.outputChannelCount
            : 0;
        if (channelCount === 0) return null;

        const latency = Array.from({ length: 5 }, () => new Uint32Array(channelCount));
        const hasContent = Array.from({ length: 5 }, () => new Uint8Array(channelCount));
        hasContent[0].fill(1);
        const nodeActions = new Map();
        const tapPositions = {};
        let insideSection = false;
        let sectionEnabled = true;
        for (const plugin of plugins) {
            if (plugin.type === 'SectionPlugin') {
                insideSection = true;
                sectionEnabled = Boolean(plugin.enabled);
                continue;
            }
            if (!plugin.enabled || (insideSection && !sectionEnabled)) continue;
            const executionBypassed = this.isPluginExecutionBypassed(plugin, admissions);

            const inputBus = plugin.inputBus;
            const outputBus = plugin.outputBus;
            if (!Number.isInteger(inputBus) || inputBus < 0 || inputBus >= latency.length ||
                !Number.isInteger(outputBus) || outputBus < 0 || outputBus >= latency.length) {
                continue;
            }
            const selection = workletRoutingSelection(
                plugin.channel,
                channelCount,
                executionBypassed
            );
            if (!selection) continue;
            const pluginLatency = executionBypassed
                ? 0
                : (latencySnapshot.get(plugin.id) ?? 0);

            const targets = new Uint8Array(channelCount);
            const delays = new Uint32Array(channelCount);
            const inputDelays = new Uint32Array(channelCount);
            let maximumDelay = 0;
            let maximumInputDelay = 0;
            const firstChannel = selection.firstChannel;
            const endChannel = firstChannel + selection.requiredChannels;
            // A processor may mix or copy any of its selected input channels.
            // Align that group before processing, then propagate one output latency.
            let inputLatency = 0;
            for (let channel = firstChannel; channel < endChannel; channel++) {
                if (hasContent[inputBus][channel] && latency[inputBus][channel] > inputLatency) {
                    inputLatency = latency[inputBus][channel];
                }
            }
            const incomingLatency = inputLatency + pluginLatency;
            if (!Number.isSafeInteger(incomingLatency) || incomingLatency > 0xffffffff) {
                console.error('DSP pipeline latency exceeds the supported sample range.');
                return null;
            }
            for (let channel = firstChannel; channel < endChannel; channel++) {
                const delay = inputLatency - (hasContent[inputBus][channel] ? latency[inputBus][channel] : 0);
                inputDelays[channel] = delay;
                maximumInputDelay = delay > maximumInputDelay ? delay : maximumInputDelay;
                if (inputBus === outputBus) {
                    latency[outputBus][channel] = incomingLatency;
                    hasContent[outputBus][channel] = 1;
                    continue;
                }
                if (!hasContent[outputBus][channel]) {
                    latency[outputBus][channel] = incomingLatency;
                    hasContent[outputBus][channel] = 1;
                    continue;
                }

                const destinationLatency = latency[outputBus][channel];
                if (destinationLatency < incomingLatency) {
                    const delay = incomingLatency - destinationLatency;
                    targets[channel] = 1;
                    delays[channel] = delay;
                    maximumDelay = delay > maximumDelay ? delay : maximumDelay;
                    latency[outputBus][channel] = incomingLatency;
                } else if (incomingLatency < destinationLatency) {
                    const delay = destinationLatency - incomingLatency;
                    targets[channel] = 2;
                    delays[channel] = delay;
                    maximumDelay = delay > maximumDelay ? delay : maximumDelay;
                }
            }
            tapPositions[plugin.id] = { input: inputLatency, output: incomingLatency,
                execution: this.dspLive && this.wasmInstances.get(plugin.id)?.ready ? 'wasm' : 'js' };
            if (maximumDelay > 0 || maximumInputDelay > 0) {
                // A line is reused only on the same route: after a bus or
                // channel change its queue holds audio from the old source.
                const route = `${inputBus}:${outputBus}:${plugin.channel}`;
                const previousAction = previousPlan?.nodeActions.get(plugin.id);
                const sameRoute = previousAction?.route === route &&
                    previousAction.delays.length === channelCount;
                const unchanged = sameRoute &&
                    delays.every((delay, channel) => delay === previousAction.delays[channel] &&
                        targets[channel] === previousAction.targets[channel]);
                const inputUnchanged = sameRoute &&
                    inputDelays.every((delay, channel) => delay === previousAction.inputDelays[channel]);
                nodeActions.set(plugin.id, {
                    route,
                    targets,
                    delays,
                    delayLine: maximumDelay > 0
                        ? (unchanged ? previousAction.delayLine :
                            createLine(channelCount, maximumDelay)) : null,
                    inputDelays,
                    inputDelayLine: maximumInputDelay > 0
                        ? (inputUnchanged ? previousAction.inputDelayLine :
                            createLine(channelCount, maximumInputDelay)) : null
                });
            }
        }

        let totalSamples = 0;
        for (let channel = 0; channel < channelCount; channel++) {
            if (hasContent[0][channel] && latency[0][channel] > totalSamples) {
                totalSamples = latency[0][channel];
            }
        }
        const outputDelays = new Uint32Array(channelCount);
        let maximumOutputDelay = 0;
        for (let channel = 0; channel < channelCount; channel++) {
            outputDelays[channel] = totalSamples - (hasContent[0][channel] ? latency[0][channel] : 0);
            maximumOutputDelay = outputDelays[channel] > maximumOutputDelay
                ? outputDelays[channel]
                : maximumOutputDelay;
        }
        const outputUnchanged = previousPlan?.outputDelays.length === channelCount &&
            outputDelays.every((delay, channel) => delay === previousPlan.outputDelays[channel]);
        return {
            nodeActions,
            tapPositions,
            outputDelays,
            outputDelayLine: maximumOutputDelay > 0
                ? (outputUnchanged ? previousPlan.outputDelayLine :
                    createLine(channelCount, maximumOutputDelay))
                : null,
            totalSamples
        };
    }

    // Discontinuity predicate between the adopted plan and a candidate built
    // with the adopted plan as history: any delay line that is dropped or
    // replaced (instead of reused by identity) loses its queued audio, and a
    // new line that delays already-flowing audio (a destination-bus delay or
    // an input alignment) inserts a gap. A new line that only delays incoming
    // audio (targets 2) starts empty and is inaudible.
    latencyPlansDiffer(current, next, includeTotalSamples) {
        const currentActions = current?.nodeActions ?? EMPTY_NODE_ACTIONS;
        const nextActions = next?.nodeActions ?? EMPTY_NODE_ACTIONS;
        for (const [pluginId, action] of currentActions) {
            const candidate = nextActions.get(pluginId);
            if (!candidate || candidate.delayLine !== action.delayLine ||
                candidate.inputDelayLine !== action.inputDelayLine) return true;
        }
        for (const [pluginId, action] of nextActions) {
            if (currentActions.has(pluginId)) continue;
            if (action.inputDelayLine || action.targets.includes(1)) return true;
        }
        if ((current?.outputDelayLine ?? null) !== (next?.outputDelayLine ?? null)) return true;
        return includeTotalSamples && (current?.totalSamples ?? 0) !== (next?.totalSamples ?? 0);
    }

    applyDspMergeCompensation(pluginId, processMode, pairStartChannel, singleChannelIndex,
        outputBuffer, incomingBuffer, channelCount, frameCount) {
        const action = this.dspLatencyPlan?.nodeActions.get(pluginId);
        if (!action) return;

        let firstChannel = 0;
        let routedChannels = channelCount;
        if (processMode === 'pair') {
            firstChannel = pairStartChannel;
            routedChannels = 2;
        } else if (processMode === 'single') {
            firstChannel = singleChannelIndex;
            routedChannels = 1;
        }
        for (let offset = 0; offset < routedChannels; offset++) {
            const channel = firstChannel + offset;
            const target = action.targets[channel];
            if (target === 1) {
                action.delayLine.processChannel(
                    outputBuffer,
                    channel * frameCount,
                    frameCount,
                    channel,
                    action.delays[channel]
                );
            } else if (target === 2) {
                action.delayLine.processChannel(
                    incomingBuffer,
                    offset * frameCount,
                    frameCount,
                    channel,
                    action.delays[channel]
                );
            }
        }
    }

    applyDspFinalOutputCompensation(mainBusBuffer, channelCount, frameCount) {
        const plan = this.dspLatencyPlan;
        if (!plan?.outputDelayLine) return;
        for (let channel = 0; channel < channelCount; channel++) {
            const delay = plan.outputDelays[channel];
            if (delay > 0) {
                plan.outputDelayLine.processChannel(
                    mainBusBuffer,
                    channel * frameCount,
                    frameCount,
                    channel,
                    delay
                );
            }
        }
    }

    normalizeOutputDelay(samples) {
        return Number.isInteger(samples) && samples > 0 && samples <= 0xffffffff ? samples : 0;
    }

    setOutputDelay(samples) {
        const normalized = this.normalizeOutputDelay(samples);
        this.outputDelaySamples = normalized;
        this.outputDelayLine = normalized > 0
            ? new WorkletSampleDelayLine(this.outputChannelCount, normalized)
            : null;
    }

    applyOutputDelay(output, channelCount, frameCount) {
        if (!this.visualizerForceDryOutput) {
            this.captureVisualizerTap(output, channelCount, frameCount, this.currentFrame);
        }
        if (!this.outputDelayLine || this.outputDelaySamples === 0) return;
        const channels = output.length < channelCount ? output.length : channelCount;
        for (let channel = 0; channel < channels; channel++) {
            this.outputDelayLine.processChannel(
                output[channel],
                0,
                frameCount,
                channel,
                this.outputDelaySamples
            );
        }
    }

    restoreDspPipelineInput(combinedBuffer, totalSize, input, channelCount, frameCount) {
        combinedBuffer.fill(0, 0, totalSize);
        const channelsToCopy = input.length < channelCount ? input.length : channelCount;
        for (let channel = 0; channel < channelsToCopy; channel++) {
            const source = input[channel];
            const offset = channel * frameCount;
            for (let frame = 0; frame < frameCount; frame++) {
                combinedBuffer[offset + frame] = source[frame];
            }
        }
    }

    snapshotDspHybridInput(processingBuffer, sampleCount) {
        for (let index = 0; index < sampleCount; index++) {
            this.dspHybridInputBackup[index] = processingBuffer[index];
        }
    }

    restoreDspHybridInput(processingBuffer, sampleCount) {
        for (let index = 0; index < sampleCount; index++) {
            processingBuffer[index] = this.dspHybridInputBackup[index];
        }
    }

    isDspArenaViewCurrent(view, expectedMemory, sampleCount) {
        if (!this.dspLive || !view || view.byteLength < sampleCount * Float32Array.BYTES_PER_ELEMENT) {
            return false;
        }
        if (!expectedMemory) return true;
        return this.dspBinding?.memory?.buffer === expectedMemory && view.buffer === expectedMemory;
    }

    bypassCurrentBlock(input, output, outputChannelCount, frameCount) {
        const channelsToWrite = output.length < outputChannelCount ? output.length : outputChannelCount;
        for (let channel = 0; channel < output.length; channel++) {
            const target = output[channel];
            if (channel < channelsToWrite && channel < input.length) {
                const source = input[channel];
                for (let frame = 0; frame < frameCount; frame++) {
                    target[frame] = source[frame];
                }
            } else {
                target.fill(0);
            }
        }
    }

    tryDspPipeline(combinedBuffer, totalSize, input, channelCount, frameCount, time) {
        if (!this.dspPipelineReady || !this.dspLive || channelCount > ET_DSP_MAX_CHANNELS ||
            frameCount > this.maxFrameCount) {
            return ET_DSP_PIPELINE_FALLBACK;
        }
        for (const plugin of (this.executionPlugins || this.plugins)) {
            if (ET_STREAM_BOUNDARY_TIMING[plugin.type] !== 'exact') continue;
            const entry = this.wasmInstances.get(plugin.id);
            const delay = this.dspLatencyPlan?.tapPositions?.[plugin.id]?.input ?? 0;
            if (entry && this.exactBoundaryDue(plugin.id, entry, delay, frameCount)) {
                return ET_DSP_PIPELINE_FALLBACK;
            }
        }

        const expectedMemory = this.dspBinding.memory?.buffer;
        if (!this.isDspArenaViewCurrent(combinedBuffer, expectedMemory, totalSize)) {
            if (this.dspLive) this.failDspEngine('runtime', 'arena invalid before pipeline processing');
            return ET_DSP_PIPELINE_ARENA_INVALID;
        }

        let status = 0;
        let processError = null;
        try {
            status = this.dspBinding.pipelineProcess(channelCount, frameCount, time, false);
        } catch (error) {
            processError = error;
        }

        if (!this.isDspArenaViewCurrent(combinedBuffer, expectedMemory, totalSize)) {
            if (this.dspLive) this.failDspEngine('runtime', 'arena invalid during pipeline processing');
            return ET_DSP_PIPELINE_ARENA_INVALID;
        }
        if (status === 0 && !processError) {
            this.pollDspRuntimeEvents();
            return ET_DSP_PIPELINE_PROCESSED;
        }

        this.restoreDspPipelineInput(combinedBuffer, totalSize, input, channelCount, frameCount);
        this.dspPipelineReady = false;
        if (processError) {
            this.reportDspFailure('pipeline-process', processError?.message || String(processError));
        } else {
            this.reportDspFailure('pipeline-process', `status ${status}`);
        }
        return ET_DSP_PIPELINE_FALLBACK;
    }

    finishDspPipelineBlock(output, combinedBuffer, outputChannelCount, blockSize, sampleRate, time) {
        let insideSection = false;
        let sectionEnabled = true;
        for (const plugin of (this.executionPlugins || this.plugins)) {
            if (plugin.type === 'SectionPlugin') {
                insideSection = true;
                sectionEnabled = Boolean(plugin.enabled);
                continue;
            }
            if (!plugin.enabled || (insideSection && !sectionEnabled)) continue;
            let context = this.pluginContexts.get(plugin.id);
            if (!context) {
                context = {};
                this.pluginContexts.set(plugin.id, context);
            }
            if (context.reportedSampleRate !== sampleRate) {
                context.reportedSampleRate = sampleRate;
                this.port.postMessage({ pluginId: plugin.id, sampleRate });
            }
        }

        const channelsToWrite = output.length < outputChannelCount ? output.length : outputChannelCount;
        for (let channel = 0; channel < channelsToWrite; channel++) {
            const offset = channel * blockSize;
            const target = output[channel];
            for (let frame = 0; frame < blockSize; frame++) {
                target[frame] = combinedBuffer[offset + frame];
            }
            if (target.length > blockSize) target.fill(0, blockSize);
        }
        for (let channel = channelsToWrite; channel < output.length; channel++) output[channel].fill(0);
        this.applyOutputDelay(output, outputChannelCount, blockSize);

        const threshold = 2 * this.audioLevelMonitoring._silenceThresholdAmplitude;
        let hasOutputSignal = false;
        for (let channel = 0; channel < channelsToWrite && !hasOutputSignal; channel++) {
            const data = output[channel];
            let minimum = Infinity;
            let maximum = -Infinity;
            for (let index = 0; index < data.length; index++) {
                const value = data[index];
                if (value < minimum) minimum = value;
                if (value > maximum) maximum = value;
                if (maximum - minimum > threshold) {
                    hasOutputSignal = true;
                    break;
                }
            }
        }
        if (hasOutputSignal) this.audioLevelMonitoring.lastOutputActiveTime = time;
        this.pumpDspTelemetry(blockSize);
    }

    runtimeFallback(plugin, error, stage = 'runtime') {
        this.dspPipelineReady = false;
        const entry = this.wasmInstances.get(plugin.id);
        if (entry) {
            this.stopSfzSampleStream(plugin.id, entry);
            entry.ready = false;
            this.soundFontMidiMeteringEntries.delete(entry);
            this.wasmInstances.delete(plugin.id);
            this.dspPendingInstanceDestroy.push(entry.id);
        }
        const failures = (this.dspRuntimeFailures.get(plugin.type) || 0) + 1;
        this.dspRuntimeFailures.set(plugin.type, failures);
        if (requiresWasmExecution(plugin)) {
            this.dspExecutionRuntimeFallbacks.add(plugin.id);
        }
        this.reportDspFailure(`${stage}:${plugin.id}`, error);
        if (failures >= 3) {
            this.dspFailedTypes.add(plugin.type);
            this.dspEnabledTypes.delete(plugin.type);
            this.reconcileVisualizerInstances();
            for (const candidate of this.plugins) {
                if (candidate.type !== plugin.type) continue;
                const candidateEntry = this.wasmInstances.get(candidate.id);
                if (candidateEntry) {
                    this.stopSfzSampleStream(candidate.id, candidateEntry);
                    candidateEntry.ready = false;
                    this.soundFontMidiMeteringEntries.delete(candidateEntry);
                    this.wasmInstances.delete(candidate.id);
                    this.dspPendingInstanceDestroy.push(candidateEntry.id);
                }
            }
        }
        ++this.dspExecutionGeneration;
        this.rebuildDspLatencyPlan();
        this.publishWasmOnlyExecutionStates(true);
        this.port.postMessage({ type: 'dspCleanupNeeded' });
    }

    pumpDspTelemetry(blockSize = 128, finalBoundary = false) {
        this.visualizerTapNeedsPump = false;
        if (!this.dspLive) return;
        const endFrame = globalThis.currentFrame + blockSize;
        if (!finalBoundary && (this.dspPacketPool.length === 0 ||
            (this.powerPolicy.enabled && !this.powerPolicy.uiTelemetryEnabled &&
                this.visualizerInstances.size === 0 && this.soundFontMidiMeteringEntries.size === 0))) {
            this.dspTelemetryBacklogFrame ??= endFrame;
            return;
        }
        const pooled = this.dspPacketPool.length !== 0;
        const packetView = pooled ? this.dspPacketPool.pop() : this.dspBoundaryPacket;
        try {
            const bytes = this.dspBinding.telemetryRead(packetView);
            // A packet can include snapshots retained across skipped reads.
            const mixerEndFrame = this.dspTelemetryBacklogFrame ?? endFrame;
            this.dspTelemetryBacklogFrame = null;
            if (this.powerPolicy.enabled) this.powerPolicy.counters.telemetryReads++;
            if (bytes > 0) {
                const packet = packetView.buffer;
                this.port.postMessage({
                    type: 'dspTelemetry',
                    routeRevision: this.networkRouteRevision,
                    endFrame,
                    mixerEndFrame,
                    contextFrameOffset: this.telemetryContextFrameOffset,
                    visualizerTapStage: this.visualizerTapStage(),
                    packet,
                    bytes,
                    recycle: pooled,
                    droppedFrames: this.dspBinding.lastTelemetryDroppedFrames >>> 0
                }, pooled ? [packet] : []);
                if (this.powerPolicy.enabled) this.powerPolicy.counters.telemetryPosts++;
            } else {
                if (pooled) this.dspPacketPool.push(packetView);
            }
        } catch (error) {
            if (pooled) this.dspPacketPool.push(packetView);
            this.failDspEngine('runtime', error?.message || String(error));
        }
    }

    registerPluginProcessor(pluginType, processorFunction) {
        if (typeof __EFFECTUNE_WASM_ONLY__ !== 'undefined' && __EFFECTUNE_WASM_ONLY__) {
            throw new Error('JavaScript DSP is unavailable in this host');
        }
        // Rebuilds re-send every processor; keep the already compiled (and JIT-warmed) function
        // when its source is unchanged.
        if (this.pluginProcessors.has(pluginType) &&
            this.pluginProcessorSources.get(pluginType) === processorFunction) {
            this.reportedMissingProcessors.delete(pluginType);
            return;
        }
        try {
            // Compile function once during registration
            const compiledFunction = new Function('context', 'data', 'parameters', 'time',
                // Use strict mode for potentially better optimization and error checking
                `'use strict';
                 // Avoid 'with' statement as it's deprecated and hurts performance/optimization
                 // Instead, necessary context properties should be explicitly passed or accessed.
                 // Assuming 'context' holds necessary methods/properties directly.
                 try {
                     // The processor function string is directly embedded here
                     ${processorFunction}
                     // Ensure the function returns the processed data or modifies it in place
                     return data; // Or return modified data if the plugin creates a new buffer
                 } catch (error) {
                     console.error('Error in processor function (${pluginType}):', error);
                     // Return original data on error to prevent chain breakage
                     return data;
                 }`
            );
            this.pluginProcessors.set(pluginType, compiledFunction);
            this.pluginProcessorSources.set(pluginType, processorFunction);
            this.processorRegistrationErrors.delete(pluginType);
            this.reportedMissingProcessors.delete(pluginType);
            // console.log(`Registered processor for type: ${pluginType}`);
        } catch (error) {
             console.error(`Failed to compile processor function for ${pluginType}:`, error);
             this.pluginProcessors.delete(pluginType);
             this.pluginProcessorSources.delete(pluginType);
             this.processorRegistrationErrors.add(pluginType);
        }
    }

    prepareSpectrumAnalyzerContext(pluginConfig) {
        if ((pluginConfig?.type === 'SpectrumAnalyzerPlugin' || pluginConfig?.type === 'SpectrogramPlugin' ||
            pluginConfig?.type === 'ChromaSpiralPlugin') &&
            typeof globalThis.MultiresSpectrum === 'function') {
            if (!this.hqPacketPool) {
                this.hqPacketPool = Array.from({ length: ET_DSP_PACKET_POOL_SIZE }, () => {
                    const bytes = new Uint8Array(ET_HQ_TELEMETRY_BYTES);
                    return { bytes, header: new DataView(bytes.buffer) };
                });
            }
            let context = this.pluginContexts.get(pluginConfig.id);
            if (!context) {
                context = {};
                this.pluginContexts.set(pluginConfig.id, context);
            }
            globalThis.MultiresSpectrum.prepare(context, sampleRate,
                pluginConfig.type === 'SpectrogramPlugin' ? 5 : 4);
        }
    }

    normalizePluginConfig(pluginConfig, previousPlugin = null) {
        const params = pluginConfig?.parameters ?? {};
        const networkMarker = pluginConfig?.type === 'NetworkSendPlugin' || pluginConfig?.type === 'NetworkReceivePlugin';
        this.prepareSpectrumAnalyzerContext(pluginConfig);
        return {
            ...pluginConfig,
            inputBus: networkMarker ? 0 : (params.inputBus ?? pluginConfig?.inputBus ?? 0),
            outputBus: networkMarker ? 0 : (params.outputBus ?? pluginConfig?.outputBus ?? 0),
            channel: networkMarker ? null : (params.channel ?? pluginConfig?.channel ?? null),
            // Partial updates omit the flag; only an explicit false clears it.
            assetPending: pluginConfig?.assetPending ?? previousPlugin?.assetPending === true,
            executionCapabilities: typeof __EFFECTUNE_WASM_ONLY__ !== 'undefined' && __EFFECTUNE_WASM_ONLY__
                ? { ...pluginConfig?.executionCapabilities, requiresWasm: pluginConfig?.type !== 'SectionPlugin' }
                : pluginConfig?.executionCapabilities ?? previousPlugin?.executionCapabilities ?? null
        };
    }

    captureVisualizerTap(output, channelCount, frameCount, blockStartFrame) {
        // While the L0 stage is active the final stage taps its output instead.
        if (this.networkOutput?.delayBuffer) return;
        this.tapVisualizerInstances(output, channelCount, frameCount, blockStartFrame);
    }

    tapVisualizerInstances(output, channelCount, frameCount, blockStartFrame) {
        if (!this.dspLive || this.visualizerInstances.size === 0 ||
            frameCount > this.maxFrameCount) return;
        const scratch = this.bufferPool?.stereo;
        if (!scratch || scratch.length < 2 * frameCount) return;
        const ptr = this.dspBinding.pointerForArenaView(scratch);
        if (ptr === null) return;
        for (const [tapId, entry] of this.visualizerInstances) {
            const [left, right] = entry.channels;
            const leftData = left >= 0 && left < channelCount ? output[left] : null;
            const rightData = right >= 0 && right < channelCount ? output[right] : null;
            const gain = entry.gain;
            for (let frame = 0; frame < frameCount; frame++) {
                scratch[frame] = (leftData?.[frame] || 0) * gain;
                scratch[frameCount + frame] = (rightData?.[frame] || 0) * gain;
            }
            try {
                const time = blockStartFrame / (this.dspSampleRate || globalThis.sampleRate);
                const status = ET_STREAM_BOUNDARY_TIMING[entry.type] === 'exact'
                    ? this.processExactStreamBlock(tapId, entry, ptr, 2, frameCount, time,
                        this.visualizerTapInputDelay())
                    : this.dspBinding.instanceProcess(entry.id, ptr, 2, frameCount, time);
                if (status !== 0) {
                    this.dspBinding.destroyInstance(entry.id);
                    this.visualizerInstances.delete(tapId);
                    this.reportDspFailure(`visualizer:${tapId}`, `status ${status}`);
                }
            } catch (error) {
                this.failDspEngine('runtime', error?.message || String(error));
                break;
            }
        }
        this.visualizerTapNeedsPump = true;
    }

    // Next pipeline state = f(current state, message). Plugin objects that
    // the message does not touch are kept by identity so adoption and the
    // candidate plan can tell untouched nodes from replaced ones.
    nextPluginState(data) {
        const plugins = this.plugins;
        let next = plugins;
        let masterBypass = this.masterBypass;
        let outputDelaySamples = this.outputDelaySamples;
        const replace = (config) => {
            const index = next.findIndex(plugin => plugin.id === config?.id);
            if (index === -1) return index;
            if (next === plugins) next = plugins.slice();
            next[index] = this.normalizePluginConfig(config, plugins[index]);
            return index;
        };
        switch (data.type) {
            case 'updatePlugin':
                replace(data.plugin);
                break;
            case 'batchUpdatePlugins':
                for (const config of data.plugins || []) replace(config);
                break;
            case 'updatePlugins':
                next = data.plugins.map(config => this.normalizePluginConfig(config));
                masterBypass = data.masterBypass ?? false;
                break;
            case 'addPlugin': {
                if (!data.plugin) break;
                if (replace(data.plugin) !== -1) break;
                const index = Number.isInteger(data.index)
                    ? (data.index < 0 ? 0 : (data.index > plugins.length ? plugins.length : data.index))
                    : plugins.length;
                next = plugins.slice();
                next.splice(index, 0, this.normalizePluginConfig(data.plugin));
                break;
            }
            case 'removePlugin':
                next = plugins.filter(plugin => plugin.id !== data.pluginId);
                break;
            case 'reorderPlugin': {
                const from = data.fromIndex;
                if (!Number.isInteger(from) || !Number.isInteger(data.toIndex) ||
                    from < 0 || from >= plugins.length) break;
                const to = data.toIndex < 0 ? 0
                    : (data.toIndex >= plugins.length ? plugins.length - 1 : data.toIndex);
                next = plugins.slice();
                next.splice(to, 0, next.splice(from, 1)[0]);
                break;
            }
            case 'reset':
                next = [];
                masterBypass = false;
                outputDelaySamples = 0;
                break;
            case 'setOutputDelay':
                outputDelaySamples = this.normalizeOutputDelay(data.samples);
                break;
        }
        return { plugins: next, masterBypass, outputDelaySamples };
    }

    adoptPluginState({ plugins, masterBypass }) {
        ++this.dspExecutionGeneration;
        this.masterBypass = masterBypass;
        this.dspPipelineReady = false;
        const previous = this.plugins;
        this.plugins = plugins;
        try {
            for (const plugin of previous) {
                if (!plugins.some(candidate => candidate.id === plugin.id)) this.forgetPlugin(plugin.id);
            }
            for (const plugin of plugins) {
                if (!previous.includes(plugin)) this.reconcileDspPluginSafely(plugin);
            }
        } finally {
            this.refreshDspPipeline();
            this.publishWasmOnlyExecutionStates();
        }
    }

    forgetPlugin(pluginId) {
        this.pluginContexts.delete(pluginId);
        this.spectrumTapRoute.delete(pluginId);
        this.spectrumTaps.delete(pluginId);
        this.spectrumTapState.delete(pluginId);
        this.dspAssetCache.delete(pluginId);
        this.dspAssetStates.delete(pluginId);
        this.dspAssetStateRevisions.delete(pluginId);
        this.dspAssetStateReplayEpochs.delete(pluginId);
        for (const [key, deferred] of this.dspDeferredAssetStages) {
            if (deferred.pluginId === pluginId) this.dspDeferredAssetStages.delete(key);
        }
        try {
            this.destroyDspInstance(pluginId);
        } catch (error) {
            this.failDspEngine('reconcile', error?.message || String(error));
        }
    }

    // M: would applying this message be audible as a discontinuity?
    mutationDiscontinuity(data) {
        switch (data.type) {
            case 'setNetworkReceiveSession': return true;
            case 'setNetworkOutputLocalDelay': return false;
            case 'dspEnableTypes': {
                if (!this.dspLive) return false;
                const types = new Set((Array.isArray(data.types) ? data.types : [])
                    .filter(type => !this.dspFailedTypes.has(type)));
                return this.plugins.some(plugin => plugin.enabled &&
                    types.has(plugin.type) !== this.dspEnabledTypes.has(plugin.type));
            }
            case 'dspModule':
                return this.dspLive && this.plugins.some(plugin =>
                    plugin.enabled && this.wasmInstances.get(plugin.id)?.ready === true);
        }
        const next = this.nextPluginState(data);
        if (next.masterBypass !== this.masterBypass) return true;
        // The bypass dry copy runs no plugin and no output delay.
        if (this.masterBypass) return false;
        if (data.type === 'updatePlugins' && data.gate === true) return true;
        if (next.outputDelaySamples !== this.outputDelaySamples) return true;
        if (next.plugins === this.plugins) return false;
        const isNetworkMarker = plugin => plugin.type === 'NetworkSendPlugin' || plugin.type === 'NetworkReceivePlugin';
        if ((next.plugins.some(isNetworkMarker) || this.plugins.some(isNetworkMarker)) &&
            JSON.stringify(this.networkRouting(next.plugins)) !== JSON.stringify(this.networkRouting(this.plugins))) return true;
        return this.candidatePlanDiscontinuity(next.plugins);
    }

    // Builds the plan the candidate list would produce. Instances of changed
    // nodes receive the candidate parameters so the latency they report is
    // the candidate's; when the gate must close, the current parameters are
    // stacked back until the queued message is applied at gain 0.
    candidatePlanDiscontinuity(plugins) {
        const restore = [];
        for (const plugin of plugins) {
            if (this.plugins.includes(plugin)) continue;
            // Keep the current instance running until an unsupported route is adopted.
            if (pluginExecutionUnsupportedReason(plugin, this.dspSampleRate, this.outputChannelCount)) continue;
            const previous = this.plugins.find(candidate => candidate.id === plugin.id);
            if (previous && (previous.type !== plugin.type || (
                previous.wasmParams === plugin.wasmParams &&
                previous.wasmParamsHash === plugin.wasmParamsHash &&
                previous.wasmParamBytes === plugin.wasmParamBytes &&
                !pluginExecutionUnsupportedReason(previous, this.dspSampleRate, this.outputChannelCount)))) continue;
            this.reconcileDspPluginSafely(plugin);
            if (previous) restore.push(previous);
        }
        const admissions = this.captureJsFallbackAdmissions(plugins).admissions;
        const snapshot = this.captureExecutionLatencySnapshot(plugins, admissions);
        const candidate = this.computeDspLatencyPlan(
            plugins, snapshot, admissions, this.dspLatencyPlan, false);
        const discontinuous = this.latencyPlansDiffer(this.dspLatencyPlan, candidate, true) ||
            this.silentInsert(plugins, snapshot, admissions);
        if (discontinuous) {
            for (const plugin of restore) this.reconcileDspPluginSafely(plugin);
        }
        return discontinuous;
    }

    // A new executing instance outputs silence right after insertion when it
    // primes a latency buffer (even in place of an equal-latency instance,
    // which leaves the plan unchanged), still awaits its asset, or is an FIR
    // Crossover on a route other than a stereo pair whose asset is not active
    // yet. No latency plan shows any of these.
    silentInsert(plugins, snapshot, admissions) {
        let sectionEnabled = true;
        for (const plugin of plugins) {
            if (plugin.type === 'SectionPlugin') {
                sectionEnabled = Boolean(plugin.enabled);
                continue;
            }
            if (!plugin.enabled || !sectionEnabled || !this.isNewInstance(plugin, this.plugins) ||
                this.isPluginExecutionBypassed(plugin, admissions)) continue;
            if (snapshot.get(plugin.id) > 0 || this.awaitsAsset(plugin)) return true;
            if (plugin.type !== 'FIRCrossoverPlugin') continue;
            const selection = workletRoutingSelection(plugin.channel, this.outputChannelCount);
            if (!selection || selection.requiredChannels === 2) continue;
            const entry = this.wasmInstances.get(plugin.id);
            const state = entry
                ? this.dspBinding.instanceAssetState(entry.id, 0)
                : (this.dspAssetStates.get(plugin.id)?.get(0) ?? 0);
            if ((state & 0xff) !== 3) return true;
        }
        return false;
    }

    // An instance is new to the output when its node was absent or of another
    // type, or, given the previously ready WASM ids, when this change swapped
    // its execution to a newly ready WASM instance (JS to WASM).
    isNewInstance(plugin, plugins, previousReady = null) {
        const previous = plugins.find(candidate => candidate.id === plugin.id);
        return !previous || previous.type !== plugin.type ||
            (previousReady !== null && !previousReady.has(plugin.id));
    }

    readyWasmInstanceIds() {
        const ids = new Set();
        if (!this.dspLive) return ids;
        for (const [id, entry] of this.wasmInstances) {
            if (entry.ready === true) ids.add(id);
        }
        return ids;
    }

    // Allocation-free: a ready instance whose asset is staged or preparing,
    // or that the main thread still reports as resolving one.
    awaitsAsset(plugin) {
        if (!this.dspLive || this.wasmInstances.get(plugin.id)?.ready !== true) return false;
        const state = (this.dspAssetStates.get(plugin.id)?.get(0) ?? 0) & 0xff;
        return state === 1 || state === 2 || (state === 0 && plugin.assetPending === true);
    }

    // Records the executing instances a transition inserted that still await
    // their asset; settling holds until each one settles or the cap expires.
    holdAssetInserts(previousPlugins, previousReady) {
        const transition = this.transition;
        if (this.masterBypass) return;
        let sectionEnabled = true;
        for (const plugin of this.plugins) {
            if (plugin.type === 'SectionPlugin') {
                sectionEnabled = Boolean(plugin.enabled);
                continue;
            }
            if (!plugin.enabled || !sectionEnabled || !this.isNewInstance(plugin, previousPlugins, previousReady) ||
                !this.awaitsAsset(plugin) || transition.assetHolds.includes(plugin.id)) continue;
            if (transition.assetHolds.length === 0) transition.assetHoldStart = this.currentFrame;
            transition.assetHolds.push(plugin.id);
        }
    }

    releaseAssetHold(pluginId) {
        const holds = this.transition.assetHolds;
        const index = holds.indexOf(pluginId);
        if (index !== -1) holds.splice(index, 1);
    }

    // Per settling block, allocation-free. Holds end on ACTIVE or ERROR,
    // pending cleared, disable, removal, master bypass, or the time cap.
    isAssetHoldActive() {
        const transition = this.transition;
        const holds = transition.assetHolds;
        const cap = ASSET_HOLD_SECONDS * (this.dspSampleRate || globalThis.sampleRate);
        if (!this.masterBypass && this.currentFrame - transition.assetHoldStart < cap) {
            let sectionEnabled = true;
            for (const plugin of this.plugins) {
                if (plugin.type === 'SectionPlugin') {
                    sectionEnabled = Boolean(plugin.enabled);
                    continue;
                }
                if (plugin.enabled && sectionEnabled && holds.includes(plugin.id) &&
                    this.awaitsAsset(plugin)) return true;
            }
        }
        holds.length = 0;
        return false;
    }

    wasmOnlyExecutionState(plugin, engineStopped = false, admissions = this.jsFallbackAdmissions) {
        if (engineStopped) return { state: 'bypassed', reason: 'engineStopped' };
        const capacityExceeded = !this.isJsFallbackAdmitted(plugin, admissions);
        const entry = this.dspLive ? this.wasmInstances.get(plugin.id) : null;
        if (capacityExceeded) {
            if (entry?.ready) return { state: 'active', reason: null };
            return this.dspExecutionInitializing
                ? { state: 'pending', reason: null }
                : { state: 'bypassed', reason: 'jsFallbackCapacityExceeded' };
        }
        if (this.dspExecutionInitializing) return { state: 'pending', reason: null };
        if (this.dspFailedTypes.has(plugin.type)) {
            return { state: 'bypassed', reason: 'runtimeFallback' };
        }
        const executionUnsupportedReason = pluginExecutionUnsupportedReason(
            plugin,
            this.dspSampleRate,
            this.outputChannelCount
        );
        if (executionUnsupportedReason) {
            return { state: 'bypassed', reason: executionUnsupportedReason };
        }
        if (this.dspExecutionRuntimeFallbacks.has(plugin.id)) {
            return { state: 'bypassed', reason: 'runtimeFallback' };
        }
        if (!this.dspEnableTypesReceived) return { state: 'pending', reason: null };
        if (!this.dspEnabledTypes.has(plugin.type)) {
            return { state: 'bypassed', reason: 'rolloutDisabled' };
        }
        if (!this.dspLive || !this.wasmKernels.has(plugin.type)) {
            return { state: 'bypassed', reason: 'wasmUnavailable' };
        }
        return entry?.ready
            ? { state: 'active', reason: null }
            : { state: 'pending', reason: null };
    }

    isPluginExecutionBypassed(plugin, admissions = this.jsFallbackAdmissions) {
        if (this.isDisplayDspExecutionBypassed(plugin)) return true;
        if (!this.isJsFallbackAdmitted(plugin, admissions)) {
            const entry = this.dspLive ? this.wasmInstances.get(plugin.id) : null;
            if (!entry?.ready) return true;
        }
        return requiresWasmExecution(plugin)
            ? this.wasmOnlyExecutionState(plugin, false, admissions).state !== 'active'
            : pluginExecutionUnsupportedReason(
                plugin,
                this.dspSampleRate,
                this.outputChannelCount
            ) !== null;
    }

    // A Rhythm Analyzer with its metronome click on writes audio, so it is not display-only.
    isDisplayOnlyDsp(plugin) {
        return this.isPureDisplayDsp(plugin) && !this.noteAnalysisProducers?.has(plugin.id);
    }

    isPureDisplayDsp(plugin) {
        return DISPLAY_ONLY_DSP_TYPES.has(plugin?.type) &&
            !(plugin.type === 'RhythmAnalyzerPlugin' && plugin.parameters?.ck === true);
    }

    isDisplayDspExecutionBypassed(plugin) {
        return this.powerPolicy.displayDspBypassed === true && this.isDisplayOnlyDsp(plugin);
    }

    isSpectrumTapAcquisitionActive() {
        return this.powerPolicy.displayDspBypassed !== true && this.spectrumTaps.size !== 0;
    }

    isSpectrumTapRoutingActive() {
        return this.powerPolicy.displayDspBypassed !== true && this.spectrumTapRoute.size !== 0;
    }

    hasActiveDisplayDspExecutionBypass(bypassed = this.powerPolicy.displayDspBypassed) {
        if (bypassed !== true) return false;
        let insideSection = false;
        let sectionEnabled = true;
        for (const plugin of (this.executionPlugins || this.plugins)) {
            if (plugin.type === 'SectionPlugin') {
                insideSection = true;
                sectionEnabled = Boolean(plugin.enabled);
                continue;
            }
            if (!plugin.enabled || (insideSection && !sectionEnabled)) continue;
            if (this.isDisplayOnlyDsp(plugin)) return true;
        }
        return false;
    }

    publishWasmOnlyExecutionStates(force = false, engineStopped = false) {
        const activeIds = new Set();
        for (const plugin of this.plugins) {
            const reportsOptionalDspState = plugin?.wasmParams instanceof Float32Array;
            const reportsCapacityState = plugin?.executionCapabilities?.jsFallbackCapacity &&
                typeof plugin.executionCapabilities.jsFallbackCapacity === 'object';
            if (!requiresWasmExecution(plugin) && !reportsOptionalDspState &&
                !reportsCapacityState) continue;
            activeIds.add(plugin.id);
            const status = this.wasmOnlyExecutionState(plugin, engineStopped);
            const key = `${status.state}:${status.reason || ''}:${this.dspExecutionGeneration}`;
            if (!force && this.dspExecutionStates.get(plugin.id) === key) continue;
            this.dspExecutionStates.set(plugin.id, key);
            this.port.postMessage({
                type: 'dspExecutionState',
                pluginId: plugin.id,
                pluginType: plugin.type,
                state: status.state,
                reason: status.reason,
                jsFallbackSampleChannels: this.jsFallbackSampleChannelCosts.get(plugin.id) || 0,
                sampleRate: this.dspSampleRate || globalThis.sampleRate,
                generation: this.dspExecutionGeneration
            });
        }
        for (const pluginId of this.dspExecutionStates.keys()) {
            if (!activeIds.has(pluginId)) this.dspExecutionStates.delete(pluginId);
        }
    }

    _addDenormalNoise(audio, channelCount, frameCount, frameOrigin) {
        const first = (frameOrigin & 1) === 0
            ? ET_DENORMAL_NOISE_AMPLITUDE
            : -ET_DENORMAL_NOISE_AMPLITUDE;
        for (let channel = 0; channel < channelCount; channel++) {
            const offset = channel * frameCount;
            let noise = first;
            for (let frame = 0; frame < frameCount; frame++) {
                audio[offset + frame] += noise;
                noise = -noise;
            }
        }
    }

    _prepareDenormalProtectedInput(audio, channelCount, frameCount, frameOrigin, addNoise) {
        const first = (frameOrigin & 1) === 0
            ? ET_DENORMAL_NOISE_AMPLITUDE
            : -ET_DENORMAL_NOISE_AMPLITUDE;
        for (let channel = 0; channel < channelCount; channel++) {
            const offset = channel * frameCount;
            let noise = first;
            for (let frame = 0; frame < frameCount; frame++) {
                const sample = offset + frame;
                const input = audio[sample];
                const canonical = input >= -ET_DENORMAL_NOISE_OUTPUT_LIMIT &&
                    input <= ET_DENORMAL_NOISE_OUTPUT_LIMIT ? 0 : input;
                audio[sample] = addNoise ? canonical + noise : canonical;
                noise = -noise;
            }
        }
    }

    _measurePowerWithDcBlock(channels, previousX, previousY, blockSize, frameOrigin, result) {
        const power = this.powerPolicy;
        const channelCount = channels.length < previousX.length ? channels.length : previousX.length;
        let maximumChannelPower = 0;
        let maximumPeakPower = 0;
        let nonFiniteSeen = false;
        const r = power.dcBlockerR;
        for (let channel = 0; channel < channelCount; channel++) {
            const channelData = channels[channel];
            if (!channelData) continue;
            let xPrev = previousX[channel];
            let yPrev = previousY[channel];
            let channelSumSquares = 0;
            const frames = channelData.length < blockSize ? channelData.length : blockSize;
            let noise = (frameOrigin & 1) === 0
                ? ET_DENORMAL_NOISE_AMPLITUDE
                : -ET_DENORMAL_NOISE_AMPLITUDE;
            for (let frame = 0; frame < frames; frame++) {
                const x = channelData[frame];
                if (!Number.isFinite(x)) nonFiniteSeen = true;
                const finiteX = Number.isFinite(x) ? x : 0;
                const detectorX = finiteX + noise;
                let y = detectorX - xPrev + r * yPrev;
                if (!Number.isFinite(y)) {
                    nonFiniteSeen = true;
                    y = 0;
                }
                xPrev = detectorX;
                yPrev = y;
                const square = y * y;
                channelSumSquares += square;
                const rawSquare = finiteX * finiteX;
                if (rawSquare > maximumPeakPower) maximumPeakPower = rawSquare;
                noise = -noise;
            }
            previousX[channel] = xPrev;
            previousY[channel] = yPrev;
            const channelPower = frames > 0 ? channelSumSquares / frames : 0;
            if (channelPower > maximumChannelPower) maximumChannelPower = channelPower;
        }
        result[0] = maximumChannelPower;
        result[1] = maximumPeakPower;
        result[2] = nonFiniteSeen ? 1 : 0;
        return maximumChannelPower;
    }

    _copyPowerInput(input, output) {
        const channelsToCopy = input.length < output.length ? input.length : output.length;
        for (let channel = 0; channel < channelsToCopy; channel++) output[channel].set(input[channel]);
        for (let channel = channelsToCopy; channel < output.length; channel++) output[channel].fill(0);
    }

    _zeroPowerOutput(output) {
        for (let channel = 0; channel < output.length; channel++) output[channel].fill(0);
    }

    _beginPowerRender() {
        const power = this.powerPolicy;
        power.renderSequence++;
        power.counters.renderQuanta++;
        power.counters.detectorQuanta++;
    }

    _publishPowerObservation(inputActive, outputActive, eventReason = null) {
        const power = this.powerPolicy;
        const edgeChanged = power.lastReportedInputActive !== inputActive ||
            power.lastReportedOutputActive !== outputActive || power.lastReportedMidiPending !== this.midiPendingDemand ||
            power.lastReportedSfzPending !== this.sfzPendingDemand ||
            power.lastReportedSfzRuntimeRevision !== (this.sfzRuntimeRevision ?? 0);
        const observationRequestId = power.pendingObservationRequestId;
        const heartbeatDue = this.currentFrame - power.lastHeartbeatFrame >= globalThis.sampleRate;
        if (!edgeChanged && observationRequestId === null && !heartbeatDue && !eventReason) return;

        const type = heartbeatDue && !edgeChanged && observationRequestId === null && !eventReason
            ? 'powerHeartbeat'
            : 'powerObservation';
        this.port.postMessage({
            type,
            observationRequestId,
            reason: eventReason,
            state: power.state,
            processingDirective: power.processingDirective,
            inputActive,
            outputActive,
            midiPending: this.midiPendingDemand === true,
            midiGeneration: this.midiScheduler?.generation ?? 0,
            sfzPending: this.sfzPendingDemand === true,
            sfzRuntimeRevision: this.sfzRuntimeRevision ?? 0,
            inputPower: power.inputPowerEwma,
            outputPower: power.outputPowerEwma,
            workletGraphGeneration: power.workletGraphGeneration,
            topologyRevision: power.topologyRevision,
            commandId: power.commandId,
            skipEpoch: power.skipEpoch,
            renderSequence: power.renderSequence,
            skippedFrameCount: power.skippedFrameCount,
            automaticMonitoringArm: { ...power.arm },
            monitoringFastWakeEligible: power.monitoringFastWakeEligible,
            monitoringFastWakeBlockerReason: power.monitoringFastWakeBlockerReason,
            counters: { ...power.counters }
        });
        power.lastReportedInputActive = inputActive;
        power.lastReportedOutputActive = outputActive;
        power.lastReportedMidiPending = this.midiPendingDemand;
        power.lastReportedSfzPending = this.sfzPendingDemand;
        power.lastReportedSfzRuntimeRevision = this.sfzRuntimeRevision ?? 0;
        power.pendingObservationRequestId = null;
        if (heartbeatDue) power.lastHeartbeatFrame = this.currentFrame;
    }

    _finishPowerRender(
        inputPower,
        outputPower,
        blockSize,
        eventReason = null,
        fullDspRenderCompleted = true
    ) {
        this.updateMidiPendingDemand();
        const power = this.powerPolicy;
        const alpha = 1 - Math.exp(-blockSize / (globalThis.sampleRate * 2));
        const inputFinite = Number.isFinite(inputPower);
        const outputFinite = Number.isFinite(outputPower);
        if (inputFinite) {
            const detectorPower = inputPower + ET_DENORMAL_NOISE_POWER;
            power.inputPowerEwma += alpha * (detectorPower - power.inputPowerEwma);
        }
        if (outputFinite) {
            const detectorPower = outputPower + ET_DENORMAL_NOISE_POWER;
            power.outputPowerEwma += alpha * (detectorPower - power.outputPowerEwma);
        }
        const inputActive = !inputFinite || power.inputPowerEwma > power.silenceThresholdPower;
        const outputActive = !outputFinite || power.outputPowerEwma > power.silenceThresholdPower;

        if (inputActive || outputActive) {
            this.sfzPowerActivityEpoch = (this.sfzPowerActivityEpoch ?? 0) + 1;
            this.cancelSfzPowerCheckpoint();
            power.silentSinceFrame = null;
            power.monitoringPreparationPending = false;
        } else if (power.silentSinceFrame === null) {
            power.silentSinceFrame = this.currentFrame - blockSize;
        }

        const skipTransportRendered = power.processingDirective === 'force-monitoring' ||
            power.processingDirective === 'zero-output-transport' ||
            power.processingDirective === 'bypass-transport';
        if (power.pendingFirstRenderCommandId !== null &&
            (fullDspRenderCompleted || skipTransportRendered)) {
            this.port.postMessage({
                type: 'powerFirstRender',
                commandId: power.pendingFirstRenderCommandId,
                skipEpoch: power.skipEpoch,
                state: power.state,
                processingDirective: power.processingDirective,
                inputActive,
                outputActive,
                midiPending: this.midiPendingDemand === true,
                midiGeneration: this.midiScheduler?.generation ?? 0,
                sfzPending: this.sfzPendingDemand === true,
                sfzRuntimeRevision: this.sfzRuntimeRevision ?? 0,
                workletGraphGeneration: power.workletGraphGeneration,
                topologyRevision: power.topologyRevision,
                renderSequence: power.renderSequence,
                skippedFrameCount: power.skippedFrameCount
            });
            power.pendingFirstRenderCommandId = null;
        }

        if (fullDspRenderCompleted && !this.midiPendingDemand && !this.sfzPendingDemand && power.arm.state === 'armed' &&
            power.processingDirective === 'allow-automatic') {
            power.inputSilentFrames = inputActive ? 0 : power.inputSilentFrames + blockSize;
            power.outputSilentFrames = outputActive ? 0 : power.outputSilentFrames + blockSize;
            if (!inputActive && !outputActive &&
                power.inputSilentFrames >= power.silenceFramesRequired &&
                power.outputSilentFrames >= power.silenceFramesRequired) {
                if (power.monitoringPreparationRequired &&
                    !power.monitoringPreparationPending) {
                    let prepared = false;
                    try {
                        prepared = this._prepareAutomaticMonitoringState();
                    } catch (_) {
                        prepared = false;
                    }
                    if (prepared === 'pending') {
                        eventReason = 'sfz-checkpoint-pending';
                    } else if (prepared) {
                        // The next full-process quantum recreates and warms any
                        // reset JS/WASM state before monitoring can begin.
                        power.monitoringPreparationPending = true;
                        eventReason = 'automatic-preparation';
                    } else {
                        power.monitoringFastWakeEligible = false;
                        power.monitoringFastWakeBlockerReason =
                            'temporal-preparation-runtime-failed';
                        power.counters.monitoringRuntimeFailures++;
                        power.processingDirective = 'full-process';
                        this._disarmAutomaticMonitoring();
                        eventReason = 'temporal-preparation-runtime-failed';
                    }
                } else {
                    power.monitoringPreparationPending = false;
                    power.state = 'monitoring';
                    power.processingDirective = 'allow-automatic';
                    power.arm.state = 'consumed';
                    power.lastConsumedSkipEpoch = power.arm.skipEpoch;
                    power.skippedFrameCount = 0;
                    power.skippedFrameRemainder = 0;
                    power.skipSampleRate = globalThis.sampleRate;
                    eventReason = 'automatic-silence';
                }
            }
        }
        if (eventReason === null && power.pendingPowerEventReason !== null) {
            eventReason = power.pendingPowerEventReason;
            power.pendingPowerEventReason = null;
        } else if (power.pendingConfigWake && eventReason === null) {
            power.pendingConfigWake = false;
            eventReason = 'config-wake';
        }
        if (fullDspRenderCompleted && power.state === 'active' &&
            power.processingDirective === 'full-process') {
            power.activeFullProcessSettled = true;
        }
        this._publishPowerObservation(inputActive, outputActive, eventReason);
    }

    _finishPowerFullProcess(input, output, inputPower, blockSize, forceDryOutput, runtime = 'js') {
        const power = this.powerPolicy;
        power.counters.fullProcessQuanta++;
        if (runtime === 'wasm') power.counters.fullWasmProcessQuanta++;
        else if (runtime === 'js') power.counters.fullJsProcessQuanta++;
        if (forceDryOutput) {
            this._copyPowerInput(input, output);
            this.captureVisualizerTap(output, this.outputChannelCount, blockSize, this.currentFrame);
        }
        const outputPower = this._measurePowerWithDcBlock(
            output,
            power.outputDcX,
            power.outputDcY,
            blockSize,
            this.currentFrame - blockSize,
            power.outputDetectorResult
        );
        const safeOutputPower = power.outputDetectorResult[2] === 1
            ? Number.POSITIVE_INFINITY
            : outputPower;
        this._finishPowerRender(inputPower, safeOutputPower, blockSize);
    }

    clearAudioProcessingOverload() {
        this.processingOverloadCreditMs = this.processingOverloadHeadroomMs;
        if (!this.processingOverloadActive) return;
        this.processingOverloadActive = false;
        this.port.postMessage({ type: 'audioProcessingOverload', active: false });
    }

    setAudioProcessingOverloadMonitoring(enabled, delaySeconds = 0, headroomMs = 0) {
        this.processingOverloadMonitoringEnabled = enabled;
        this.processingOverloadHeadroomMs = Number.isFinite(headroomMs) && headroomMs > 0
            ? Math.min(
                AUDIO_PROCESSING_OVERLOAD_MAX_HEADROOM_MS,
                Math.max(AUDIO_PROCESSING_OVERLOAD_MIN_HEADROOM_MS, headroomMs)
            )
            : AUDIO_PROCESSING_OVERLOAD_DEFAULT_HEADROOM_MS;
        this.processingOverloadMonitoringStartFrame = enabled
            ? this.currentFrame + Math.ceil(
                globalThis.sampleRate * (
                    Number.isFinite(delaySeconds) && delaySeconds > 0 ? delaySeconds : 0
                )
            )
            : Number.POSITIVE_INFINITY;
        this.processingOverloadLastReportFrame = Number.NEGATIVE_INFINITY;
        this.clearAudioProcessingOverload();
    }

    isAudioProcessingOverloadMonitoringActive() {
        return this.processingOverloadMonitoringEnabled &&
            this.currentFrame >= this.processingOverloadMonitoringStartFrame;
    }

    audioProcessingClockNow() {
        const performanceRef = globalThis.performance;
        return typeof performanceRef?.now === 'function'
            ? performanceRef.now()
            : Date.now();
    }

    finishPipelineCpuMeasurement(startedAt, blockSize) {
        const sampleRate = globalThis.sampleRate;
        if (!Number.isFinite(startedAt) || !Number.isInteger(blockSize) || blockSize <= 0 ||
            !Number.isFinite(sampleRate) || sampleRate <= 0) return;

        const elapsedMs = this.audioProcessingClockNow() - startedAt;
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return;

        this.pipelineCpuFrames += blockSize;
        this.pipelineCpuElapsedMs += elapsedMs;

        if (this.pipelineCpuFrames < sampleRate) return;

        const measuredAudioMs = this.pipelineCpuFrames * 1000 / sampleRate;
        this.port.postMessage({
            type: 'pipelineCpuUsage',
            average: this.pipelineCpuElapsedMs * 100 / measuredAudioMs
        });
        this.pipelineCpuFrames = 0;
        this.pipelineCpuElapsedMs = 0;
    }

    finishAudioProcessingDeadline(startedAt, blockSize, processedPlugin) {
        if (!this.isAudioProcessingOverloadMonitoringActive() ||
            !processedPlugin || this.masterBypass ||
            !Number.isFinite(startedAt)) {
            this.clearAudioProcessingOverload();
            return;
        }

        const elapsedMs = this.audioProcessingClockNow() - startedAt;
        const quantumMs = blockSize * 1000 / globalThis.sampleRate;
        if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return;

        // Leaky bucket: a quantum finishing early refills the buffer headroom it
        // borrows from, a quantum running long drains it. Both ends are clamped
        // so recovery after a long stall stays bounded.
        const headroomMs = this.processingOverloadHeadroomMs;
        const creditMs = Math.min(
            headroomMs,
            Math.max(-headroomMs, this.processingOverloadCreditMs + quantumMs - elapsedMs)
        );
        this.processingOverloadCreditMs = creditMs;

        if (creditMs >= headroomMs) {
            // Headroom fully restored: the pipeline is comfortably in budget.
            if (this.processingOverloadActive) {
                this.processingOverloadActive = false;
                this.port.postMessage({ type: 'audioProcessingOverload', active: false });
            }
            return;
        }
        if (creditMs > 0) return;

        const heartbeatFrames = globalThis.sampleRate *
            AUDIO_PROCESSING_OVERLOAD_HEARTBEAT_SECONDS;
        if (!this.processingOverloadActive ||
            this.currentFrame - this.processingOverloadLastReportFrame >= heartbeatFrames) {
            this.processingOverloadActive = true;
            this.processingOverloadLastReportFrame = this.currentFrame;
            this.port.postMessage({ type: 'audioProcessingOverload', active: true });
        }
    }

    process(inputs, outputs, parameters) {
        const inputBlockSize = inputs?.[0]?.[0]?.length;
        const outputBlockSize = outputs?.[0]?.[0]?.length;
        const blockSize = inputBlockSize || outputBlockSize || ET_DSP_DEFAULT_MAX_FRAMES;
        const startedAt = this.audioProcessingClockNow();
        const blockStart = this.currentFrame;
        // Every packet from this quantum uses the same native-to-context time origin,
        // including EOF packets drained before or after the transport commit.
        this.telemetryContextFrameOffset = globalThis.currentFrame - blockStart;
        this.lastBlockPowerSkipped = false;
        this.lastBlockZeroOutput = false;
        this.networkTapCaptured = false;
        this.blockNetworkReceiveActive = this.networkReceiveSession.active;
        this.blockNetworkSendId = this.networkSendId;
        this.blockNetworkRouteRevision = this.networkTapRevision;
        // A seek owns the MIDI scheduler's accepted start frame. Promote it to
        // the context clock only when that frame enters a render quantum.
        if ((inputBlockSize || outputBlockSize) && this.midiHarmonySeekFrame !== null &&
            this.midiHarmonySeekFrame < blockStart + blockSize) {
            this.reserveStreamBoundary('harmony', this.midiHarmonySeekFrame + this.telemetryContextFrameOffset);
            this.midiHarmonySeekFrame = null;
        }
        if (this.streamBoundaries.length) this.applyStreamBoundaries(blockSize);
        if (inputBlockSize || outputBlockSize) this.processMidiTransport(blockStart, blockSize);
        const keepAlive = this.processPipeline(inputs, outputs, parameters);
        // Spectrum taps detect skipped quanta with this counter. The context frame is not
        // usable for that: it can repeat and then jump while the rendered audio stays continuous.
        this.spectrumTapQuantum++;
        const completedFrames = outputBlockSize || inputBlockSize || 0;
        if (completedFrames && this.commitMidiTransport(blockStart + completedFrames) !== false)
            this.currentFrame = blockStart + completedFrames;
        this.sfzProcessEndFrame = this.currentFrame;
        this.notifySfzSampleStreamPolls(this.sfzProcessEndFrame);
        const paused = this.midiScheduler?.finishPause(this.currentFrame);
        if (paused) this.port.postMessage({ type: 'midiPauseReady', generation: paused.generation, position: paused.position });
        if (!this.lastBlockPowerSkipped && this.hasExecutionLatencyDrift()) {
            this.refreshDspPipelineForLatencyChange();
        }
        if (this.transition.phase !== 'open') this.applyTransitionGain(outputs[0], blockStart, blockSize);
        this.processNetworkOutputStage(outputs[0], blockStart, blockSize);
        // The final-stage visualizer tap is part of the actual execution path, so the
        // completed-quantum sweep for skipped instances runs after it.
        if (this.streamBoundaries.length) this.applyStreamBoundaries(blockSize, true);
        if (this.outputReadyRequests.length !== 0) this.answerOutputReady();
        if (this.visualizerTapNeedsPump) this.pumpDspTelemetry(blockSize);
        this.finishPipelineCpuMeasurement(startedAt, blockSize);
        return keepAlive;
    }

    // The MIDI Channel setting as saved (a mask of the channels turned off), compared as an identity.
    _normalizedMidiChannel(value) {
        return Number.isFinite(value) ? Math.round(Math.min(65535, Math.max(0, value))) : 0;
    }

    observeMidiOwnership(plugin, entry, assetState, enabled) {
        const scheduler = this.midiScheduler;
        const previous = scheduler.instances.get(plugin.id);
        const channel = this._normalizedMidiChannel(plugin.parameters?.mco);
        const token = this.dspAssetCache.get(plugin.id)?.get(0)?.operationRevision ?? 0;
        const active = enabled && (assetState & 255) === 3;
        const wasActive = previous?.ownershipActive === true;
        const changed = previous && (previous.instanceId !== entry.id || previous.token !== token || previous.channel !== channel);
        const resetJoin = !changed && previous?.clockOrigin !== null && previous?.clockOrigin !== undefined;
        const state = scheduler.register(plugin.id, entry.id, token, channel);
        const restored = entry.sfzRuntimeFrozen && !entry.sfzRuntimeFrozen.fresh;
        state.ownershipActive = active && (!changed && wasActive || restored || this.isSfzInstrumentJoinReady(plugin, entry));
        if (changed) state.clockOrigin = null;
        if (!active) {
            state.enabled = false;
            state.paused = true;
            state.restoring = false;
            state.forceReset = true;
            state.liveJoin = false;
        } else if (state.ownershipActive && (scheduler.playing && (!wasActive || changed) || scheduler.mode === 'resume' && state.forceReset)) {
            scheduler.joinLiveInstance(plugin.id, resetJoin);
            if (scheduler.input?.enabled) {
                state.inputHydration = ++scheduler.input.hydrationSerial;
                this.port.postMessage({ type: 'midiInputStateRequested', generation: scheduler.generation,
                    pluginId: plugin.id, token, activation: state.inputHydration });
            }
        }
        // An internal replay may temporarily lose READY while the same enabled
        // input target still owns pending events. Native delivery uses active.
        if (scheduler.input) state.enabled = enabled;
        return active;
    }

    restoreMidiCheckpoints(checkpoints) {
        for (const checkpoint of checkpoints) {
            const plugin = this.plugins.find(item => item.id === checkpoint.pluginId);
            const entry = this.wasmInstances.get(checkpoint.pluginId);
            if (!plugin || !entry) continue;
            const token = this.dspAssetCache.get(plugin.id)?.get(0)?.operationRevision ?? 0;
            this.restoreSfzRuntimeCheckpoint(checkpoint, entry);
            this.midiScheduler.register(plugin.id, entry.id, token, checkpoint.channel);
            const clockFrame = Math.round(checkpoint.clockFrame * globalThis.sampleRate / checkpoint.sampleRate);
            if (!this.midiScheduler.restoreInstanceState(plugin.id, { cursor: checkpoint.cursor, clockFrame })) {
                throw new Error('Invalid MIDI checkpoint clock');
            }
        }
    }

    setSoundFontMidiMetering(data) {
        const entry = this.wasmInstances.get(data.pluginId);
        if (entry?.type !== 'SoundFontPlayerPlugin' || entry.instanceEpoch !== data.instanceEpoch ||
            typeof data.enabled !== 'boolean') return;
        if (this.dspBinding?.instanceSetMidiMetering?.(entry.id, data.enabled) !== 0) return;
        if (data.enabled) this.soundFontMidiMeteringEntries.add(entry);
        else this.soundFontMidiMeteringEntries.delete(entry);
    }

    applySoundFontMixerAction(data) {
        const reply = { type: 'soundFontMixerActionApplied', requestId: data.requestId, ok: false };
        try {
            const plugin = this.plugins.find(item => item.id === data.pluginId);
            const entry = this.wasmInstances.get(data.pluginId);
            const asset = this.dspAssetCache.get(data.pluginId)?.get(0);
            const action = data.action;
            if (plugin?.type !== 'SoundFontPlayerPlugin' || !entry || !asset ||
                asset.operationRevision !== data.token || (asset.replayEpoch ?? null) !== (data.replayEpoch ?? null) ||
                (this.dspBinding.instanceAssetState(entry.id, 0) & 255) !== 3 ||
                !Number.isInteger(action?.channel) || action.channel < 0 || action.channel > 15) {
                throw new Error('SoundFont mixer target is not ready');
            }
            const channel = action.channel;
            let status;
            if (action.type === 'mute' || action.type === 'solo') {
                if (typeof action.value !== 'boolean') throw new Error('Invalid channel mix action');
                const code = (action.type === 'solo' ? 2 : 0) + (action.value ? 1 : 0);
                status = this.dspBinding.instanceSetMidiChannelMix(entry.id, channel, code);
            } else {
                const event = (status, data1, data2 = 0) => ({ offsetFrames: 0, status: status | channel, data1, data2 });
                let events;
                if (action.type === 'program' && Number.isInteger(action.bank) &&
                    Number.isInteger(action.program) && action.program >= 0 && action.program < 128 &&
                    action.bank >= 0 && action.bank <= 128) {
                    // Bank 128 is a drum kit: the channel is already a rhythm part, so only the
                    // program changes. A melodic bank goes in CC32 for XG and in CC0 otherwise.
                    events = action.bank === 128 ? [] : action.xg === true
                        ? [event(0xb0, 0, 0), event(0xb0, 32, action.bank)]
                        : [event(0xb0, 0, action.bank), event(0xb0, 32, 0)];
                    events.push(event(0xc0, action.program));
                } else if (action.type === 'control' && [7, 10, 11, 91, 93].includes(action.controller) &&
                    Number.isInteger(action.value) && action.value >= 0 && action.value < 128) {
                    events = [event(0xb0, action.controller, action.value)];
                } else throw new Error('Invalid SoundFont channel control');
                const clock = this.dspBinding.instanceMidiClock(entry.id);
                status = this.dspBinding.instanceSetMidiEvents(entry.id, events, clock.generation, 4096);
            }
            if (status !== 0) throw new Error(`SoundFont channel control was rejected: ${status}`);
            const state = this.midiScheduler?.instances.get(plugin.id);
            // The existing paused checkpoint must contain the edited controllers.
            if (state?.enabled && state.paused && action.type !== 'mute' && action.type !== 'solo') {
                const record = this.captureSfzRuntimeCheckpoint(plugin, entry);
                reply.checkpoints = [{ ...record, cursor: state.cursor }];
            }
            this._invalidatePowerSkipForMutation();
            reply.appliedFrame = Math.max(globalThis.currentFrame, this.currentFrame + this.telemetryContextFrameOffset);
            reply.ok = true;
        } catch (error) { console.warn('SoundFont mixer action failed:', error); }
        this.port.postMessage(reply, reply.checkpoints?.map(item => item.bytes.buffer) ?? []);
    }

    captureSfzRuntimeCheckpoint(plugin, entry, { pause = false } = {}) {
        if (!this.dspBinding?.instanceMidiClock || !entry || !plugin ||
            (this.dspBinding.instanceAssetState(entry.id, 0) & 255) !== 3) {
            throw new Error('SFZ instrument is not ready for a checkpoint');
        }
        const completedFrame = this.sfzProcessEndFrame ?? this.currentFrame;
        const frozen = entry.sfzRuntimeFrozen;
        if (plugin.type === 'SFZNotePlayerPlugin' && frozen?.sameContext && !(frozen.nativeState & 6)) {
            const clockFrame = frozen.clockFrame + Math.max(0, completedFrame - frozen.captureFrame);
            if (this.dspBinding.instanceSetMidiClock(entry.id, clockFrame, frozen.generation, 0) !== 0) {
                throw new Error('SFZ idle clock could not be preserved');
            }
            frozen.clockFrame = clockFrame;
            frozen.captureFrame = completedFrame;
        }
        if (pause) {
            const initial = this.dspBinding.instanceMidiClock(entry.id);
            const generation = initial.generation || 1;
            if (this.dspBinding.instanceSetMidiEvents(entry.id, [], generation, 16) !== 0) {
                throw new Error('SFZ instrument could not freeze for a checkpoint');
            }
        }
        const clock = this.dspBinding.instanceMidiClock(entry.id);
        let bytes;
        const previousMemory = this.bufferPool.combined?.buffer;
        try { bytes = this.dspBinding.instanceWriteMidiCheckpoint(entry.id); }
        catch (error) {
            if (pause && plugin.type === 'SFZNotePlayerPlugin') {
                entry.sfzRuntimeFrozen = { clockFrame: clock.frame, generation: clock.generation,
                    captureFrame: completedFrame,
                    nativeState: this.dspBinding.instanceMidiState(entry.id), sameContext: true, reason: 'cancelled' };
                entry.sfzRuntimeResumeRequested = true;
            }
            throw error;
        } finally {
            if (this.dspBinding.memory?.buffer && this.dspBinding.memory.buffer !== previousMemory) this.adoptDspArena();
        }
        return { pluginId: plugin.id, type: plugin.type, instanceId: entry.id, instanceEpoch: entry.instanceEpoch ?? 0,
            sf: plugin.parameters?.sf, channel: plugin.type === 'SoundFontPlayerPlugin' ?
                this._normalizedMidiChannel(plugin.parameters?.mco) : 0,
            token: this.dspAssetCache.get(plugin.id)?.get(0)?.operationRevision ?? 0,
            replayEpoch: this.dspAssetCache.get(plugin.id)?.get(0)?.replayEpoch,
            graph: this.powerPolicy.workletGraphGeneration, sampleRate: globalThis.sampleRate,
            captureFrame: completedFrame,
            nativeState: this.dspBinding.instanceMidiState(entry.id), generation: clock.generation,
            clockFrame: clock.frame, bytes };
    }

    restoreSfzRuntimeCheckpoint(record, entry) {
        const plugin = this.plugins.find(item => item.id === record.pluginId);
        const token = this.dspAssetCache.get(record.pluginId)?.get(0)?.operationRevision ?? 0;
        const replay = this.dspAssetCache.get(record.pluginId)?.get(0)?.replayEpoch;
        const channel = plugin?.type === 'SoundFontPlayerPlugin' ? this._normalizedMidiChannel(plugin.parameters?.mco) : 0;
        if (!plugin || !entry || plugin.type !== record.type || plugin.parameters?.sf !== record.sf ||
            channel !== record.channel || (record.plannedMigration !== true &&
                (record.instanceId !== entry.id || (record.instanceEpoch ?? 0) !== (entry.instanceEpoch ?? 0) ||
                    record.token !== token || record.replayEpoch !== replay || record.sampleRate !== globalThis.sampleRate)) ||
            (this.dspBinding.instanceAssetState(entry.id, 0) & 255) !== 3) {
            throw new Error('SFZ checkpoint instrument identity changed');
        }
        const previousMemory = this.bufferPool.combined?.buffer;
        let status;
        try { status = this.dspBinding.instanceReadMidiCheckpoint(entry.id, record.bytes); }
        finally {
            if (this.dspBinding.memory?.buffer && this.dspBinding.memory.buffer !== previousMemory) this.adoptDspArena();
        }
        if (status !== 0) throw new Error('SFZ checkpoint could not be restored');
        return true;
    }

    captureSfzRuntimeCheckpoints(data) {
        const power = this.powerPolicy;
        const proof = data.proof;
        const monitoring = data.reason === 'monitoring';
        const current = !monitoring || (this.sfzPowerCheckpoint?.status === 'requested' && proof &&
            proof.workletGraphGeneration === power.workletGraphGeneration && proof.topologyRevision === power.topologyRevision &&
            proof.commandId === power.commandId && proof.skipEpoch === power.skipEpoch &&
            proof.activityEpoch === (this.sfzPowerActivityEpoch ?? 0) && proof.runtimeRevision === (this.sfzRuntimeRevision ?? 0) &&
            proof.midiGeneration === this.midiScheduler.generation && power.arm.state === 'armed');
        if (!current) {
            this.port.postMessage({ type: 'sfzCheckpoints', requestId: data.requestId, ok: false, checkpoints: [] });
            return;
        }
        const checkpoints = [];
        try {
            let sectionEnabled = true;
            for (const plugin of this.plugins) {
                if (plugin.type === 'SectionPlugin') { sectionEnabled = plugin.enabled !== false; continue; }
                if (!['SoundFontPlayerPlugin', 'SFZNotePlayerPlugin'].includes(plugin.type)) continue;
                const entry = this.wasmInstances.get(plugin.id);
                if (!entry || (this.dspBinding.instanceAssetState(entry.id, 0) & 255) !== 3) continue;
                const player = plugin.type === 'SoundFontPlayerPlugin' ? this.midiScheduler.instances.get(plugin.id) : null;
                // Power resume requires a frozen active bank even before the first MIDI input.
                if (data.reason === 'graph' && plugin.type === 'SoundFontPlayerPlugin' &&
                    this.midiScheduler.generation === 0) continue;
                const nativeState = this.dspBinding.instanceMidiState(entry.id);
                const running = plugin.enabled !== false && sectionEnabled && !this.masterBypass;
                if (data.reason !== 'graph' && running && !player?.paused && (nativeState & 23)) {
                    throw new Error('SFZ state is still active');
                }
                const record = this.captureSfzRuntimeCheckpoint(plugin, entry, { pause: !player?.paused });
                if (player) record.cursor = player.cursor;
                if (this.dspBinding.resetInstance(entry.id) !== 0) throw new Error('SFZ runtime reset failed');
                this.restoreSfzRuntimeCheckpoint(record, entry);
                entry.sfzRuntimeFrozen = { clockFrame: record.clockFrame, generation: record.generation,
                    captureFrame: record.captureFrame, nativeState: record.nativeState, sameContext: true, reason: data.reason };
                if (player && this.midiScheduler.input?.enabled) {
                    player.inputFrozen = true;
                    player.paused = true;
                }
                this.sfzResumeMarker ??= [{ offsetFrames: 0, status: 0, data1: 0, data2: 0, flags: 32, noteId: 0, renderFrame: 0 }];
                checkpoints.push(record);
            }
            if (data.reason !== 'graph') this.sfzPowerCheckpoint = { status: 'ready', proof };
            this.port.postMessage({ type: 'sfzCheckpoints', requestId: data.requestId, ok: true,
                generation: this.midiScheduler.generation, position: this.midiScheduler.position, checkpoints },
            checkpoints.map(record => record.bytes.buffer));
        } catch (error) {
            console.error('SFZ state preservation failed:', error);
            this.requestSfzRuntimeResume();
            this.port.postMessage({ type: 'sfzCheckpoints', requestId: data.requestId, ok: false, checkpoints: [] });
        }
    }

    cancelSfzPowerCheckpoint() {
        if (!this.sfzPowerCheckpoint) return;
        this.sfzPowerCheckpoint = null;
        this.requestSfzRuntimeResume();
    }

    requestSfzRuntimeResume(includeGraph = false) {
        this.sfzPowerCheckpoint = null;
        for (const [pluginId, entry] of this.wasmInstances) {
            if (entry.sfzRuntimeFrozen && entry.type === 'SoundFontPlayerPlugin' && this.midiScheduler.input?.enabled) {
                const state = this.midiScheduler.instances.get(pluginId);
                if (state?.inputFrozen && state.generation === this.midiScheduler.generation &&
                    (includeGraph || entry.sfzRuntimeFrozen.reason !== 'graph')) state.inputResume = true;
            }
            if (entry.sfzRuntimeFrozen && entry.type === 'SFZNotePlayerPlugin' &&
                (includeGraph || entry.sfzRuntimeFrozen.reason !== 'graph')) entry.sfzRuntimeResumeRequested = true;
        }
    }

    resumeSfzRuntimesForRender(frame) {
        let sectionEnabled = true;
        for (const plugin of this.plugins) {
            if (plugin.type === 'SectionPlugin') { sectionEnabled = plugin.enabled !== false; continue; }
            if (!sectionEnabled || plugin.enabled === false || this.masterBypass) continue;
            const entry = this.wasmInstances.get(plugin.id);
            if (!entry) continue;
            const frozen = entry.sfzRuntimeFrozen;
            if (!frozen || !entry.sfzRuntimeResumeRequested || entry.type !== 'SFZNotePlayerPlugin') continue;
            if (!this.isSfzInstrumentJoinReady(plugin, entry)) continue;
            const elapsed = frozen.sameContext && !(frozen.nativeState & 6) ? Math.max(0, frame - frozen.captureFrame) : 0;
            const clock = frozen.clockFrame + elapsed, generation = frozen.generation + 1;
            if (frozen.fresh) {
                if (this.dspBinding.instanceSetMidiClock(entry.id, clock, frozen.generation, 1) !== 0) {
                    throw new Error('SFZ live clock could not start');
                }
                entry.sfzRuntimeFrozen = null;
                entry.sfzRuntimeResumeRequested = false;
                continue;
            }
            const marker = this.sfzResumeMarker[0];
            marker.renderFrame = clock;
            if (this.dspBinding.instanceSetMidiEvents(entry.id, this.sfzNoEvents, generation, 32) !== 0 ||
                this.dspBinding.instanceSetMidiClock(entry.id, clock, generation, 0) !== 0 ||
                this.dspBinding.instanceSetMidiEvents(entry.id, this.sfzResumeMarker, generation) !== 0) {
                throw new Error('SFZ live clock could not resume');
            }
            entry.sfzRuntimeFrozen = null;
            entry.sfzRuntimeResumeRequested = false;
        }
    }

    startSfzRuntime(data) {
        try {
            const plugin = this.plugins.find(item => item.id === data.pluginId);
            const entry = this.wasmInstances.get(data.pluginId);
            const token = this.dspAssetCache.get(data.pluginId)?.get(0)?.operationRevision ?? 0;
            if (!plugin || !entry || !['SFZNotePlayerPlugin', 'SoundFontPlayerPlugin'].includes(plugin.type) ||
                data.token !== token || (this.dspBinding.instanceAssetState(entry.id, 0) & 255) !== 3) {
                throw new Error('SFZ activation target changed');
            }
            this._invalidatePowerSkipForMutation();
            let record = null;
            if (data.checkpoint) {
                this.restoreSfzRuntimeCheckpoint(data.checkpoint, entry);
                record = this.captureSfzRuntimeCheckpoint(plugin, entry);
                if (plugin.type === 'SoundFontPlayerPlugin') record.cursor = data.checkpoint.cursor;
                entry.sfzRuntimeFrozen = { clockFrame: record.clockFrame, generation: record.generation,
                    captureFrame: data.checkpoint.captureFrame, nativeState: record.nativeState,
                    sameContext: data.checkpoint.sameContext !== false, reason: 'graph' };
            }
            if (plugin.type === 'SFZNotePlayerPlugin') {
                const clock = this.dspBinding.instanceMidiClock(entry.id);
                if (record) {
                    entry.sfzRuntimeFrozen = { ...clock, clockFrame: clock.frame, captureFrame: data.checkpoint.captureFrame,
                        nativeState: record.nativeState, sameContext: data.checkpoint.sameContext !== false,
                        reason: 'graph' };
                    entry.sfzRuntimeResumeRequested = data.deferStart !== true;
                    this.sfzResumeMarker ??= [{ offsetFrames: 0, status: 0, data1: 0, data2: 0, flags: 32, noteId: 0, renderFrame: 0 }];
                } else {
                    const generation = clock.generation || 1;
                    const deferStart = data.deferStart || Boolean(entry.sfzSampleStream);
                    if (this.dspBinding.instanceSetMidiEvents(entry.id, this.sfzNoEvents, generation, 64) !== 0 ||
                        this.dspBinding.instanceSetMidiClock(entry.id, clock.frame, generation, deferStart ? 0 : 1) !== 0) {
                        throw new Error('SFZ live clock could not start');
                    }
                    entry.sfzRuntimeFrozen = deferStart ? { clockFrame: clock.frame, generation,
                        captureFrame: this.sfzProcessEndFrame ?? this.currentFrame,
                        nativeState: 0, sameContext: false, reason: 'graph', fresh: true } : null;
                    entry.sfzRuntimeResumeRequested = Boolean(entry.sfzSampleStream) && !data.deferStart;
                }
            }
            this.port.postMessage({ type: 'sfzRuntimeIdentity', pluginId: plugin.id, instanceId: entry.id,
                instanceEpoch: entry.instanceEpoch ?? 0, token });
            this.port.postMessage({ type: 'sfzRuntimeStarted', requestId: data.requestId, ok: true,
                checkpoints: record ? [record] : [] }, record ? [record.bytes.buffer] : []);
        } catch (error) {
            console.error('SFZ runtime activation failed:', error);
            this.port.postMessage({ type: 'sfzRuntimeStarted', requestId: data.requestId, ok: false, checkpoints: [] });
        }
    }

    updateMidiPendingDemand() {
        let pending = this.midiCapturePending === true || (this.midiScheduler?.input?.events.length ?? 0) > 0;
        let notePending = false;
        let sectionEnabled = true;
        if (this.dspLive && this.midiScheduler && this.dspBinding?.instanceMidiState) {
            for (const plugin of this.plugins) {
                if (plugin.type === 'SectionPlugin') { sectionEnabled = plugin.enabled !== false; continue; }
                if (!sectionEnabled || plugin.enabled === false || this.masterBypass) continue;
                const entry = this.wasmInstances.get(plugin.id);
                if (!entry || (plugin.type !== 'SoundFontPlayerPlugin' && plugin.type !== 'SFZNotePlayerPlugin')) continue;
                const phase = this.dspBinding.instanceAssetState?.(entry.id, 0) & 255;
                if (phase === 2) {
                    notePending = true;
                    continue;
                }
                const native = this.dspBinding.instanceMidiState(entry.id);
                if (plugin.type === 'SFZNotePlayerPlugin') {
                    if (entry.sfzSampleStream && entry.sfzRuntimeFrozen && !this.isSfzInstrumentJoinReady(plugin, entry)) notePending = true;
                    if (!entry.sfzRuntimeFrozen && (native & 23)) notePending = true;
                } else {
                    const state = this.midiScheduler.instances.get(plugin.id);
                    if (entry.sfzSampleStream && !state?.ownershipActive && !this.isSfzInstrumentJoinReady(plugin, entry)) pending = true;
                    if (!state?.enabled || state.instanceId !== entry.id) continue;
                    const currentDriver = phase === 3 &&
                        state.ownershipActive && !state.failed &&
                        state.token === this.dspAssetCache.get(plugin.id)?.get(0)?.operationRevision;
                    if (!state.paused && currentDriver && this.midiScheduler.playing &&
                        !this.midiScheduler.endNotified && this.midiScheduler.timeline &&
                        this.midiScheduler.currentPosition(this.sfzProcessEndFrame ?? this.currentFrame) <
                            this.midiScheduler.timeline.duration) pending = true;
                    if (this.midiScheduler.preparing && !this.isSfzInstrumentJoinReady(plugin, entry)) pending = true;
                    if ((native & 16) || (!state.paused && (this.midiScheduler.playing || state.draining) && (native & 7))) pending = true;
                }
            }
        }
        this.midiPendingDemand = pending;
        this.sfzPendingDemand = notePending;
    }

    processMidiTransport(frame, frames) {
        const scheduler = this.midiScheduler;
        if (!scheduler) return;
        let sectionEnabled = true;
        let maximumInputDelay = 0;
        let prepared = true;
        try {
            for (const plugin of this.plugins) {
                if (!this.dspLive && this.iosAudioUnits.size === 0) break;
                if (plugin.type === 'SectionPlugin') { sectionEnabled = plugin.enabled !== false; continue; }
                if (scheduler.generation === 0) continue;
                if (plugin.type === 'SwingPlugin' && this.dspLive && this.dspBinding) {
                    const entry = this.wasmInstances.get(plugin.id);
                    const delay = this.dspLatencyPlan?.tapPositions?.[plugin.id]?.input ?? 0;
                    if (entry) scheduler.syncEffectTransport(this.dspBinding, entry.id, frame, frames, delay);
                    continue;
                }
                if (plugin.iosAudioUnit && plugin.parameters?.kd === 'inst') {
                    const delay = this.dspLatencyPlan?.tapPositions?.[plugin.id]?.input ?? 0;
                    if (!this.stageIOSAudioUnitMidi(plugin, frame, frames, delay)) prepared = false;
                    if (delay > maximumInputDelay) maximumInputDelay = delay;
                    continue;
                }
                if (plugin.type !== 'SoundFontPlayerPlugin' || !this.dspLive || !this.dspBinding) continue;
                const entry = this.wasmInstances.get(plugin.id);
                if (!entry) continue;
                const assetState = this.dspBinding.instanceAssetState(entry.id, 0);
                const enabled = plugin.enabled !== false && sectionEnabled && !this.masterBypass;
                const token = this.dspAssetCache.get(plugin.id)?.get(0)?.operationRevision;
                if (plugin.runtimeAssetErrorRevision > 0 && plugin.runtimeAssetErrorRevision === token) {
                    scheduler.register(plugin.id, entry.id, token, this._normalizedMidiChannel(plugin.parameters?.mco));
                    scheduler.retireFailedInstance(plugin.id);
                    continue;
                }
                if ((assetState & 255) === 4 && (this.dspBinding.instanceMidiState?.(entry.id) & 8)) {
                    this.reportSfzScriptFailure(plugin.id, entry, assetState);
                    continue;
                }
                const active = this.observeMidiOwnership(plugin, entry, assetState, enabled);
                if (!active) continue;
                const delay = this.dspLatencyPlan?.tapPositions?.[plugin.id]?.input ?? 0;
                if (delay > maximumInputDelay) maximumInputDelay = delay;
                try {
                    const state = scheduler.instances.get(plugin.id);
                    const joinReady = state.ownershipActive || this.isSfzInstrumentJoinReady(plugin, entry);
                    if (state.forceReset && !scheduler.input && !state.liveJoin)
                        scheduler.joinLiveInstance(plugin.id, true);
                    const joining = state.liveJoin && !joinReady;
                    if (!scheduler.stageInstance(this.dspBinding, plugin.id, frame, frames, delay, active, joinReady) && !joining)
                        prepared = false;
                } catch (error) {
                    if (error?.code !== 'instrument-script-failed') throw error;
                    this.reportSfzScriptFailure(plugin.id, entry, this.dspBinding.instanceAssetState(entry.id, 0));
                    prepared = false;
                    continue;
                }

                if (scheduler.playing && !scheduler.instances.get(plugin.id)?.paused) entry.sfzRuntimeFrozen = null;
            }
        } catch (error) {
            scheduler.playing = false;
            const failedGeneration = scheduler.generation;
            scheduler.generation++;
            for (const state of scheduler.instances.values()) {
                if (state.instanceId < 0) this.iosAudioUnits.get(-state.instanceId - 1)?.renderer?.queueMidiEvents([], 1, 0, 0);
                else this.dspBinding?.instanceSetMidiEvents(state.instanceId, [], scheduler.generation, 1);
            }
            this.port.postMessage({ type: 'midiTransportError', generation: failedGeneration,
                detail: error?.message || String(error) });
        }
        this.midiBlockPrepared = prepared;
        this.midiMaximumInputDelay = maximumInputDelay;
    }

    stageIOSAudioUnitMidi(plugin, frame, frames, delay) {
        const unit = this.iosAudioUnits.get(plugin.id);
        if (!unit || !unit.instrument) return true;
        const renderer = unit.renderer;
        if (!renderer) return unit.settled;
        const scheduler = this.midiScheduler;
        const instanceId = -plugin.id - 1;
        const disabled = this._normalizedMidiChannel(plugin.parameters?.mco);
        const previous = scheduler.instances.get(plugin.id);
        const changed = previous?.token !== unit.generation;
        const state = scheduler.register(plugin.id, instanceId, unit.generation, disabled);
        if (changed && scheduler.timeline) state.liveJoin = false;
        if (changed && scheduler.input?.enabled) {
            state.inputHydration = ++scheduler.input.hydrationSerial;
            this.port.postMessage({ type: 'midiInputStateRequested', generation: scheduler.generation,
                pluginId: plugin.id, token: unit.generation, activation: state.inputHydration });
        }
        state.ownershipActive = true;
        if (scheduler.input) state.enabled = true;
        unit.midiBinding ??= {
            instanceSetMidiEvents: (_id, events, _generation, flags, count) =>
                unit.renderer.queueMidiEvents(events, flags, count, this.midiScheduler.instances.get(plugin.id)?.channel ?? 0),
            instanceSetMidiGain: (_id, gain) => { unit.renderer.midiGain = gain; return 0; }
        };
        this.iosAudioUnitMidiCommitBinding ??= { instanceMidiClock: (id, receipt) => {
            if (id >= 0) return this.dspBinding.instanceMidiClock(id, receipt);
            const rendered = this.midiScheduler.stagedInstances.get(-id - 1)?.draft;
            return { generation: rendered?.generation, frame: rendered?.clockFrame };
        } };
        return scheduler.stageInstance(unit.midiBinding, plugin.id, frame, frames, delay, true, true);
    }

    commitMidiTransport(frame) {
        const scheduler = this.midiScheduler;
        if (!scheduler) return true;
        try {
            if (this.iosAudioUnitMidiCommitBinding && this.iosAudioUnits.size > 0) {
                // The AU cursor commits to bounded batch capture. The returning
                // samples are played later at the AU transport's reported delay.
                scheduler.commitInstances(this.iosAudioUnitMidiCommitBinding);
            } else scheduler.commitInstances(this.dspBinding);
        }
        catch (error) {
            scheduler.playing = false;
            this.port.postMessage({ type: 'midiTransportError', generation: scheduler.generation, detail: error.message });
            return false;
        }
        if (scheduler.preparing && this.midiBlockPrepared && !scheduler.preparedNotified) {
            scheduler.preparedNotified = true;
            this.port.postMessage({ type: 'midiPrepared', generation: scheduler.generation });
        }
        const position = Math.min(scheduler.currentPosition(frame), scheduler.timeline?.duration ?? Infinity);
        const reportFrames = Math.ceil(globalThis.sampleRate / 30);
        if (scheduler.timeline && scheduler.playing && (this.midiPositionGeneration !== scheduler.generation ||
            frame - (this.midiPositionReportFrame ?? -reportFrames) >= reportFrames)) {
            this.midiPositionGeneration = scheduler.generation;
            this.midiPositionReportFrame = frame;
            // `contextFrame` places the report on the AudioContext clock for display extrapolation.
            this.port.postMessage({ type: 'midiPosition', generation: scheduler.generation, position, processedFrame: frame,
                contextFrame: frame + this.telemetryContextFrameOffset });
        }
        if (scheduler.playing && !scheduler.pauseRequest && scheduler.timeline && !scheduler.endNotified &&
            scheduler.currentPosition(frame - (this.midiMaximumInputDelay ?? 0)) >= scheduler.timeline.duration) {
            scheduler.endNotified = true;
            this.port.postMessage({ type: 'midiEnded', generation: scheduler.generation });
        }
        scheduler.finishInputFrame(frame);
        if (this.midiInputAcks?.length) this.midiInputAcks = this.midiInputAcks.filter(ack => {
            const current = ack.generation === scheduler.generation;
            if (current && scheduler.input?.events.some(event => event.serial <= ack.serial)) return true;
            this.port.postMessage({ type: 'midiInputAccepted', generation: ack.generation,
                requestId: ack.requestId, accepted: current });
            return false;
        });
        return true;
    }

    // Output gate. closing: ramp to 0, then apply the queued mutations and
    // start settling. settling: hold 0 until the compensation lines have been
    // primed for the new plan, then opening: ramp back to 1.
    applyTransitionGain(output, blockStart, frameCount) {
        const transition = this.transition;
        const channelCount = output?.length ?? 0;
        const step = 1 / (this.FADE_DURATION * (this.dspSampleRate || globalThis.sampleRate));
        let gain = transition.gain;
        if (transition.phase === 'closing') {
            for (let frame = 0; frame < frameCount; frame++) {
                gain -= step;
                if (gain < 0) gain = 0;
                for (let channel = 0; channel < channelCount; channel++) output[channel][frame] *= gain;
                if (this.networkTapCaptured) { this.networkTap[0][frame] *= gain; this.networkTap[1][frame] *= gain; }
            }
            transition.gain = gain;
            if (gain === 0 || this.lastBlockPowerSkipped) this.commitTransitionQueue();
            return;
        }
        let start = 0;
        if (transition.phase === 'settling') {
            if (transition.assetHolds.length !== 0 && this.isAssetHoldActive()) {
                transition.commitFrame = blockStart + frameCount;
            }
            const readyFrame = transition.commitFrame +
                (this.dspLatencyPlan?.totalSamples ?? 0) + this.outputDelaySamples;
            start = readyFrame - blockStart;
            if (start < 0) start = 0;
            if (start > frameCount) start = frameCount;
            for (let channel = 0; channel < channelCount; channel++) output[channel].fill(0, 0, start);
            if (this.networkTapCaptured) { this.networkTap[0].fill(0, 0, start); this.networkTap[1].fill(0, 0, start); }
            if (start === frameCount) return;
            transition.phase = 'opening';
        }
        for (let frame = start; frame < frameCount; frame++) {
            gain += step;
            if (gain > 1) gain = 1;
            for (let channel = 0; channel < channelCount; channel++) output[channel][frame] *= gain;
            if (this.networkTapCaptured) { this.networkTap[0][frame] *= gain; this.networkTap[1][frame] *= gain; }
        }
        transition.gain = gain;
        if (gain === 1) transition.phase = 'open';
    }

    // The published pipeline plays at full level: the gate is open, so the
    // mutation queue is empty and no asset hold is active.
    answerOutputReady() {
        const transition = this.transition;
        if (transition.phase !== 'open' || transition.assetHolds.length !== 0) return;
        for (const requestId of this.outputReadyRequests) {
            this.port.postMessage({ type: 'outputReady', requestId });
        }
        this.outputReadyRequests.length = 0;
    }

    // Settling always starts from gain 0, also when a non-executing block
    // committed a partly closed gate. The queued mutations are already
    // decided, so they are applied without evaluating the predicate again;
    // every other queued message takes its normal route, because requests
    // such as sfzGetPreparationContext are answered only by handlePortMessage.
    commitTransitionQueue() {
        const transition = this.transition;
        transition.phase = 'settling';
        transition.gain = 0;
        transition.commitFrame = this.currentFrame;
        const queue = transition.queue;
        transition.queue = [];
        const previousPlugins = this.plugins;
        const previousReady = this.readyWasmInstanceIds();
        for (const data of queue) {
            if (MUTATION_MESSAGE_TYPES.has(data.type)) this.applyPortMessage(data);
            else this.handlePortMessage(data);
        }
        this.refreshDspPipelineForLatencyChange();
        this.holdAssetInserts(previousPlugins, previousReady);
    }

    _mixFrequencyPreview(input) {
        const preview = this.frequencyPreview;
        if ((!preview.targetGain && !preview.gain) || !input?.[0]?.length) return input;
        const frames = input[0].length;
        if (preview.buffers.length !== input.length || preview.buffers[0]?.length !== frames) {
            preview.buffers = input.map(() => new Float32Array(frames));
        }
        for (let channel = 0; channel < input.length; channel++) {
            preview.buffers[channel].set(input[channel]);
        }
        const channels = input.length < 2 ? input.length : 2;
        const phaseStep = 2 * Math.PI * preview.frequency / globalThis.sampleRate;
        const gainStep = 1 / (globalThis.sampleRate * 0.005);
        const amplitude = 0.251188643150958;
        const noise = preview.noise;
        if (preview.sound === 'bandpassNoise' && noise.fade === 1 && noise.frequency !== preview.frequency) {
            // Retune by crossfading fixed filters so old high-frequency state cannot boost a new low band.
            noise.active = 1 - noise.active;
            const filter = noise.filters[noise.active];
            const g = Math.tan(Math.PI * preview.frequency / globalThis.sampleRate);
            const damping = 1 / 4;
            // TPT state-variable band-pass (Q = 4): https://cytomic.com/files/dsp/SvfLinearTrapOptimised2.pdf
            filter.a1 = 1 / (1 + g * (g + damping));
            filter.a2 = g * filter.a1;
            filter.a3 = g * filter.a2;
            // Match the sine's RMS level for white noise with variance 1/3.
            filter.scale = Math.sqrt(1.5 * damping / filter.a2);
            filter.ic1eq = filter.ic2eq = 0;
            noise.fade = noise.frequency ? 0 : 1;
            noise.frequency = preview.frequency;
        }
        for (let frame = 0; frame < frames; frame++) {
            if (preview.gain < preview.targetGain) {
                preview.gain += gainStep;
                if (preview.gain > preview.targetGain) preview.gain = preview.targetGain;
            } else if (preview.gain > preview.targetGain) {
                preview.gain -= gainStep;
                if (preview.gain < preview.targetGain) preview.gain = preview.targetGain;
            }
            let value;
            if (preview.sound === 'bandpassNoise') {
                const white = Math.random() * 2 - 1;
                noise.fade += gainStep;
                if (noise.fade > 1) noise.fade = 1;
                value = 0;
                const count = noise.fade < 1 ? 2 : 1;
                for (let index = 0; index < count; index++) {
                    const filter = noise.filters[noise.active ^ index];
                    const v3 = white * filter.scale - filter.ic2eq;
                    const v1 = filter.a1 * filter.ic1eq + filter.a2 * v3;
                    const v2 = filter.ic2eq + filter.a2 * filter.ic1eq + filter.a3 * v3;
                    filter.ic1eq = 2 * v1 - filter.ic1eq;
                    filter.ic2eq = 2 * v2 - filter.ic2eq;
                    value += v1 * (index === 0 ? noise.fade : 1 - noise.fade);
                }
            } else {
                value = Math.sin(preview.phase);
            }
            const sample = value * amplitude * preview.gain;
            for (let channel = 0; channel < channels; channel++) {
                preview.buffers[channel][frame] += sample;
            }
            preview.phase += phaseStep;
            if (preview.phase >= 2 * Math.PI) preview.phase -= 2 * Math.PI;
        }
        return preview.buffers;
    }

    // Optimized pipeline processing method
    processPipeline(inputs, outputs, parameters) {
        this.flushDeferredDspAssetStages();
        this.pollDspAssetStates();
        const output = outputs[0];
        let input = this.networkReceiveId === null ? this._mixFrequencyPreview(inputs[0]) : inputs[0];
        if (this.networkReceiveId !== null && (!input?.[0] || input[0].length === 0) && output?.[0]?.length) {
            const frames = output[0].length;
            if (!this.networkSilentInput || this.networkSilentInput[0].length !== frames) {
                this.networkSilentInput = [new Float32Array(frames), new Float32Array(frames)];
            }
            input = this.networkSilentInput;
        }

        // --- 1. Basic Checks & Early Exit ---
        // Check if input/output streams exist and have data
        if (!input || !output || !input[0] || input[0].length === 0) {
            // If input is invalid/empty, zero out output to ensure silence and return.
            if (output && output.length > 0) {
                for (let i = 0; i < output.length; i++) {
                    // Ensure channel exists before filling
                    output[i]?.fill(0);
                }
            }
            if (this.powerPolicy.enabled) {
                const power = this.powerPolicy;
                const emptyBlockSize = output?.[0]?.length || ET_DSP_DEFAULT_MAX_FRAMES;
                this._beginPowerRender();
                const emptyInputReason = power.emptyInputActive ? null : 'empty-input';
                power.emptyInputActive = true;
                this._finishPowerRender(0, 0, emptyBlockSize, emptyInputReason, false);
            }
            // Keep processor alive, even with no input, as input might appear later.
            this.lastBlockPowerSkipped = true;
            this.clearAudioProcessingOverload();
            return true;
        }

        // --- 2. Cache Frequently Accessed Properties & State ---
        const blockSize = input[0].length; // Critical: Block size from actual input buffer
        const currentFrame = this.currentFrame;
        const sampleRate = globalThis.sampleRate; // Standard way to get sample rate in AudioWorklet
        const audioLevelMonitoring = this.audioLevelMonitoring;
        const plugins = this.executionPlugins || this.plugins; // Array of plugin configurations
        const pluginProcessors = this.pluginProcessors; // Map of compiled processor functions
        const pluginContexts = this.pluginContexts; // Map for plugin state/context
        const port = this.port; // For messaging back to the main thread
        const powerEnabled = this.powerPolicy.enabled;
        const masterBypass = this.masterBypass && !powerEnabled;
        let isSleepMode = powerEnabled ? false : audioLevelMonitoring.isSleepMode;
        // Get configured output channels, default to 2 if not set
        const outputChannelCount = this.outputChannelCount;
        // Use the cached amplitude threshold
        const silenceThresholdAmplitude = audioLevelMonitoring._silenceThresholdAmplitude;

        let powerInputPower = 0;
        if (powerEnabled) {
            const power = this.powerPolicy;
            power.emptyInputActive = false;
            this._beginPowerRender();
            powerInputPower = this._measurePowerWithDcBlock(
                input,
                power.inputDcX,
                power.inputDcY,
                blockSize,
                currentFrame,
                power.inputDetectorResult
            );
            const inputDetectorNonFinite = power.inputDetectorResult[2] === 1;
            if (inputDetectorNonFinite) powerInputPower = Number.POSITIVE_INFINITY;
            if (inputDetectorNonFinite || power.inputDetectorResult[1] > power.silenceThresholdPower) {
                this.cancelSfzPowerCheckpoint();
            }
            const directive = power.processingDirective;
            if (power.state === 'monitoring' || directive === 'force-monitoring') {
                const finiteGainWake = inputDetectorNonFinite ||
                    power.inputDetectorResult[1] > power.wakeFloorPower;
                const anyInputWake = power.wakeOnAnyInput &&
                    power.inputDetectorResult[1] > 0;
                const forceMonitoring = directive === 'force-monitoring';
                const inputActivity = finiteGainWake || anyInputWake;
                if (forceMonitoring) {
                    this._copyPowerInput(input, output);
                    power.counters.monitoringQuanta++;
                    power.skippedFrameCount += blockSize;
                    this._finishPowerRender(
                        powerInputPower,
                        powerInputPower,
                        blockSize,
                        inputActivity ? 'host-temporal-resume-required' : null
                    );
                    this.lastBlockPowerSkipped = true;
                    this.clearAudioProcessingOverload();
                    return true;
                }
                const wake = power.monitoringFastWakeEligible && inputActivity;
                if (!wake) {
                    this._copyPowerInput(input, output);
                    power.counters.monitoringQuanta++;
                    power.skippedFrameCount += blockSize;
                    this._finishPowerRender(powerInputPower, powerInputPower, blockSize);
                    this.lastBlockPowerSkipped = true;
                    this.clearAudioProcessingOverload();
                    return true;
                }
                const staticWakeIdentityValid = power.monitoringStaticCoverageValid &&
                    power.arm.state === 'consumed' &&
                    power.arm.skipEpoch === power.lastConsumedSkipEpoch &&
                    power.skipEpoch === power.lastConsumedSkipEpoch &&
                    power.skipSampleRate === globalThis.sampleRate;
                if (!staticWakeIdentityValid) {
                    power.state = 'active';
                    power.processingDirective = 'full-process';
                    power.monitoringFastWakeEligible = false;
                    power.monitoringFastWakeBlockerReason = 'temporal-preparation-runtime-failed';
                    power.counters.monitoringRuntimeFailures++;
                    this._disarmAutomaticMonitoring();
                    this._resetPowerSilenceWindow();
                    power.pendingConfigWake = false;
                    power.pendingPowerEventReason = 'temporal-preparation-runtime-failed';
                } else {
                    power.state = 'active';
                    power.processingDirective = 'full-process';
                    this._disarmAutomaticMonitoring();
                    this._resetPowerSilenceWindow();
                    power.pendingConfigWake = false;
                    power.pendingPowerEventReason = 'signal-wake';
                }
            } else if (directive === 'zero-output-transport') {
                this._zeroPowerOutput(output);
                this.lastBlockZeroOutput = true;
                power.counters.zeroOutputQuanta++;
                power.skippedFrameCount += blockSize;
                this._finishPowerRender(powerInputPower, 0, blockSize);
                this.lastBlockPowerSkipped = true;
                this.clearAudioProcessingOverload();
                return true;
            } else if (directive === 'bypass-transport') {
                this._copyPowerInput(input, output);
                this.captureVisualizerTap(output, outputChannelCount, blockSize, currentFrame);
                power.counters.bypassQuanta++;
                power.skippedFrameCount += blockSize;
                this._finishPowerRender(powerInputPower, powerInputPower, blockSize);
                this.lastBlockPowerSkipped = true;
                this.clearAudioProcessingOverload();
                return true;
            }
        }

        this.resumeSfzRuntimesForRender(currentFrame);

        // Evaluated after the power state machine so every full processing
        // path remains dry while master bypass is engaged, including the
        // automatic-monitoring arm and a monitoring-to-active wake block.
        const forceDryOutput = powerEnabled && this.masterBypass;
        this.visualizerForceDryOutput = forceDryOutput;

        if (this.dspLive) {
            if (this.dspBinding.checkMemoryBuffer()) {
                this.failDspEngine('runtime', 'memory.buffer identity changed');
            }
        }


        // --- 3. Calculate Current Time ---
        const time = currentFrame / sampleRate; // Time in seconds

        // --- 4. Input Level Monitoring & Sleep Mode Update ---
        // We treat a channel as silent only if its AC component (peak-to-peak
        // range with the DC offset removed) is below 2 * threshold. This
        // matters because some plugins (e.g. Exciter with a non-zero bias)
        // emit a constant DC component for a silent input, which would
        // otherwise be classified as "signal" and forever prevent sleep mode.
        let hasInputSignal = false;
        if (!powerEnabled) {
        const inputChannelsToCheck = Math.min(input.length, outputChannelCount);
        const acThreshold = 2 * silenceThresholdAmplitude;
        for (let channel = 0; channel < inputChannelsToCheck; channel++) {
            const channelData = input[channel];
            let cmin = Infinity, cmax = -Infinity;
            for (let i = 0; i < channelData.length; i++) {
                const v = channelData[i];
                if (v < cmin) cmin = v;
                if (v > cmax) cmax = v;
                if (cmax - cmin > acThreshold) break; // early exit
            }
            if (cmax - cmin > acThreshold) {
                hasInputSignal = true;
                break;
            }
        }

        if (hasInputSignal) {
            audioLevelMonitoring.lastInputActiveTime = time;
            if (isSleepMode) {
                // Exit sleep mode if needed
                isSleepMode = false;
                audioLevelMonitoring.isSleepMode = false;
                port.postMessage({ type: 'sleepModeChanged', isSleepMode: false });
                 console.log(`Input signal detected at ${time}s, exiting sleep mode.`);
            }
        } else {
            // Only check for entering sleep mode if currently NOT sleeping
            if (!isSleepMode) {
                const inputSilenceDuration = time - audioLevelMonitoring.lastInputActiveTime;
                const outputSilenceDuration = time - audioLevelMonitoring.lastOutputActiveTime;
                // Initialize lastUserActivityTime on the first run if it hasn't been set
                if (audioLevelMonitoring.lastUserActivityTime === 0) {
                    audioLevelMonitoring.lastUserActivityTime = time;
                }
                const userInactivityDuration = time - audioLevelMonitoring.lastUserActivityTime;
                const silenceDurationThreshold = audioLevelMonitoring.SILENCE_DURATION;

                // Check if all conditions for sleep are met
                if (inputSilenceDuration >= silenceDurationThreshold &&
                    outputSilenceDuration >= silenceDurationThreshold &&
                    userInactivityDuration >= silenceDurationThreshold)
                {
                    isSleepMode = true;
                    audioLevelMonitoring.isSleepMode = true;
                    port.postMessage({ type: 'sleepModeChanged', isSleepMode: true });
                    console.log(`Entering sleep mode at ${time}s due to inactivity.`);
                }
            }
        }
        }

        // --- 5. Master Bypass or Sleep Mode Handling ---
        if (masterBypass || isSleepMode) {
            const numInputChannels = input.length;
            const numOutputChannels = output.length;
            const channelsToCopy = Math.min(numInputChannels, numOutputChannels);

            // Copy input to output efficiently for matching channels
            for (let channel = 0; channel < channelsToCopy; channel++) {
                // Use Float32Array.prototype.set for fast block copy
                output[channel].set(input[channel]);
            }
            // Zero out any remaining output channels if output has more channels than input
            for (let channel = channelsToCopy; channel < numOutputChannels; channel++) {
                 output[channel].fill(0);
            }
            this.captureVisualizerTap(output, outputChannelCount, blockSize, currentFrame);

            this.clearAudioProcessingOverload();
            return true; // Keep processor alive
        }

        const audioProcessingStartedAt = !this.masterBypass &&
            this.isAudioProcessingOverloadMonitoringActive()
            ? this.audioProcessingClockNow()
            : null;

        // Frame advancement is committed by process() after this block completes.


        // --- 7. Prepare Combined Multichannel Buffer (Optimized with Buffer Pool) ---
        const totalSize = blockSize * outputChannelCount;
        let combinedBuffer;
        
        // Use pre-allocated buffer pool for better performance
        if (outputChannelCount <= ET_DSP_MAX_CHANNELS && blockSize <= this.maxFrameCount) {
            // Use pre-allocated buffer from pool
            combinedBuffer = this.getBufferPoolView(
                'combined',
                this.bufferPool.combined,
                totalSize
            );
        } else {
            // Fallback to dynamic allocation for non-standard sizes
            if (!this.combinedBuffer || this.combinedBuffer.length !== totalSize) {
                this.combinedBuffer = new Float32Array(totalSize);
                console.log(`Reallocated combinedBuffer: ${outputChannelCount} channels, size ${totalSize}`);
            }
            combinedBuffer = this.combinedBuffer;
        }

        // Copy input data to the combined buffer. Channels beyond the configured
        // output width are intentionally dropped; missing channels remain silent.
        const inputChannelsToUse = Math.min(input.length, outputChannelCount);
        for (let i = 0; i < inputChannelsToUse; i++) {
            const offset = i * blockSize;
            const source = input[i];
            combinedBuffer.set(source, offset);
            if (source.length < blockSize) combinedBuffer.fill(0, offset + source.length, offset + blockSize);
        }
        if (inputChannelsToUse < outputChannelCount) combinedBuffer.fill(0, inputChannelsToUse * blockSize);

        // Admission is reset for each full-processing quantum. Every consumer
        // below reads the same ordered decision map, including a later
        // same-quantum WASM failure that rebuilds it before JavaScript fallback.
        if (this.refreshJsFallbackAdmissions()) {
            this.refreshDspPipelineForLatencyChange();
            this.publishWasmOnlyExecutionStates();
        }

        const dspPipelineResult = this.tryDspPipeline(
            combinedBuffer,
            totalSize,
            input,
            outputChannelCount,
            blockSize,
            time
        );
        if (dspPipelineResult === ET_DSP_PIPELINE_PROCESSED) {
            this.finishDspPipelineBlock(
                output,
                combinedBuffer,
                outputChannelCount,
                blockSize,
                sampleRate,
                time
            );
            if (powerEnabled) {
                this._finishPowerFullProcess(
                    input,
                    output,
                    powerInputPower,
                    blockSize,
                    forceDryOutput,
                    'wasm'
                );
            }
            this.finishAudioProcessingDeadline(
                audioProcessingStartedAt,
                blockSize,
                this.dspPipelinePluginCount > 0
            );
            return true;
        }
        if (dspPipelineResult === ET_DSP_PIPELINE_ARENA_INVALID) {
            this.bypassCurrentBlock(input, output, outputChannelCount, blockSize);
            if (powerEnabled) {
                this._finishPowerFullProcess(
                    input,
                    output,
                    powerInputPower,
                    blockSize,
                    forceDryOutput,
                    'none'
                );
            }
            this.clearAudioProcessingOverload();
            return true;
        }

        // --- 8. Bus Buffer Management ---
        const busBuffers = this.busBuffers; // Local reference
        busBuffers.clear(); // Clear previous buffers

        // Determine which buses are actively used by enabled plugins
        const usedBuses = this.usedBuses;
        usedBuses.clear();
        usedBuses.add(0); // Main bus (0) is implicitly used for input/output
        let activeSectionEnabled = true; // Tracks if the current section is active
        let insideSection = false; // Tracks if currently inside a section definition

        for (const plugin of plugins) {
            // Handle section start/end markers
            if (plugin.type === 'SectionPlugin') {
                insideSection = true;
                activeSectionEnabled = plugin.enabled; // Section is active if the plugin is enabled
                continue; // Section plugins don't process audio or use buses
            }

            // Skip processing logic for disabled plugins or plugins within a disabled section
            if (!plugin.enabled || (insideSection && !activeSectionEnabled)) {
                continue;
            }

            // Add the input and output buses of this active plugin to the set
            // Access normalized properties directly
            usedBuses.add(plugin.inputBus);
            usedBuses.add(plugin.outputBus);
        }

        // Set the main bus (0) buffer to our prepared combinedBuffer
        busBuffers.set(0, combinedBuffer);

        // Allocate and zero-fill buffers for other used buses (Optimized with Buffer Pool)
        for (const busIndex of usedBuses) {
            if (busIndex !== 0) {
                let busBuffer;
                
                // Use pre-allocated buffer from pool if available
                if (outputChannelCount <= ET_DSP_MAX_CHANNELS && blockSize <= this.maxFrameCount && this.bufferPool.buses.has(busIndex)) {
                    busBuffer = this.getBufferPoolView(
                        `bus:${busIndex}`,
                        this.bufferPool.buses.get(busIndex),
                        totalSize
                    );
                    // Zero out only the portion we'll use
                    busBuffer.fill(0, 0, totalSize);
                } else {
                    // Fallback to dynamic allocation for non-standard sizes or bus indices
                    busBuffer = new Float32Array(totalSize);
                }
                
                busBuffers.set(busIndex, busBuffer);
            }
        }

        // --- 9. Process Audio Through Plugins ---
        // Reset section state for the processing loop
        activeSectionEnabled = true;
        insideSection = false;
        let lastMessageTime = this.lastMessageTime; // Cache for message throttling
        const messageQueue = this.messageQueue; // Cache message queue
        const MESSAGE_INTERVAL = this.MESSAGE_INTERVAL; // Cache interval
        let processedPlugin = false;
        const tapsActive = this.isSpectrumTapAcquisitionActive();

        for (const plugin of plugins) {
            // Handle section start/end
            if (plugin.type === 'SectionPlugin') {
                insideSection = true;
                activeSectionEnabled = plugin.enabled;
                continue;
            }

            // Skip disabled or section-disabled plugins
            if (!plugin.enabled || (insideSection && !activeSectionEnabled)) {
                continue;
            }
            if (plugin.id === this.networkSendId && blockSize <= this.networkTap[0].length) {
                const main = busBuffers.get(0);
                const rightOffset = outputChannelCount > 1 ? blockSize : 0;
                for (let frame = 0; frame < blockSize; frame++) {
                    this.networkTap[0][frame] = main[frame];
                    this.networkTap[1][frame] = main[rightOffset + frame];
                }
                this.networkTapCaptured = true;
            }
            let executionBypassed = this.isPluginExecutionBypassed(plugin);

            // Get the compiled processor function for this plugin type
            // Unsupported execution modes still use the normal channel and bus
            // result path below so pass-through routing remains explicit.
            const processor = executionBypassed ? null : pluginProcessors.get(plugin.type);
            const wasmEntry = executionBypassed
                ? null
                : (this.dspLive ? this.wasmInstances.get(plugin.id) : null);
            if (!executionBypassed && !processor && !wasmEntry?.ready && !plugin.iosAudioUnit) {
                if (!this.reportedMissingProcessors.has(plugin.type)) {
                    this.reportedMissingProcessors.add(plugin.type);
                    console.warn(`Processor function not found for type: ${plugin.type}`);
                    port.postMessage({
                        type: 'processorMissing',
                        pluginId: plugin.id,
                        pluginType: plugin.type
                    });
                }
                for (let ch = 0; ch < output.length; ch++) {
                    output[ch].fill(0);
                }
                this.lastMessageTime = lastMessageTime;
                this.clearAudioProcessingOverload();
                return true;
            }

            // Get or initialize plugin state/context
            let pluginContext = pluginContexts.get(plugin.id);
            if (!pluginContext) {
                pluginContext = {}; // Initialize empty context
                pluginContexts.set(plugin.id, pluginContext);
            }
            if (pluginContext.reportedSampleRate !== sampleRate) {
                pluginContext.reportedSampleRate = sampleRate;
                port.postMessage({ pluginId: plugin.id, sampleRate });
            }
            // Determine input and output buses for this plugin
            const inputBus = plugin.inputBus; // Use normalized property
            const outputBus = plugin.outputBus; // Use normalized property

            // Get the corresponding buffers
            const inputBuffer = busBuffers.get(inputBus);
            const outputBuffer = busBuffers.get(outputBus);

            // Skip if buses are invalid (should not happen if usedBuses logic is correct)
            if (!inputBuffer || !outputBuffer) {
                 console.error(`Invalid bus index for plugin ${plugin.id}: inputBus=${inputBus}, outputBus=${outputBus}`);
                 continue;
            }

            // --- 9a. Channel Processing Logic ---
            const targetChannelSpec = plugin.channel; // Use normalized property (null, "A", "L", "R", "34", etc.)
            let processingBuffer; // The buffer data passed TO the plugin processor
            let resultTargetBuffer; // The buffer where the result should ultimately be written (usually outputBuffer)
            let numProcessingChannels = 0; // How many channels the plugin processor function expects
            let tempBuffer;       // Temporary buffer if needed for isolation/copying
            let processMode = 'skip'; // 'all', 'pair', 'single', 'skip'
            let pairStartChannel = -1; // Starting channel index (0-based) for pairs
            let singleChannelIndex = -1;// Channel index (0-based) for single channel

            // Use the same normalized selection as capability checks and full-pipeline routing.
            const channelSelection = workletRoutingSelection(
                targetChannelSpec,
                outputChannelCount,
                executionBypassed
            );
            if (!channelSelection) {
                // The specifier does not name any channel layout. Leave processMode
                // at 'skip' so the plugin is bypassed instead of throwing out of
                // process(), which would permanently disable this processor.
                const invalidChannelKey = `${plugin.id}:${targetChannelSpec}`;
                if (!this.reportedInvalidChannels.has(invalidChannelKey)) {
                    this.reportedInvalidChannels.add(invalidChannelKey);
                    console.warn(`Invalid channel specifier "${targetChannelSpec}" for plugin ${plugin.id}`);
                }
            } else {
                if (channelSelection.mode === 'all') {
                    processMode = 'all';
                    numProcessingChannels = channelSelection.requiredChannels;
                } else if (channelSelection.mode === 'stereo-pair') {
                    processMode = 'pair';
                    pairStartChannel = channelSelection.firstChannel;
                    numProcessingChannels = channelSelection.requiredChannels;
                } else {
                    processMode = 'single';
                    singleChannelIndex = channelSelection.firstChannel;
                    numProcessingChannels = 1;
                }
            }

            if (processMode === 'skip') continue; // Skip plugin if channel spec is invalid for current config

            // --- 9b. Prepare Buffers for Plugin Execution ---
             const requiresCopy = (inputBus !== outputBus) || (processMode === 'pair') || (processMode === 'single');

            if (processMode === 'all') {
                if (requiresCopy) {
                    // Use Buffer Pool for all-channel processing when possible (Optimized)
                    if (outputChannelCount <= ET_DSP_MAX_CHANNELS && blockSize <= this.maxFrameCount) {
                        // Use pre-allocated buffer from pool
                        tempBuffer = this.getBufferPoolView(
                            'allChannels',
                            this.bufferPool.allChannels,
                            blockSize * outputChannelCount
                        );
                        const totalSize = blockSize * outputChannelCount;
                        // Copy input data to the buffer
                        tempBuffer.set(inputBuffer.subarray(0, totalSize));
                    } else {
                        // Fallback to dynamic allocation for non-standard sizes
                        tempBuffer = new Float32Array(inputBuffer); // Full copy
                    }
                    processingBuffer = tempBuffer;
                } else {
                    // Process directly in the input/output buffer (which are the same)
                    processingBuffer = inputBuffer; // Reference, no copy
                }
                resultTargetBuffer = outputBuffer; // Result goes directly to the output bus buffer
            } else if (processMode === 'pair') {
                // Use pre-allocated stereo buffer for pair processing (Optimized)
                if (blockSize <= this.maxFrameCount) {
                    tempBuffer = this.getBufferPoolView(
                        'stereo',
                        this.bufferPool.stereo,
                        blockSize * 2
                    );
                    // Zero out the buffer before use
                    tempBuffer.fill(0);
                } else {
                    // Fallback for non-standard block sizes
                    const stereoSize = blockSize * 2;
                    tempBuffer = new Float32Array(stereoSize);
                }
                // Copy the selected pair from inputBuffer to the temporary stereo buffer efficiently
                tempBuffer.set(inputBuffer.subarray(pairStartChannel * blockSize, (pairStartChannel + 1) * blockSize), 0); // Ch 1
                tempBuffer.set(inputBuffer.subarray((pairStartChannel + 1) * blockSize, (pairStartChannel + 2) * blockSize), blockSize); // Ch 2
                processingBuffer = tempBuffer; // Plugin processes this temp buffer
                // Result will be written back from tempBuffer to the correct place in outputBuffer later
            } else if (processMode === 'single') {
                // Use pre-allocated mono buffer for single channel processing (Optimized)
                if (blockSize <= this.maxFrameCount) {
                    tempBuffer = this.getBufferPoolView(
                        'mono',
                        this.bufferPool.mono,
                        blockSize
                    );
                    // Zero out the buffer before use
                    tempBuffer.fill(0);
                } else {
                    // Fallback for non-standard block sizes
                    tempBuffer = new Float32Array(blockSize);
                }
                // Copy the selected channel from inputBuffer to the temporary mono buffer
                tempBuffer.set(inputBuffer.subarray(singleChannelIndex * blockSize, (singleChannelIndex + 1) * blockSize));
                processingBuffer = tempBuffer; // Plugin processes this temp buffer
                 // Result will be written back from tempBuffer later
            }

            const inputCompensation = this.dspLatencyPlan?.nodeActions.get(plugin.id);
            if (inputCompensation?.inputDelayLine) {
                for (let offset = 0; offset < numProcessingChannels; offset++) {
                    const channel = channelSelection.firstChannel + offset;
                    inputCompensation.inputDelayLine.processChannel(
                        processingBuffer, offset * blockSize, blockSize, channel,
                        inputCompensation.inputDelays[channel]
                    );
                }
            }

            const spectrumTap = tapsActive && this.spectrumTaps.has(plugin.id)
                ? this.spectrumTapState.get(plugin.id)
                : null;
            if (spectrumTap && spectrumTap.nextQuantum !== this.spectrumTapQuantum) {
                this.resetSpectrumTapState(spectrumTap);
            }
            if (spectrumTap?.inputBuffer) {
                const tapPosition = this.dspLatencyPlan?.tapPositions[plugin.id];
                const delaySamples = tapPosition ? tapPosition.output - tapPosition.input : 0;
                if (spectrumTap.inputDelaySamples !== delaySamples) {
                    spectrumTap.inputDelaySamples = delaySamples;
                    spectrumTap.inputDelayLine = delaySamples > 0
                        ? new WorkletSampleDelayLine(1, delaySamples) : null;
                    this.resetSpectrumTapState(spectrumTap);
                }
                if (spectrumTap.inputBlock?.length !== blockSize) {
                    spectrumTap.inputBlock = new Float32Array(blockSize);
                }
                const inputBlock = spectrumTap.inputBlock;
                const scale = 1 / numProcessingChannels;
                for (let frame = 0; frame < blockSize; frame++) {
                    let sum = processingBuffer[frame];
                    for (let channel = 1; channel < numProcessingChannels; channel++) {
                        sum += processingBuffer[channel * blockSize + frame];
                    }
                    inputBlock[frame] = sum * scale;
                }
                // Compare the same source interval despite the effect's processing latency.
                spectrumTap.inputDelayLine?.processChannel(inputBlock, 0, blockSize, 0, delaySamples);
                let position = spectrumTap.position;
                for (let frame = 0; frame < blockSize; frame++) {
                    spectrumTap.inputBuffer[position] = inputBlock[frame];
                    position = (position + 1) & 4095;
                }
            }

            // --- 9d. Execute Plugin Processor Function ---
            if (spectrumTap) spectrumTap.nextQuantum = this.spectrumTapQuantum + 1;
            if (!executionBypassed) processedPlugin = true;
            let result = processingBuffer;
            let processedInWasm = false;
            if (!executionBypassed && wasmEntry?.ready && this.dspLive &&
                outputChannelCount <= ET_DSP_MAX_CHANNELS && blockSize <= this.maxFrameCount) {
                const sampleCount = numProcessingChannels * blockSize;
                const expectedMemory = this.dspBinding.memory?.buffer;
                if (!this.isDspArenaViewCurrent(processingBuffer, expectedMemory, sampleCount)) {
                    if (this.dspLive) this.failDspEngine('runtime', 'arena invalid before instance processing');
                    this.bypassCurrentBlock(input, output, outputChannelCount, blockSize);
                    if (powerEnabled) {
                        this._finishPowerFullProcess(
                            input,
                            output,
                            powerInputPower,
                            blockSize,
                            forceDryOutput,
                            'none'
                        );
                    }
                    this.clearAudioProcessingOverload();
                    return true;
                }
                const audioPtr = this.dspBinding.pointerForArenaView(processingBuffer);
                if (audioPtr !== null) {
                    this.snapshotDspHybridInput(processingBuffer, sampleCount);
                    let status = 0;
                    let processError = null;
                    try {
                        status = ET_STREAM_BOUNDARY_TIMING[plugin.type] === 'exact'
                            ? this.processExactStreamBlock(plugin.id, wasmEntry, audioPtr,
                                numProcessingChannels, blockSize, time,
                                this.dspLatencyPlan?.tapPositions?.[plugin.id]?.input ?? 0)
                            : this.dspBinding.instanceProcess(
                            wasmEntry.id,
                            audioPtr,
                            numProcessingChannels,
                            blockSize,
                            time
                        );
                    } catch (error) {
                        processError = error;
                    }
                    if (!this.isDspArenaViewCurrent(processingBuffer, expectedMemory, sampleCount)) {
                        if (this.dspLive) this.failDspEngine('runtime', 'arena invalid during instance processing');
                        this.bypassCurrentBlock(input, output, outputChannelCount, blockSize);
                        if (powerEnabled) {
                            this._finishPowerFullProcess(
                                input,
                                output,
                                powerInputPower,
                                blockSize,
                                forceDryOutput,
                                'none'
                            );
                        }
                        this.clearAudioProcessingOverload();
                        return true;
                    }
                    if (status === 0 && !processError) {
                        processedInWasm = true;
                        this.postDspRuntimeEvent(plugin, wasmEntry);
                    } else {
                        this.restoreDspHybridInput(processingBuffer, sampleCount);
                        this.runtimeFallback(
                            plugin,
                            processError ? (processError?.message || String(processError)) : `process returned ${status}`
                        );
                        executionBypassed = this.isPluginExecutionBypassed(plugin);
                    }
                }
            }

            const iosRenderer = plugin.iosAudioUnit ? this.iosAudioUnits.get(plugin.id)?.renderer : null;
            if (!executionBypassed && iosRenderer?.channels === numProcessingChannels &&
                    this.executionLatencySnapshot.get(plugin.id) === iosRenderer.latency) {
                iosRenderer.process(processingBuffer, blockSize, currentFrame);
            } else if (!executionBypassed && !requiresWasmExecution(plugin) &&
                !processedInWasm && processor && !plugin.iosAudioUnit) {
                // Preserve legacy clone-and-store semantics only when JavaScript runs.
                const context = { ...pluginContext, port };
                const processingParams = {
                    ...(plugin.parameters ?? {}),
                    id: plugin.id,
                    channelCount: numProcessingChannels,
                    blockSize,
                    sampleRate
                };
                try {
                    const addNoiseAfter = plugin.type === 'DynamicSaturationPlugin';
                    // Rebase the carrier at every stage so upstream gain cannot promote it into
                    // the audible signal path. Dynamic Saturation receives canonical silence and
                    // gets its carrier after the kernel to preserve its exact-silent equilibrium.
                    this._prepareDenormalProtectedInput(
                        processingBuffer,
                        numProcessingChannels,
                        blockSize,
                        currentFrame,
                        !addNoiseAfter
                    );
                    result = processor.call(context, context, processingBuffer, processingParams, time);
                    if (addNoiseAfter) {
                        this._addDenormalNoise(
                            result instanceof Float32Array ? result : processingBuffer,
                            numProcessingChannels,
                            blockSize,
                            currentFrame
                        );
                    }
                    pluginContexts.set(plugin.id, context);
                } catch(e) {
                    console.error(`Error executing plugin ${plugin.id} (${plugin.type}):`, e);
                    result = processingBuffer;
                }
            }


             // Determine the actual buffer containing the processed result
             // Plugins might modify `processingBuffer` in-place or return a new buffer instance.
             // Assume modification in-place unless result is a Float32Array.
             const finalResultBuffer = (result instanceof Float32Array) ? result : processingBuffer;

             if (!finalResultBuffer) continue; // Skip if result is invalid

             if (spectrumTap) {
                 if (spectrumTap.quality === 'hq' && spectrumTap.outputBlock?.length !== blockSize) {
                     spectrumTap.outputBlock = new Float32Array(blockSize);
                 }
                 const scale = 1 / numProcessingChannels;
                 for (let frame = 0; frame < blockSize; frame++) {
                     let sum = finalResultBuffer[frame];
                     for (let channel = 1; channel < numProcessingChannels; channel++) {
                         sum += finalResultBuffer[channel * blockSize + frame];
                     }
                     if (spectrumTap.quality === 'hq') {
                         spectrumTap.outputBlock[frame] = sum * scale;
                         continue;
                     }
                     spectrumTap.outputBuffer[spectrumTap.position] = sum * scale;
                     spectrumTap.position = (spectrumTap.position + 1) & 4095;
                     if ((spectrumTap.position & 2047) !== 0) continue;
                     // A restarted capture stays silent until the whole analysis window holds
                     // fresh samples; a partly zeroed window would read as a broadband burst.
                     if (spectrumTap.position === 0) spectrumTap.primed = true;
                     if (spectrumTap.primed &&
                         !(this.powerPolicy.enabled && !this.powerPolicy.uiTelemetryEnabled)) {
                         // Keep spectrum messages independent of plugin measurement throttling.
                         const outputBuffer = Float32Array.from(spectrumTap.outputBuffer);
                         const message = {
                             type: 'spectrumOverlay',
                             timing: globalThis.SpectrumTapContract.timing('normal', sampleRate,
                                 spectrumTap.generation, spectrumTap.frameIndex++,
                                 globalThis.currentFrame + frame + 1,
                                 Math.max(0, (this.dspLatencyPlan?.totalSamples || 0) -
                                     (this.dspLatencyPlan?.tapPositions?.[plugin.id]?.output || 0))),
                             endFrame: globalThis.currentFrame + blockSize,
                             spectrumPluginId: plugin.id,
                             mode: spectrumTap.mode,
                             quality: spectrumTap.quality,
                             outputBuffer,
                             bufferPosition: spectrumTap.position,
                             sampleRate,
                             time: currentTime
                         };
                         const transfer = [outputBuffer.buffer];
                         if (spectrumTap.inputBuffer) {
                             const inputBuffer = Float32Array.from(spectrumTap.inputBuffer);
                             message.inputBuffer = inputBuffer;
                             transfer.unshift(inputBuffer.buffer);
                         }
                         port.postMessage(message, transfer);
                     }
                 }
                 if (spectrumTap.quality === 'hq') {
                     const parameters = spectrumTap.analysisParameters;
                     parameters.blockSize = blockSize;
                     const inputFrame = spectrumTap.inputAnalyzer?.process(spectrumTap.inputBlock, parameters);
                     const outputFrame = spectrumTap.outputAnalyzer.process(spectrumTap.outputBlock, parameters);
                     if (outputFrame && !(this.powerPolicy.enabled && !this.powerPolicy.uiTelemetryEnabled)) {
                         const outputSpectrum = globalThis.MultiresSpectrum.decode(outputFrame, 4);
                         const inputSpectrum = inputFrame ? globalThis.MultiresSpectrum.decode(inputFrame, 4) : null;
                         const transfer = [outputSpectrum.current.buffer, outputSpectrum.peaks.buffer];
                         if (inputSpectrum) transfer.push(inputSpectrum.current.buffer, inputSpectrum.peaks.buffer);
                         port.postMessage({
                             type: 'spectrumOverlay',
                             timing: globalThis.SpectrumTapContract.timing('hq', sampleRate,
                                 spectrumTap.generation, spectrumTap.frameIndex++,
                                 spectrumTap.originFrame + outputSpectrum.captureEndSample,
                                 Math.max(0, (this.dspLatencyPlan?.totalSamples || 0) -
                                     (this.dspLatencyPlan?.tapPositions?.[plugin.id]?.output || 0))),
                             endFrame: globalThis.currentFrame + blockSize,
                             spectrumPluginId: plugin.id,
                             mode: spectrumTap.mode,
                             quality: spectrumTap.quality,
                             outputSpectrum,
                             inputSpectrum,
                             sampleRate,
                             time: currentTime
                         }, transfer);
                     }
                     spectrumTap.inputAnalyzer?.release(inputFrame);
                     spectrumTap.outputAnalyzer.release(outputFrame);
                 }
             }

             // --- 9e. Apply Result to Output Bus Buffer ---
             if (inputBus !== outputBus) {
                 this.applyDspMergeCompensation(
                     plugin.id,
                     processMode,
                     pairStartChannel,
                     singleChannelIndex,
                     outputBuffer,
                     finalResultBuffer,
                     outputChannelCount,
                     blockSize
                 );
                 // Additive mixing: Add the processed result to the output buffer
                 if (processMode === 'all') {
                     // Optimized: Use dedicated mixing buffer for better performance
                     // Avoid read/write overlap issues with separate mixing buffer
                     if (outputChannelCount <= ET_DSP_MAX_CHANNELS && blockSize <= this.maxFrameCount) {
                         // Use dedicated pre-allocated mixing buffer from pool
                         const mixBuffer = this.getBufferPoolView(
                             'mixing',
                             this.bufferPool.mixing,
                             totalSize
                         );
                         // Copy current output state to mixing buffer
                         mixBuffer.set(outputBuffer.subarray(0, totalSize));
                         // Add the processed result using optimized loop
                         for (let i = 0; i < totalSize; i++) {
                             mixBuffer[i] += finalResultBuffer[i];
                         }
                         // Copy mixed result back to output buffer
                         outputBuffer.set(mixBuffer.subarray(0, totalSize));
                     } else {
                         // Fallback for non-standard sizes - direct addition
                         for (let i = 0; i < totalSize; i++) {
                             outputBuffer[i] += finalResultBuffer[i];
                         }
                     }
                 } else if (processMode === 'pair') {
                     const offset1 = pairStartChannel * blockSize;
                     const offset2 = (pairStartChannel + 1) * blockSize;
                     // Optimized: Use subarray views and set() for channel processing
                     const ch1Output = outputBuffer.subarray(offset1, offset1 + blockSize);
                     const ch2Output = outputBuffer.subarray(offset2, offset2 + blockSize);
                     const ch1Input = finalResultBuffer.subarray(0, blockSize);
                     const ch2Input = finalResultBuffer.subarray(blockSize, blockSize * 2);
                     
                     // Add result using optimized loop (vectorizable)
                     for (let i = 0; i < blockSize; i++) {
                         ch1Output[i] += ch1Input[i]; // Add Ch1
                         ch2Output[i] += ch2Input[i]; // Add Ch2
                     }
                 } else if (processMode === 'single') {
                     const offset = singleChannelIndex * blockSize;
                     // Optimized: Use subarray view for better cache efficiency
                     const channelOutput = outputBuffer.subarray(offset, offset + blockSize);
                     
                     // Add result using optimized loop (vectorizable)
                     for (let i = 0; i < blockSize; i++) {
                         channelOutput[i] += finalResultBuffer[i];
                     }
                 }
             } else {
                 // Same input/output bus: Replace content in the output buffer
                 if (processMode === 'all') {
                     // If processing was done in-place (processingBuffer === outputBuffer) and result wasn't a new array,
                     // the outputBuffer is already updated.
                     // If a new buffer was returned by the plugin, copy it back.
                     if (finalResultBuffer !== outputBuffer) {
                         outputBuffer.set(finalResultBuffer);
                     }
                     // If requiresCopy was true (shouldn't be if inputBus === outputBus),
                     // this means tempBuffer was used, so copy finalResultBuffer back.
                     // This logic path needs careful review based on processor guarantees. Assuming direct modification or return.

                 } else if (processMode === 'pair') {
                     // Optimized: Copy the processed stereo pair using subarray views for better performance
                     const ch1Target = outputBuffer.subarray(pairStartChannel * blockSize, (pairStartChannel + 1) * blockSize);
                     const ch2Target = outputBuffer.subarray((pairStartChannel + 1) * blockSize, (pairStartChannel + 2) * blockSize);
                     
                     // Use set() for efficient block copy
                     ch1Target.set(finalResultBuffer.subarray(0, blockSize)); // Ch 1
                     ch2Target.set(finalResultBuffer.subarray(blockSize, blockSize * 2)); // Ch 2
                 } else if (processMode === 'single') {
                     // Optimized: Copy the processed mono channel using subarray view
                     const channelTarget = outputBuffer.subarray(singleChannelIndex * blockSize, (singleChannelIndex + 1) * blockSize);
                     channelTarget.set(finalResultBuffer);
                 }
             }


            // --- 9f. Handle Measurements & Message Throttling ---
            // Legacy JavaScript analyzers attach measurements to their result buffer.
            const measurements = result?.measurements;
            if (measurements) {
                if (measurements.hqFrame) {
                    const analysisContext = pluginContexts.get(plugin.id);
                    const frame = analysisContext.multiresFrame;
                    // Reuse the existing telemetry return protocol to bound in-flight HQ notifications.
                    if ((!this.powerPolicy.enabled || this.powerPolicy.uiTelemetryEnabled) && this.hqPacketPool.length > 0) {
                        const packet = this.hqPacketPool.pop();
                        packet.header.setUint16(0, frame.frameType, true);
                        packet.header.setUint16(2, 2, true);
                        packet.header.setUint32(4, plugin.id, true);
                        packet.header.setUint32(8, frame.payload.getUint32(24, true), true);
                        packet.header.setUint16(12, frame.bytes.length, true);
                        packet.header.setUint16(14, 0, true);
                        packet.bytes.set(frame.bytes, 16);
                        port.postMessage({ type: 'dspTelemetry', packet: packet.bytes.buffer,
                            bytes: 16 + frame.bytes.length, droppedFrames: 0,
                            routeRevision: this.networkRouteRevision,
                            endFrame: globalThis.currentFrame + blockSize }, [packet.bytes.buffer]);
                    }
                    analysisContext.multiresSpectrum.release(analysisContext.multiresFrame);
                    result.measurements = null;
                    continue;
                }
                if (this.powerPolicy.enabled && !this.powerPolicy.uiTelemetryEnabled) {
                    for (const queued of messageQueue.values()) {
                        globalThis.MultiresSpectrum?.releaseMeasurements(queued.measurements);
                    }
                    messageQueue.clear();
                    globalThis.MultiresSpectrum?.releaseMeasurements(measurements);
                    result.measurements = null;
                    continue;
                }
                const currentTimeMs = time * 1000;
                if (currentTimeMs - lastMessageTime >= MESSAGE_INTERVAL) {
                    // Drain queue first
                    if (messageQueue.size > 0) {
                        for (const [pluginId, data] of messageQueue) {
                            port.postMessage({ type: this.visualSyncEnabled ? 'processBufferSynced' : 'processBuffer', pluginId, ...data });
                            globalThis.MultiresSpectrum?.releaseMeasurements(data.measurements);
                        }
                        messageQueue.clear();
                    }
                    // Send current message immediately
                    port.postMessage({ type: this.visualSyncEnabled ? 'processBufferSynced' : 'processBuffer', pluginId: plugin.id, measurements, routeRevision: this.networkRouteRevision, endFrame: globalThis.currentFrame + blockSize });
                    globalThis.MultiresSpectrum?.releaseMeasurements(measurements);
                    lastMessageTime = currentTimeMs; // Update last sent time
                } else {
                    // Queue the message if interval hasn't passed
                    globalThis.MultiresSpectrum?.releaseMeasurements(messageQueue.get(plugin.id)?.measurements);
                    messageQueue.set(plugin.id, { measurements, routeRevision: this.networkRouteRevision, endFrame: globalThis.currentFrame + blockSize });
                }
                // Clear measurements after handling to avoid re-sending.
                result.measurements = null;
            }
        } // End of plugin processing loop

        // Update the instance's last message time state
        this.lastMessageTime = lastMessageTime;

        // --- 10. Final Output Generation ---
        const mainBusBuffer = busBuffers.get(0); // Get the final state of the main bus

        if (mainBusBuffer) {
            this.applyDspFinalOutputCompensation(
                mainBusBuffer,
                outputChannelCount,
                blockSize
            );
            // Determine the number of channels to actually copy to the physical output
            const outputChannelsToWrite = Math.min(output.length, outputChannelCount);

            // Optimization: Clear only the channels we are about to write?
            // Safer: Clear all physical output channels to prevent stale data.
            for (let ch = 0; ch < output.length; ch++) {
                output[ch].fill(0);
            }

            // Copy the processed data from the main bus to the physical output buffers
            for (let ch = 0; ch < outputChannelsToWrite; ch++) {
                const srcOffset = ch * blockSize;
                // Defensive check: ensure source offset is within bounds
                if (srcOffset < mainBusBuffer.length) {
                    // Use subarray and set for efficient block copy
                    output[ch].set(mainBusBuffer.subarray(srcOffset, Math.min(srcOffset + blockSize, mainBusBuffer.length)));
                } else {
                    // This case indicates a mismatch between outputChannelCount and mainBusBuffer size.
                    // Output channel will already be zeroed from the loop above.
                    console.warn(`Source offset ${srcOffset} out of bounds for mainBusBuffer (length ${mainBusBuffer.length}) when writing output channel ${ch}.`);
                }
            }
            this.applyOutputDelay(output, outputChannelCount, blockSize);
        } else {
            // Should not happen if bus 0 is always initialized. Fallback: zero out physical output.
            console.error("Main bus (0) buffer not found at the end of processing!");
            for (let ch = 0; ch < output.length; ch++) {
                output[ch].fill(0);
            }
        }


        // --- 11. Output Level Monitoring ---
        // Same AC-only check as input monitoring (see section 4) so that a
        // constant DC offset on the output (e.g. introduced by Exciter with
        // a non-zero bias) does not block sleep mode entry.
        let hasOutputSignal = false;
        const outputChannelsToCheck = Math.min(output.length, outputChannelCount);
        const outAcThreshold = 2 * silenceThresholdAmplitude;
        for (let channel = 0; channel < outputChannelsToCheck; channel++) {
            const channelData = output[channel];
            let cmin = Infinity, cmax = -Infinity;
            for (let i = 0; i < channelData.length; i++) {
                const v = channelData[i];
                if (v < cmin) cmin = v;
                if (v > cmax) cmax = v;
                if (cmax - cmin > outAcThreshold) break; // early exit
            }
            if (cmax - cmin > outAcThreshold) {
                hasOutputSignal = true;
                break;
            }
        }

        // Update last output active time if signal detected
        if (hasOutputSignal) {
            audioLevelMonitoring.lastOutputActiveTime = time;
        }

        this.pumpDspTelemetry(blockSize);

        if (powerEnabled) {
            this._finishPowerFullProcess(
                input,
                output,
                powerInputPower,
                blockSize,
                forceDryOutput,
                'js'
            );
        }

        this.finishAudioProcessingDeadline(
            audioProcessingStartedAt,
            blockSize,
            processedPlugin
        );

        // --- 12. Return Status ---
        // Return true to keep the processor alive
        return true;
    }
}

class RealtimeOutputKeepaliveProcessor extends AudioWorkletProcessor {
    constructor() {
        super();
        this.active = true;
        this.port.onmessage = event => {
            if (event.data?.type === 'stop') this.active = false;
        };
    }

    process() {
        return this.active;
    }
}

// Ensure the processor is registered with the correct name
try {
    registerProcessor('plugin-processor', PluginProcessor);
} catch (error) {
    console.error("Failed to register PluginProcessor:", error);
    // Fallback or error handling
}

try {
    registerProcessor('realtime-output-keepalive-processor', RealtimeOutputKeepaliveProcessor);
} catch (error) {
    console.error("Failed to register RealtimeOutputKeepaliveProcessor:", error);
}
