import { getPipelineAnalyzerOutputCapacity } from './slot-policy.js';
import { normalizeMeasurementSettings } from './mls.js';
import { getPipelineAnalysisRequirements } from './analysis-requirements.js';
import { SF2_TABLE_VERSION, SF2_TABLE_HEADER_WORDS } from '../sfz/asset.js';
import { getPluginFormatUnsupportedReason } from '../audio/plugin-execution-capabilities.js';
import { speakerVirtualizerAssetFrames } from '../ir-library/ir-asset-payload.js';
import { selectOfflineEngine, collectPluginHostStates, predictPluginHostSkipped } from '../native/offline-engine.js';
import { isIOSOfflineAudioUnit } from '../ios/plugin-host.js';

export class PipelineSnapshotError extends Error {
    constructor(code, details = {}) {
        super(code);
        this.name = 'PipelineSnapshotError';
        this.code = code;
        this.details = details;
    }
}

export class StalePipelineAnalysisRunError extends Error {
    constructor() {
        super('stale-pipeline-analysis-run');
        this.name = 'StalePipelineAnalysisRunError';
        this.code = 'stale-run';
    }
}

function cloneValue(value, seen = new Map()) {
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof ArrayBuffer) return value.slice(0);
    if (ArrayBuffer.isView(value)) {
        return new value.constructor(value);
    }
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
        const clone = [];
        seen.set(value, clone);
        for (const entry of value) clone.push(cloneValue(entry, seen));
        return clone;
    }
    const clone = {};
    seen.set(value, clone);
    for (const [key, entry] of Object.entries(value)) clone[key] = cloneValue(entry, seen);
    return clone;
}

function guardCurrent(isCurrent) {
    if (typeof isCurrent === 'function' && !isCurrent()) {
        throw new StalePipelineAnalysisRunError();
    }
}

function pluginType(plugin, prepared) {
    return prepared?.type || plugin?.constructor?.name || 'UnknownPlugin';
}

export function getAnalyzerAudioFormat(audioManager) {
    const context = audioManager?.contextManager?.audioContext || audioManager?.audioContext;
    // Hosts without an AudioContext (Android) report the rate once their engine has sent it.
    const sampleRate = context?.sampleRate ?? audioManager?.getReportedSampleRate?.();
    const channelCount = audioManager?.getOutputChannelCount?.() ??
        context?.destination?.channelCount;
    if (!(Number.isFinite(sampleRate) && sampleRate > 0) ||
        !Number.isInteger(channelCount) || channelCount < 1 || channelCount > 16) {
        return null;
    }
    return Object.freeze({ sampleRate, channelCount });
}

export function normalizeAnalyzerSlots(configuration, channelCount) {
    const inputChannel = configuration?.inputChannel;
    if (!Number.isInteger(inputChannel) || inputChannel < 0 || inputChannel >= channelCount) {
        throw new PipelineSnapshotError('input-channel-unavailable');
    }
    const usesOutputs = Array.isArray(configuration?.outputs);
    const sourceSlots = usesOutputs
        ? configuration.outputs
        : Array.isArray(configuration?.slots) ? configuration.slots : [];
    const slots = [];
    const selectedChannels = new Set();
    const activeSlotCount = getPipelineAnalyzerOutputCapacity(channelCount);
    for (let index = 0; index < sourceSlots.length && index < activeSlotCount; index += 1) {
        const source = sourceSlots[index];
        if ((!usesOutputs && source?.enabled !== true) || !Number.isInteger(source.channel) ||
            source.channel < 0 || source.channel >= channelCount) continue;
        if (selectedChannels.has(source.channel)) {
            throw new PipelineSnapshotError('duplicate-output-channel', {
                channel: source.channel
            });
        }
        selectedChannels.add(source.channel);
        const measurementId = typeof source.measurementId === 'string' && source.measurementId
            ? source.measurementId
            : null;
        const pointId = typeof source.pointId === 'string' && source.pointId
            ? source.pointId
            : null;
        slots.push(Object.freeze({
            index,
            enabled: true,
            channel: source.channel,
            measurementId,
            pointId,
            measurementStoreId: source.measurementStoreId ?? measurementId,
            pointStoreId: source.pointStoreId ?? pointId,
            measurementLabel: typeof source.measurementLabel === 'string'
                ? source.measurementLabel
                : null,
            pointLabel: typeof source.pointLabel === 'string' ? source.pointLabel : null
        }));
    }
    if (slots.length === 0) throw new PipelineSnapshotError('output-channel-unavailable');
    return Object.freeze({ inputChannel, slots: Object.freeze(slots) });
}

export function walkEffectivePipeline(preparedEntries, masterBypass) {
    if (masterBypass === true) return [];
    let sectionEnabled = true;
    const effective = [];
    for (const entry of preparedEntries) {
        if (pluginType(entry.plugin, entry.data) === 'SectionPlugin') {
            sectionEnabled = entry.data?.enabled !== false;
            continue;
        }
        if (entry.data?.enabled !== false && sectionEnabled) effective.push(entry);
    }
    return effective;
}

function normalizeRequirements(requirements) {
    const rawSlots = requirements?.requiredAssetSlots ?? [];
    const requiredAssetSlots = [...new Set(
        (Array.isArray(rawSlots) ? rawSlots : [])
            .filter(slot => Number.isInteger(slot) && slot >= 0)
    )];
    return {
        requiresWasm: requirements?.requiresWasm === true,
        requiredAssetSlots,
        warmupSamples: requirements?.warmupSamples
    };
}

function getWarmupSamples(requirements, parameters, sampleRate) {
    const value = typeof requirements.warmupSamples === 'function'
        ? requirements.warmupSamples(parameters, sampleRate)
        : requirements.warmupSamples;
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function requiresOfflineDspAsset(plugin, sampleRate, outputChannelCount) {
    if (typeof plugin?.isOfflineDspAssetRequired === 'function') {
        return plugin.isOfflineDspAssetRequired({ sampleRate, outputChannelCount }) === true;
    }
    return plugin?.offlineDspAssetRequired === true;
}

function requireAnalyzerWasmExecution(prepared) {
    if (prepared?.executionCapabilities?.requiresWasm === true) return prepared;
    const declared = prepared?.executionCapabilities;
    const executionCapabilities = Object.freeze({
        ...(declared && typeof declared === 'object' ? declared : {}),
        requiresWasm: true
    });
    return Object.freeze({
        ...(prepared && typeof prepared === 'object' ? prepared : {}),
        executionCapabilities
    });
}

function copyDspSnapshot(moduleInfo, enabledTypes, requiredTypes, preferredTypes, bytesOnly) {
    const missingTypes = [...requiredTypes].filter(type => !enabledTypes.has(type));
    if (missingTypes.length > 0) {
        throw new PipelineSnapshotError('wasm-unavailable', { pluginTypes: missingTypes });
    }
    const requestedTypes = new Set([...requiredTypes, ...preferredTypes]);
    if (requestedTypes.size === 0) return null;
    if (!moduleInfo) {
        if (requiredTypes.size > 0) {
            throw new PipelineSnapshotError('wasm-unavailable', {
                pluginTypes: [...requiredTypes]
            });
        }
        return null;
    }
    // IndexedDB cannot store compiled modules, so persisted snapshots carry bytes only.
    const module = !bytesOnly && moduleInfo.module && moduleInfo.moduleCloneable !== false
        ? moduleInfo.module
        : null;
    const bytes = !module && moduleInfo.bytes instanceof ArrayBuffer
        ? moduleInfo.bytes.slice(0)
        : null;
    if (!module && !bytes && requiredTypes.size > 0) {
        throw new PipelineSnapshotError('wasm-unavailable', { pluginTypes: [...requiredTypes] });
    }
    if (!module && !bytes) return null;
    return {
        module,
        bytes,
        simd: moduleInfo.simd === true,
        enabledTypes: [...enabledTypes].filter(type => requestedTypes.has(type))
    };
}

function irAssetSupportSamples(descriptor, type) {
    if (descriptor?.formatTag !== 1 || !(descriptor.payload instanceof ArrayBuffer) ||
        descriptor.payload.byteLength < 12) return 0;
    const frames = type === 'SpeakerVirtualizerPlugin'
        ? speakerVirtualizerAssetFrames(descriptor.payload)
        : new DataView(descriptor.payload).getUint32(8, true);
    const rateDivider = Number.isSafeInteger(descriptor.rateDivider) && descriptor.rateDivider > 0
        ? descriptor.rateDivider
        : 1;
    return frames > 0 ? (frames - 1) * rateDivider : 0;
}

function copyImpulseResponse(record, slot) {
    const data = record?.data;
    const samples = data instanceof Float32Array
        ? new Float32Array(data)
        : ArrayBuffer.isView(data)
            ? new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
            : null;
    if (!samples || samples.length === 0 ||
        !(Number.isFinite(record.sampleRate) && record.sampleRate > 0) ||
        !Number.isSafeInteger(record.onsetIndex) || record.onsetIndex < 0 ||
        record.onsetIndex >= samples.length) {
        throw new PipelineSnapshotError('speaker-ir-unreadable', {
            measurementId: slot.measurementId,
            pointId: slot.pointId
        });
    }
    return {
        channel: slot.channel,
        measurementId: slot.measurementId,
        pointId: slot.pointId,
        measurementLabel: slot.measurementLabel,
        pointLabel: slot.pointLabel,
        data: samples,
        sampleRate: record.sampleRate,
        onsetIndex: record.onsetIndex,
        refScale: Number.isFinite(record.refScale) && record.refScale > 0 ? record.refScale : 1
    };
}

function activePipeline(audioManager) {
    if (typeof audioManager?.getCurrentPipeline === 'function') {
        const pipeline = audioManager.getCurrentPipeline();
        return Array.isArray(pipeline) ? pipeline : [];
    }
    return Array.isArray(audioManager?.pipeline) ? audioManager.pipeline : [];
}

// Plugin IDs whose WebAssembly path is proven active in the live pipeline.
export function getActiveWasmPluginIds(audioManager) {
    const telemetry = audioManager?.getDspExecutionStateSnapshot?.();
    if (!Array.isArray(telemetry?.states)) return Object.freeze([]);
    return Object.freeze(telemetry.states
        .filter(entry => entry?.state === 'active' && Number.isInteger(entry.pluginId))
        .map(entry => entry.pluginId));
}

function isUntriggeredSoundFontAsset(entry, slot, descriptor) {
    if (slot !== 0 || entry.type !== 'SoundFontPlayerPlugin' ||
        entry.data?.parameters?.pm !== -1 ||
        !(descriptor.payload instanceof ArrayBuffer) ||
        descriptor.payload.byteLength < 32 + SF2_TABLE_HEADER_WORDS * 4) return false;
    const header = new DataView(descriptor.payload, 32);
    return header.getUint32(0, true) === 0x53465a &&
        header.getUint32(4, true) === SF2_TABLE_VERSION &&
        header.getUint32(36, true) === 0;
}

// Builds the offline-processing part of a snapshot (plugins, processors, DSP and assets),
// shared by the Pipeline Analyzer and the measurement hand-off.
async function collectProcessingSnapshot(options, format, isAnalysis = false) {
    const {
        audioManager,
        workletSync,
        resolveRequirements,
        isCurrent,
        preferredWasmPluginIds = [],
        assetTimeoutMs = 10000,
        dspBytesOnly = false
    } = options;
    const masterBypass = options.masterBypass ?? audioManager?.masterBypass === true;
    const originalEntries = [...(options.pipeline ?? activePipeline(audioManager))];
    if (typeof workletSync?.preparePluginData !== 'function') {
        throw new PipelineSnapshotError('pipeline-serialization-unavailable');
    }

    // Loading publishes the parameter packers used to serialize the native effects below.
    const moduleInfo = !masterBypass && originalEntries.length > 0
        ? await (audioManager.getOfflineDspModuleInfo?.() ?? audioManager.dspModuleInfo)
        : null;
    guardCurrent(isCurrent);
    const preparedEntries = originalEntries.map(plugin => ({
        plugin,
        data: cloneValue(workletSync.preparePluginData(plugin))
    }));
    const effectiveEntries = walkEffectivePipeline(preparedEntries, masterBypass);
    // H-22: with the native driver, enabled hosted nodes run in the offline engine.
    const effectivePlugins = effectiveEntries.map(entry => entry.plugin);
    const engine = selectOfflineEngine(effectivePlugins);
    const iosUnits = effectiveEntries.filter(({ plugin }) => isIOSOfflineAudioUnit(plugin));
    if (engine || iosUnits.length) {
        await globalThis.window.HostedPlugin.refreshStateBodies(originalEntries);
        guardCurrent(isCurrent);
    }
    // Offline iOS jobs always host available Audio Units through the worker, even with Core Audio.
    for (const { data } of iosUnits) {
        data.iosAudioUnit = true;
        data.unavailable = false;
    }
    const executionEntries = [];
    const requiredWasmTypes = new Set();
    const requiredWasmPluginIds = [];
    const expectedWasmBypassPluginIds = [];
    const expectedWasmBypassReasons = [];
    const preferredIdSet = new Set(
        (Array.isArray(preferredWasmPluginIds) ? preferredWasmPluginIds : [])
            .filter(Number.isInteger)
    );
    const preferredWasmTypes = new Set();
    const frozenPreferredWasmPluginIds = [];
    const enabledDspTypes = new Set(audioManager?.getEnabledDspTypes?.(null, moduleInfo) || []);

    for (const entry of effectiveEntries) {
        const staging = entry.plugin?.waitForOfflineDspAssetStaging?.(assetTimeoutMs);
        const pendingAsset = staging || (entry.plugin?.waitForOfflineDspAssetStaging &&
            entry.plugin.externalAssetInfo?.pending);
        if (staging) {
            const ready = await staging;
            guardCurrent(isCurrent);
            if (!ready) {
                throw new PipelineSnapshotError('asset-unavailable', {
                    name: pluginType(entry.plugin, entry.data),
                    effectName: entry.plugin.name,
                    missingSlots: [0]
                });
            }
        }
        const requirements = normalizeRequirements(
            resolveRequirements?.(entry.plugin, entry.data)
        );
        const offlineDspAssetRequired = requiresOfflineDspAsset(
            entry.plugin,
            format.sampleRate,
            format.channelCount
        );
        if (offlineDspAssetRequired) {
            entry.data = requireAnalyzerWasmExecution(entry.data);
        }
        const type = pluginType(entry.plugin, entry.data);
        const requiresWasm = offlineDspAssetRequired || requirements.requiresWasm ||
            entry.data?.executionCapabilities?.requiresWasm === true;
        const unsupportedReason = getPluginFormatUnsupportedReason(entry.data, format);
        const expectsExecutionBypass = requiresWasm && unsupportedReason !== null;
        if (expectsExecutionBypass) {
            // Announce why the bypass is expected so the analysis accepts that exact reason.
            expectedWasmBypassPluginIds.push(entry.data.id);
            expectedWasmBypassReasons.push({
                pluginId: entry.data.id,
                reason: unsupportedReason
            });
        } else if (requiresWasm) {
            requiredWasmTypes.add(type);
            requiredWasmPluginIds.push(entry.data.id);
        }
        const requiresActiveWasm = requiredWasmPluginIds.includes(entry.data.id);
        if (!requiresActiveWasm && !expectsExecutionBypass && preferredIdSet.has(entry.data.id) &&
            entry.data?.wasmParams instanceof Float32Array && enabledDspTypes.has(type)) {
            preferredWasmTypes.add(type);
            frozenPreferredWasmPluginIds.push(entry.data.id);
        }
        executionEntries.push({
            ...entry,
            requirements,
            type,
            expectsExecutionBypass,
            offlineDspAssetRequired,
            stagedAssetSignature: pendingAsset && offlineDspAssetRequired
                ? entry.plugin.externalAssetInfo?.assetSignature : null
        });
    }

    const processors = [];
    const registeredTypes = new Set();
    for (const entry of executionEntries) {
        if (registeredTypes.has(entry.type)) continue;
        if (typeof entry.plugin?.processorString !== 'string' ||
            typeof entry.plugin?.process !== 'function') {
            throw new PipelineSnapshotError('processor-unavailable', { name: entry.type });
        }
        registeredTypes.add(entry.type);
        processors.push({
            pluginType: entry.type,
            processor: entry.plugin.processorString,
            process: entry.plugin.process.toString()
        });
    }

    const assets = [];
    const sampleProviders = new Map();
    const assetRevisions = [];
    let assetSupportSamples = 1;
    for (const entry of executionEntries) {
        if (entry.expectsExecutionBypass) continue;
        if (options.prepareOriginalAssets && entry.plugin.offlineDspAssetFromOriginal) {
            const { assets: prepared, parameters } = await entry.plugin.createOfflineDspState({
                sampleRate: format.sampleRate, outputChannelCount: format.channelCount, isCurrent
            });
            guardCurrent(isCurrent);
            if (parameters && typeof entry.plugin.getWorkletPluginData === 'function') {
                const data = cloneValue(entry.plugin.getWorkletPluginData(parameters));
                entry.data = { ...entry.data, ...data };
                preparedEntries.find(candidate => candidate.plugin === entry.plugin).data = entry.data;
            }
            for (const [slot, descriptor] of prepared) {
                assets.push({ pluginId: entry.data.id, slot, ...descriptor });
                assetSupportSamples += irAssetSupportSamples(descriptor, entry.type);
            }
            continue;
        }
        const desiredSlots = [...(entry.plugin?.getWasmAssets?.().keys?.() || [])];
        const requiredSlots = [...new Set([
            ...entry.requirements.requiredAssetSlots,
            ...(entry.offlineDspAssetRequired ? [0] : []),
            ...desiredSlots
        ])];
        if (requiredSlots.length === 0) continue;
        if (typeof audioManager?.waitForEffectiveActiveWasmAssets !== 'function') {
            throw new PipelineSnapshotError('asset-barrier-unavailable', { name: entry.type });
        }
        const effective = await audioManager.waitForEffectiveActiveWasmAssets(
            entry.plugin,
            requiredSlots,
            { timeoutMs: assetTimeoutMs }
        );
        guardCurrent(isCurrent);
        if (!effective?.ready || (entry.stagedAssetSignature &&
            effective.assets.get(0)?.externalAssetSignature !== entry.stagedAssetSignature)) {
            throw new PipelineSnapshotError('asset-unavailable', {
                name: entry.type,
                effectName: entry.plugin.name,
                missingSlots: effective?.missingSlots || requiredSlots,
                timedOut: effective?.timedOut === true
            });
        }
        for (const slot of requiredSlots) {
            let descriptor = effective.assets.get(slot);
            const revision = effective.revisions.get(slot);
            assetRevisions.push({
                pluginId: entry.data.id,
                slot,
                operationRevision: revision.operationRevision,
                rejectedCandidate: effective.rejectedCandidates.get(slot) || null
            });
            // Analysis starts reset and sends no MIDI. An SF2/SF3 bank without
            // preview cannot generate audio, so its samples are unnecessary.
            // Keep the native processor and routing; SFZ effects can generate
            // audio independently and must not take this path.
            if (isAnalysis && isUntriggeredSoundFontAsset(entry, slot, descriptor)) continue;
            if (options.prepareAsset) {
                descriptor = await options.prepareAsset({ plugin: entry.plugin, type: entry.type, descriptor, moduleInfo });
                guardCurrent(isCurrent);
            }
            if (typeof descriptor.sampleProviderFactory === 'function') {
                if (!options.streamSamples || slot !== 0) {
                    throw new PipelineSnapshotError('asset-unavailable', {
                        name: entry.type,
                        effectName: entry.plugin.name,
                        missingSlots: [slot],
                        timedOut: false
                    });
                }
                sampleProviders.set(entry.data.id, descriptor.sampleProviderFactory);
            }
            // Runtime-only helpers such as context materializers cannot be cloned.
            const transportable = Object.fromEntries(
                Object.entries(descriptor).filter(([, value]) => typeof value !== 'function')
            );
            assets.push({ pluginId: entry.data.id, slot, ...transportable });
            assetSupportSamples += irAssetSupportSamples(descriptor, entry.type);
        }
    }

    return {
        processing: {
            sampleRate: format.sampleRate,
            channelCount: format.channelCount,
            plugins: preparedEntries.map(entry => entry.data),
            masterBypass,
            processors,
            dsp: copyDspSnapshot(moduleInfo, enabledDspTypes, requiredWasmTypes, preferredWasmTypes, dspBytesOnly),
            assets,
            ...(sampleProviders.size && { streamedPluginIds: [...sampleProviders.keys()] }),
            requiredWasmPluginIds,
            expectedWasmBypassPluginIds,
            expectedWasmBypassReasons,
            preferredWasmPluginIds: frozenPreferredWasmPluginIds,
            preferredWasmTypes: [...preferredWasmTypes],
            assetSupportSamples,
            ...(engine && {
                engine: true,
                pluginHostStates: collectPluginHostStates(originalEntries)
            }),
            ...(iosUnits.length && { iosAudioUnits: iosUnits.map(({ plugin }) => ({ id: plugin.id, cid: plugin.cid,
                stateRev: plugin._stateRev, state: plugin.st })) }),
            ...(predictPluginHostSkipped(effectivePlugins) && { pluginHostSomeSkipped: true })
        },
        executionEntries,
        assetRevisions,
        sampleProviders
    };
}

// Builds a self-contained processing snapshot of the live pipeline that can be persisted
// (DSP as bytes) and rendered offline by the analysis worker's 'render' request.
export async function buildPipelineProcessingSnapshot(options) {
    const { audioManager, isCurrent } = options || {};
    guardCurrent(isCurrent);
    const format = options?.format ?? getAnalyzerAudioFormat(audioManager);
    if (!format) throw new PipelineSnapshotError('audio-configuration-unavailable');
    const { processing, executionEntries, sampleProviders } = await collectProcessingSnapshot({
        ...options,
        resolveRequirements: options.resolveRequirements || getPipelineAnalysisRequirements,
        preferredWasmPluginIds: getActiveWasmPluginIds(audioManager),
        dspBytesOnly: true
    }, format);
    guardCurrent(isCurrent);
    return {
        snapshot: processing,
        sampleProviders,
        pluginNames: executionEntries.map(entry =>
            typeof entry.plugin?.name === 'string' && entry.plugin.name ? entry.plugin.name : entry.type)
    };
}

export async function buildPipelineAnalyzerSnapshot(options) {
    const { audioManager, configuration, measurementStore, isCurrent } = options || {};
    guardCurrent(isCurrent);
    const format = getAnalyzerAudioFormat(audioManager);
    if (!format) throw new PipelineSnapshotError('audio-configuration-unavailable');
    const selected = normalizeAnalyzerSlots(configuration, format.channelCount);
    const pipelineIdentity = audioManager?.currentPipeline === 'B' ? 'B' : 'A';
    const { processing, executionEntries, assetRevisions } =
        await collectProcessingSnapshot(options, format, true);
    const measurementSettings = normalizeMeasurementSettings(configuration?.measurementSettings);
    let warmupSamples = 0;
    if (measurementSettings.signalType === 'impulse') {
        for (const entry of executionEntries) {
            const declaredWarmup = getWarmupSamples(
                entry.requirements,
                entry.data?.parameters || {},
                format.sampleRate
            );
            if (declaredWarmup > warmupSamples) warmupSamples = declaredWarmup;
        }
    }

    const speakerResponses = [];
    for (const slot of selected.slots) {
        if (!slot.measurementId || !slot.pointId) {
            speakerResponses.push(null);
            continue;
        }
        if (!measurementStore) {
            throw new PipelineSnapshotError('measurement-store-unavailable', {
                measurementId: slot.measurementId,
                pointId: slot.pointId
            });
        }
        const record = await measurementStore.getImpulseResponse(
            slot.measurementStoreId,
            slot.pointStoreId
        );
        guardCurrent(isCurrent);
        if (!record) {
            throw new PipelineSnapshotError('speaker-ir-missing', {
                measurementId: slot.measurementId,
                pointId: slot.pointId
            });
        }
        speakerResponses.push(copyImpulseResponse(record, slot));
    }

    guardCurrent(isCurrent);
    const outputChannels = selected.slots.map(slot => slot.channel);
    return {
        snapshot: {
            ...processing,
            inputChannel: selected.inputChannel,
            outputChannels,
            measurementSettings,
            warmupSamples: Math.ceil(warmupSamples / 128) * 128
        },
        speakerResponses,
        provenance: {
            pipelineIdentity,
            masterBypass: processing.masterBypass,
            sampleRate: format.sampleRate,
            channelCount: format.channelCount,
            inputChannel: selected.inputChannel,
            outputs: selected.slots,
            measurementSettings,
            assetRevisions
        }
    };
}

export function collectPipelineAnalyzerTransferables(request) {
    const transferables = [];
    const seen = new Set();
    const visit = value => {
        if (!value || typeof value !== 'object') return;
        if (value instanceof ArrayBuffer) {
            if (!seen.has(value)) {
                seen.add(value);
                transferables.push(value);
            }
            return;
        }
        if (ArrayBuffer.isView(value)) {
            visit(value.buffer);
            return;
        }
        if (value instanceof WebAssembly.Module) return;
        if (Array.isArray(value)) {
            for (const entry of value) visit(entry);
            return;
        }
        for (const entry of Object.values(value)) visit(entry);
    };
    visit(request);
    return transferables;
}
