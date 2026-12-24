import { isHostedInstrument } from './audio-manager-live-midi.js';
import { isScoreFile, isMusicXmlFile, parseScoreAsync, SCORE_MAX_BYTES } from '../midi/score-file.js';
import { snapshotMidiPipeline, prepareOfflineMidiSession, prepareOfflineMidiPlayback, processOfflineMidiBlock, engineMidiTail, MIDI_MAX_TAIL_SECONDS } from './midi-offline.js';
import { OfflineEngine, ENGINE_BLOCK_FRAMES, selectOfflineEngine, collectEngineJob, predictPluginHostSkipped } from '../native/offline-engine.js';
import { isPluginHostType } from '../native/plugin-host-formats.js';
import { instantiateDsp, loadDspModule } from './dsp-wasm-loader.js';
import { getDspRolloutConfig, isWasmDspPreferenceOff } from './dsp-rollout.js';
import { buildOfflineGraphDescriptor } from './offline-graph-descriptor.js';
import { buildDspPipelineDescriptor } from './dsp-pipeline-descriptor.js';
import {
    getPluginExecutionChannelMode, getPluginExecutionUnsupportedReason, getPluginFormatUnsupportedReason
} from './plugin-execution-capabilities.js';
import { preflightOfflineOutput } from './audio-encoder.js';
import { sfzAssetWarmupSamples } from '../sfz/asset.js';
import { TelemetryHub } from './telemetry-hub.js';
import { prepareSfzAssetForContext, sfzPluginPreparationContext, sfzPlayerKind } from '../sfz/preparation-context.js';
import { SfzEffectCost } from '../sfz/effect-cost.js';
import { isIOSOfflineAudioUnit } from '../ios/plugin-host.js';

const OFFLINE_BLOCK_SIZE = 128;
const OFFLINE_MAX_WASM_CHANNELS = 16;
// Match the live host's separate SFZ and other-asset allowances.
const OFFLINE_DSP_ASSET_BUDGET_BYTES = 128 * 1024 * 1024;
const OFFLINE_DSP_SFZ_ASSET_BUDGET_BYTES = 1024 * 1024 * 1024;

/**
 * OfflineProcessor - Handles offline audio processing
 */
export class OfflineProcessor {
    /**
     * Create a new OfflineProcessor instance
     * @param {Object} contextManager - Reference to the AudioContextManager
     * @param {Object} audioEncoder - Reference to the AudioEncoder
     * @param {Object} dspDependencies - Injectable WASM host dependencies
     */
    constructor(contextManager, audioEncoder, dspDependencies = {}) {
        this.contextManager = contextManager;
        this.audioEncoder = audioEncoder;
        this.offlineContext = null;
        this.offlineWorkletNode = null;
        this.isOfflineProcessing = false;
        this.isCancelled = false;
        this.encodingAbortController = null;
        this.dspDependencies = {
            loadDspModule: dspDependencies.loadDspModule || loadDspModule,
            instantiateDsp: dspDependencies.instantiateDsp || instantiateDsp,
            getDspRolloutConfig: dspDependencies.getDspRolloutConfig || getDspRolloutConfig,
            getModuleInfo: dspDependencies.getModuleInfo || (() => globalThis.window?.audioManager?.dspModuleInfo || null),
            warning: dspDependencies.warning || (message => globalThis.console?.warn?.(message))
        };
    }
    
    /**
     * Process an audio file offline
     * @param {File} file - The audio file to process
     * @param {Array} pipeline - Array of plugin instances
     * @param {Function} progressCallback - Callback for progress updates
     * @param {Object} outputSettings - Normalized offline output settings snapshot
     * @returns {Promise<Object|null>} - Encoded output metadata, or null when canceled
     */
    async processAudioFile(file, pipeline, progressCallback = null, outputSettings = null) {
        // Plan 1.3: the notice does not depend on whether the offline engine ran the job.
        const pluginHostSkipped = predictPluginHostSkipped(this.getSectionAwareActivePlugins(pipeline));
        const output = await this.renderAudioFile(file, pipeline, progressCallback, outputSettings);
        return output && pluginHostSkipped ? { ...output, pluginHostSkipped } : output;
    }

    async renderAudioFile(file, pipeline, progressCallback, outputSettings) {
        if (this.isOfflineProcessing) {
            throw new Error('Offline processing is already in progress');
        }
        this.isOfflineProcessing = true;
        this.isCancelled = false;
        this.encodingAbortController = new AbortController();
        let requiredOfflineDspAssetPlugins = null;
        let processingError = null;
        let dspSession = null;
        let midiSession = null;
        let midiTimeline = null;
        const midiInput = isScoreFile(file);
        try {
            // H-22: with the native driver, enabled hosted nodes run in the offline engine.
            const active = this.getSectionAwareActivePlugins(pipeline);
            const iosAudioUnits = active.some(isIOSOfflineAudioUnit);
            const useEngine = selectOfflineEngine(active);
            if (this.isCancelled) return null;
            if (midiInput && !useEngine && !iosAudioUnits) pipeline = snapshotMidiPipeline(pipeline,
                outputSettings?.sampleRate ?? this.contextManager.audioContext.sampleRate);
            const offlineDspAssetCandidates = this.captureOfflineDspAssetCandidates(pipeline);
            // Read file as ArrayBuffer and decode audio data
            if (midiInput && file.size > SCORE_MAX_BYTES) {
                const error = new Error('This score file is too large to render.');
                error.code = isMusicXmlFile(file) ? 'musicxml-too-large' : 'midi-too-large';
                throw error;
            }
            const arrayBuffer = await file.arrayBuffer();
            if (midiInput) midiTimeline = await parseScoreAsync(arrayBuffer, {
                fileName: file.name, signal: this.encodingAbortController.signal
            });
            // The engine renders at the live rate its plugin data was built for; the encoder converts.
            const midiSampleRate = useEngine || iosAudioUnits ? this.contextManager.audioContext.sampleRate
                : outputSettings?.sampleRate ?? this.contextManager.audioContext.sampleRate;
            const audioBuffer = midiTimeline ? { numberOfChannels: 2,
                length: Math.max(1, Math.ceil(midiTimeline.duration * midiSampleRate)), sampleRate: midiSampleRate }
                : await this.contextManager.audioContext.decodeAudioData(arrayBuffer);

            // Resolve required assets against the actual render width, while retaining
            // the section-aware plugin membership captured at render start.
            const { numberOfChannels, sampleRate } = audioBuffer;
            let totalSamples = audioBuffer.length + (midiTimeline ? MIDI_MAX_TAIL_SECONDS * sampleRate : 0);
            const outputChannelCount = this.getOfflineOutputChannelCount(numberOfChannels);
            const format = { sampleRate, channelCount: outputChannelCount };
            // A route outside the render width has no input or output, even in bypass.
            const hasRoute = plugin => getPluginExecutionChannelMode(plugin.channel, outputChannelCount) !== null;
            if (!pipeline.every(hasRoute)) pipeline = pipeline.filter(hasRoute);
            preflightOfflineOutput({
                numberOfChannels: outputChannelCount,
                length: iosAudioUnits && midiTimeline ? audioBuffer.length : totalSamples,
                sampleRate
            }, outputSettings);
            if (useEngine) {
                const engineJob = await collectEngineJob(pipeline, active, globalThis.window.audioManager, {
                    format,
                    isCurrent: () => !this.isCancelled
                });
                if (this.isCancelled) return null;
                return await this.processWithEngine(engineJob, {
                    audioBuffer, midiTimeline, pipeline, outputChannelCount, outputSettings, progressCallback });
            }
            if (iosAudioUnits) {
                if (midiTimeline) this.ensureOfflineInstrument(active.filter(hasRoute), true);
                return await this.processWithIOSAudioUnits({ audioBuffer, midiTimeline, pipeline,
                    outputChannelCount, outputSettings, progressCallback });
            }
            const assetCandidates = offlineDspAssetCandidates.filter(plugin =>
                !getPluginFormatUnsupportedReason(plugin, format));
            requiredOfflineDspAssetPlugins = this.captureRequiredOfflineDspAssetPlugins(
                assetCandidates,
                { sampleRate, outputChannelCount }
            );
            const offlineDspAssetRequirements = await this.resolveOfflineDspAssetRequirements(
                assetCandidates,
                { sampleRate, outputChannelCount, isCurrent: () => !this.isCancelled },
                requiredOfflineDspAssetPlugins
            );
            if (this.isCancelled) return null;

            // Check if there are any enabled plugins
            const hasEnabledPlugins = pipeline.some(plugin => 
                plugin.constructor.name !== 'SectionPlugin' && plugin.enabled
            );
            
            if (midiTimeline) this.ensureOfflineInstrument(this.getSectionAwareActivePlugins(pipeline));
            if (!hasEnabledPlugins) {
                this.ensureRequiredOfflineDspAssetsReady(requiredOfflineDspAssetPlugins, null);
                let outputBuffer = audioBuffer;
                if (outputChannelCount !== numberOfChannels) {
                    outputBuffer = this.contextManager.audioContext.createBuffer(
                        outputChannelCount,
                        totalSamples,
                        sampleRate
                    );
                    for (let channel = 0; channel < numberOfChannels; channel++) {
                        outputBuffer.getChannelData(channel).set(audioBuffer.getChannelData(channel));
                    }
                }
                return await this.encodeOutput(outputBuffer, outputSettings, progressCallback);
            }

            // Define the actual output channel count - may be higher than the file's channel count
            // Create offline context for final rendering
            if (!midiTimeline) this.offlineContext = this.contextManager.createOfflineContext(
                outputChannelCount, totalSamples, sampleRate
            );
            
            // Store reference to pipeline for processing
            this.pipeline = pipeline;

            // Create buffer for processed audio
            let processedBuffer = midiTimeline ? null :
                this.offlineContext.createBuffer(outputChannelCount, totalSamples, sampleRate);

            dspSession = await this.createOfflineDspSession(
                pipeline,
                sampleRate,
                outputChannelCount,
                requiredOfflineDspAssetPlugins,
                offlineDspAssetRequirements,
                { midiTimeline }
            );
            if (this.isCancelled) {
                this.cleanupOfflineResources();
                return null;
            }
            this.ensureRequiredOfflineDspAssetsReady(requiredOfflineDspAssetPlugins, dspSession);
            if (midiTimeline) {
                midiSession = prepareOfflineMidiSession(dspSession, midiTimeline,
                    this.getSectionAwareActivePlugins(pipeline), sampleRate);
                totalSamples = Math.max(1, Math.ceil((midiTimeline.duration + midiSession.tailSeconds) * sampleRate));
                this.offlineContext = this.contextManager.createOfflineContext(outputChannelCount, totalSamples, sampleRate);
                processedBuffer = this.offlineContext.createBuffer(outputChannelCount, totalSamples, sampleRate);
            }

            const configureGraph = () => this.prepareOfflineDspGraph(
                dspSession, pipeline, outputChannelCount, sampleRate);
            if (midiSession) {
                let ready;
                try {
                    ready = await prepareOfflineMidiPlayback(midiSession, dspSession, {
                        configureGraph,
                        isCancelled: () => this.isCancelled || dspSession.closed,
                        processPending: entry => {
                            const silence = dspSession.binding.getArenaViews().scratch.allChannels
                                .subarray(0, outputChannelCount * OFFLINE_BLOCK_SIZE);
                            silence.fill(0);
                            const status = dspSession.binding.instanceProcess(entry.instanceId,
                                dspSession.binding.pointerForArenaView(silence), outputChannelCount,
                                OFFLINE_BLOCK_SIZE, 0);
                            if (status !== 0) throw this.requiredOfflineDspExecutionError(dspSession, entry.plugin);
                        }
                    });
                } catch (error) {
                    if (this.isCancelled || dspSession.closed) return null;
                    this.flushOfflineDspDiagnostics(dspSession);
                    this.warnOfflineDspOnce(dspSession, 'midi-prepare', `MIDI preparation failed: ${error.message}`);
                    const failure = new Error('The instrument could not be prepared. Load it again or choose another instrument.');
                    failure.userMessageKey = 'sfzNotePlayer.error.prepare';
                    throw failure;
                }
                if (!ready) return null;
                dspSession.arena = dspSession.binding.getArenaViews();
            } else configureGraph();

            // Map to hold plugin-specific processing contexts
            const pluginContexts = new Map();
            const createContext = (pluginId) => {
                if (!pluginContexts.has(pluginId)) {
                    pluginContexts.set(pluginId, {
                        sampleRate,
                        currentTime: 0,
                        initialized: false
                    });
                }
                return pluginContexts.get(pluginId);
            };

            let lastProgressUpdate = 0;
            const PROGRESS_UPDATE_INTERVAL = 16; // ~60fps

            // Process audio in blocks
            for (let offset = 0; offset < totalSamples; offset += OFFLINE_BLOCK_SIZE) {
                this.ensureRequiredOfflineDspAssetsReady(requiredOfflineDspAssetPlugins, dspSession);
                const remainingSamples = totalSamples - offset;
                const blockSize = remainingSamples < OFFLINE_BLOCK_SIZE ? remainingSamples : OFFLINE_BLOCK_SIZE;
                const totalSize = blockSize * outputChannelCount;
                const inputBlock = new Float32Array(totalSize);

                // Interleave channel data into a single block
                const inputChannelsToCopy = midiTimeline ? 0 :
                    numberOfChannels < outputChannelCount ? numberOfChannels : outputChannelCount;
                for (let ch = 0; ch < inputChannelsToCopy; ch++) {
                    const channelData = audioBuffer.getChannelData(ch);
                    const channelOffset = ch * blockSize;
                    for (let i = 0; i < blockSize; i++) {
                        inputBlock[channelOffset + i] = channelData[offset + i];
                    }
                }

                if (midiSession) processOfflineMidiBlock(midiSession, dspSession, offset, blockSize);
                const finalBlock = (dspSession?.graphGeneration
                    ? await this.processOfflineDspGraph({ session: dspSession, inputBlock,
                        outputChannelCount, blockSize, offset, sampleRate })
                    : this.tryProcessOfflineDspPipeline({
                    session: dspSession,
                    pipeline,
                    inputBlock,
                    sampleRate,
                    outputChannelCount,
                    blockSize,
                    offset
                })) || this.processOfflineHybridBlock({
                    session: dspSession,
                    pipeline,
                    inputBlock,
                    sampleRate,
                    outputChannelCount,
                    blockSize,
                    offset,
                    pluginContexts,
                    createContext
                });

                // De-interleave processed data from Main bus back into the processed buffer
                for (let ch = 0; ch < outputChannelCount; ch++) {
                    const channelData = processedBuffer.getChannelData(ch);
                    const channelOffset = ch * blockSize;
                    for (let i = 0; i < blockSize; i++) {
                        channelData[offset + i] = finalBlock[channelOffset + i];
                    }
                }

                // Throttle progress updates (~60fps)
                const currentTime = performance.now();
                if (progressCallback && currentTime - lastProgressUpdate >= PROGRESS_UPDATE_INTERVAL) {
                    const progress = Math.round(((offset + blockSize) / totalSamples) * 90);
                    progressCallback(progress);
                    lastProgressUpdate = currentTime;
                }

                // Check for cancellation
                if (this.isCancelled) {
                    this.cleanupOfflineResources();
                    return null;
                }

                // Yield to UI updates between blocks
                if (offset % (OFFLINE_BLOCK_SIZE * (midiTimeline ? 256 : 8)) === 0) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                }
            }

            if (midiTimeline) {
                // Drain the full proven bound/budget. Only the encoder, after rate
                // conversion, can identify trailing frames its codec stores as zero.
                this.cleanupOfflineResources();
                const output = await this.encodeOutput(processedBuffer, outputSettings, progressCallback,
                    { trimTrailingZerosAfterSeconds: midiTimeline.duration });
                return output ? { ...output, tailLimitReached: midiSession.tailLimitReached,
                    tailLimitSeconds: midiSession.tailLimitReached ? MIDI_MAX_TAIL_SECONDS : null } : null;
            }

            // Create source node for final offline rendering
            const sourceNode = this.offlineContext.createBufferSource();
            sourceNode.buffer = processedBuffer;
            sourceNode.connect(this.offlineContext.destination);

            let renderedBuffer;
            try {
                sourceNode.start();
                renderedBuffer = await this.offlineContext.startRendering();
                if (!renderedBuffer || renderedBuffer.length === 0) {
                    throw new Error('Rendering produced empty buffer');
                }
                if (progressCallback) {
                    progressCallback(90);
                }
            } catch (error) {
                throw new Error(`Processing failed: ${error.message}`);
            } finally {
                this.cleanupOfflineResources(sourceNode);
            }
            return await this.encodeOutput(renderedBuffer, outputSettings, progressCallback);
        } catch (error) {
            this.cleanupOfflineResources();
            if (midiInput && error?.code?.startsWith('musicxml-')) {
                error.userMessageKey = error.code === 'musicxml-unsupported' ? 'musicxml.error.unsupported'
                    : error.code === 'musicxml-too-large' ? 'musicxml.error.tooLarge' : 'musicxml.error.corrupt';
            }
            if (midiInput && error?.code?.startsWith('midi-')) {
                error.userMessageKey = error.code === 'midi-unsupported' ? 'midi.error.unsupported'
                    : ['midi-too-large', 'midi-too-dense'].includes(error.code) ? 'midi.error.tooLarge' : 'midi.error.corrupt';
            }
            processingError = error;
        } finally {
            this.destroyOfflineDspSession(dspSession);
            this.isOfflineProcessing = false;
            this.encodingAbortController = null;
        }

        if (this.isCancelled || processingError?.userMessageKey === 'status.processingCanceled') return null;
        if (processingError?.userMessageKey) throw processingError;
        throw new Error(`File processing error: ${processingError.message}`);
    }

    ensureOfflineInstrument(activePlugins, acceptHosted = false) {
        if (activePlugins.some(plugin =>
            (plugin.constructor.name === 'SoundFontPlayerPlugin' && plugin.sf) ||
            (acceptHosted && isHostedInstrument(plugin)))) return;
        const error = new Error('Add SFZ Player and choose an instrument from SFZ Library before rendering MIDI.');
        error.userMessageKey = 'sfzPlayer.error.offlineInstrument';
        throw error;
    }

    async processWithIOSAudioUnits({ audioBuffer, midiTimeline, pipeline, outputChannelCount,
        outputSettings, progressCallback }) {
        const [{ buildPipelineProcessingSnapshot }, { requestPipelineRender }] = await Promise.all([
            import('../pipeline-analyzer/pipeline-snapshot.js'), import('../pipeline-analyzer/render-request.js')
        ]);
        const signal = this.encodingAbortController.signal;
        const { sampleRate } = audioBuffer;
        const preparation = { sampleRate, outputChannelCount, midiTimeline };
        let built;
        try {
            built = await buildPipelineProcessingSnapshot({
                audioManager: window.audioManager,
                workletSync: window.pipelineManager?.core?.workletSync,
                pipeline,
                masterBypass: false,
                streamSamples: true,
                prepareOriginalAssets: true,
                format: { sampleRate, channelCount: outputChannelCount },
                prepareAsset: ({ plugin, type, descriptor, moduleInfo }) => {
                    preparation.moduleInfo = moduleInfo;
                    return this.prepareOfflineSfzAsset(preparation, plugin, type, descriptor);
                },
                isCurrent: () => !signal.aborted
            });
        } finally { preparation.effectCost?.close(); }
        const { snapshot, sampleProviders } = built;
        signal.throwIfAborted();
        const input = Array.from({ length: outputChannelCount }, (_, channel) => {
            const samples = new Float32Array(audioBuffer.length);
            if (!midiTimeline && channel < audioBuffer.numberOfChannels) samples.set(audioBuffer.getChannelData(channel));
            return samples;
        });
        const midiTail = midiTimeline && engineMidiTail(midiTimeline, this.getSectionAwareActivePlugins(pipeline),
            { tail: () => 0 }, 0, sampleRate);
        let result;
        try {
            result = await requestPipelineRender(snapshot, input, { signal, midiTimeline, midiTail, sampleProviders,
                onProgress: progressCallback && (ratio => progressCallback(Math.round(ratio * 90))) });
        } catch (error) {
            if (error.code === 'plugin-host-failed') {
                error.userMessageKey = 'pluginHost.processing.failed';
                error.userMessageValues = { format: 'Audio Unit' };
            } else if (error.code === 'asset-unavailable' || error.code === 'preparation-timeout') {
                error.userMessageKey = 'sfzNotePlayer.error.prepare';
            }
            throw error;
        }
        signal.throwIfAborted();
        const channels = midiTimeline ? result.channels : result;
        const length = channels[0].length;
        preflightOfflineOutput({ numberOfChannels: outputChannelCount, length, sampleRate }, outputSettings);
        const output = this.contextManager.audioContext.createBuffer(outputChannelCount, length, sampleRate);
        channels.forEach((samples, channel) => output.getChannelData(channel).set(samples));
        const encoded = await this.encodeOutput(output, outputSettings, progressCallback, midiTimeline
            ? { trimTrailingZerosAfterSeconds: midiTimeline.duration } : {});
        return encoded && midiTimeline ? { ...encoded, tailLimitReached: result.tail.tailLimitReached,
            tailLimitSeconds: result.tail.tailLimitReached ? MIDI_MAX_TAIL_SECONDS : null } : encoded;
    }

    // Renders the job in the offline engine, which runs for this job only (H-22). Like the
    // WebAssembly path, the output keeps the pipeline latency.
    async processWithEngine(job, { audioBuffer, midiTimeline, pipeline, outputChannelCount, outputSettings, progressCallback }) {
        const { sampleRate } = audioBuffer;
        const engine = await OfflineEngine.open('file', { sampleRate, channelCount: outputChannelCount });
        let skipped = false, tail = null;
        const rendered = await engine.run(async () => {
            skipped = await engine.configure(job);
            if (this.isCancelled) return null;
            const midiPlugins = midiTimeline ? this.getSectionAwareActivePlugins(pipeline).filter(plugin =>
                !isPluginHostType(plugin.constructor.name) || engine.isHostedRunning(plugin.id)) : null;
            if (midiPlugins) this.ensureOfflineInstrument(midiPlugins, true);
            await engine.reset();
            let length = audioBuffer.length;
            if (midiTimeline) {
                await engine.midi(midiTimeline);
                tail = engineMidiTail(midiTimeline, midiPlugins, engine, await engine.latency(), sampleRate);
                length = Math.max(1, Math.ceil((midiTimeline.duration + tail.tailSeconds) * sampleRate));
            }
            const output = this.contextManager.audioContext.createBuffer(outputChannelCount, length, sampleRate);
            const block = new Float32Array(ENGINE_BLOCK_FRAMES * outputChannelCount);
            for (let offset = 0; offset < length; offset += ENGINE_BLOCK_FRAMES) {
                if (this.isCancelled) return null;
                const frames = length - offset < ENGINE_BLOCK_FRAMES ? length - offset : ENGINE_BLOCK_FRAMES;
                block.fill(0);
                if (!midiTimeline) {
                    for (let channel = 0; channel < audioBuffer.numberOfChannels; channel++) {
                        block.set(audioBuffer.getChannelData(channel).subarray(offset, offset + frames),
                            channel * ENGINE_BLOCK_FRAMES);
                    }
                }
                const samples = await engine.render(block, ENGINE_BLOCK_FRAMES);
                for (let channel = 0; channel < outputChannelCount; channel++) {
                    output.getChannelData(channel).set(samples.subarray(channel * ENGINE_BLOCK_FRAMES,
                        channel * ENGINE_BLOCK_FRAMES + frames), offset);
                }
                progressCallback?.(Math.round((offset + frames) / length * 90));
            }
            return output;
        }, { resident: false });
        if (!rendered) return null;
        const output = await this.encodeOutput(rendered, outputSettings, progressCallback,
            midiTimeline ? { trimTrailingZerosAfterSeconds: midiTimeline.duration } : {});
        if (!output) return null;
        return { ...output, pluginHostSkipped: skipped, ...(tail && { tailLimitReached: tail.tailLimitReached,
            tailLimitSeconds: tail.tailLimitReached ? MIDI_MAX_TAIL_SECONDS : null }) };
    }

    async encodeOutput(audioBuffer, outputSettings, progressCallback, encodingOptions = {}) {
        if (this.isCancelled) return null;
        if (typeof this.audioEncoder.encode !== 'function') {
            const result = this.audioEncoder.encodeWAV(audioBuffer);
            progressCallback?.(100);
            return result;
        }
        const result = await this.audioEncoder.encode(audioBuffer, outputSettings, {
            ...encodingOptions,
            signal: this.encodingAbortController?.signal,
            onProgress: ({ phase, progress }) => {
                if (!progressCallback) return;
                if (phase === 'resampling') {
                    progressCallback(90 + Math.round((progress || 0) * 4));
                } else if (phase === 'encoding') {
                    progressCallback(progress === 1 ? 100 : 95);
                }
            }
        });
        return this.isCancelled ? null : result;
    }

    captureOfflineDspAssetCandidates(pipeline) {
        return this.getSectionAwareActivePlugins(pipeline).filter(
            plugin => plugin.constructor.name !== 'SectionPlugin'
        );
    }

    captureRequiredOfflineDspAssetPlugins(candidates, context = {}) {
        return new Set(candidates.filter(plugin => {
            if (typeof plugin.isOfflineDspAssetRequired === 'function') {
                return plugin.isOfflineDspAssetRequired(context) === true;
            }
            return plugin.offlineDspAssetRequired === true;
        }));
    }

    async resolveOfflineDspAssetRequirements(candidates, context, requiredPlugins) {
        const results = new Map();
        for (const plugin of candidates) {
            if (typeof plugin.resolveOfflineDspAssetRequirement !== 'function') continue;
            try {
                const requirement = await plugin.resolveOfflineDspAssetRequirement(context);
                results.set(plugin, { requirement });
                if (requirement?.required === true) requiredPlugins.add(plugin);
                else if (requirement?.required === false) requiredPlugins.delete(plugin);
            } catch (error) {
                results.set(plugin, { error });
            }
        }
        return results;
    }

    ensureRequiredOfflineDspAssetsReady(requiredPlugins, session) {
        for (const plugin of requiredPlugins) {
            const entry = session && !session.closed ? session.entries.get(plugin) : null;
            if (entry && !entry.disabled && entry.offlineAssetsReady) continue;
            const typeName = plugin?.constructor?.name || 'plugin';
            this.dspDependencies.warning(
                `[dsp-wasm] offline required asset preparation failed for ${typeName}`
            );
            const error = new Error(`Required offline DSP asset was not prepared for ${typeName}`);
            error.userMessageKey = plugin?.offlineDspAssetErrorMessageKey || 'irReverb.error.prepare';
            throw error;
        }
    }

    isRequiredOfflineDspAssetPlugin(session, plugin) {
        return session?.requiredAssetPlugins?.has(plugin) === true;
    }

    requiredOfflineDspExecutionError(session, plugin) {
        const typeName = plugin?.constructor?.name || 'plugin';
        this.warnOfflineDspOnce(
            session,
            `required-execution:${plugin?.id ?? typeName}`,
            `required asset execution failed for ${typeName}`
        );
        const error = new Error(`Required offline DSP asset stopped executing for ${typeName}`);
        error.userMessageKey = plugin?.offlineDspAssetErrorMessageKey || 'irReverb.error.prepare';
        return error;
    }

    ensureRequiredOfflineDspHybridExecution(session, pipeline) {
        if (!session?.requiredAssetPlugins?.size) return;
        const activePlugins = new Set(this.getSectionAwareActivePlugins(pipeline));
        for (const plugin of session.requiredAssetPlugins) {
            const entry = !session.closed ? session.entries.get(plugin) : null;
            if (activePlugins.has(plugin) && entry && !entry.disabled && entry.offlineAssetsReady) {
                continue;
            }
            throw this.requiredOfflineDspExecutionError(session, plugin);
        }
    }

    async createOfflineDspSession(
        pipeline,
        sampleRate,
        outputChannelCount,
        requiredAssetPlugins = new Set(),
        offlineDspAssetRequirements = new Map(),
        { midiTimeline = null } = {}
    ) {
        if (outputChannelCount < 1 || outputChannelCount > OFFLINE_MAX_WASM_CHANNELS) return null;

        const activePlugins = this.getSectionAwareActivePlugins(pipeline).filter(
            plugin => plugin.constructor.name !== 'SectionPlugin'
        );
        if (activePlugins.length === 0) return null;

        const session = {
            binding: null,
            arena: null,
            entries: new Map(),
            activePlugins,
            requiredAssetPlugins,
            sampleRate,
            outputChannelCount,
            midiTimeline,
            descriptorEligible: false,
            descriptorConfigured: false,
            descriptorBytes: null,
            residentAssetBytes: 0,
            residentSfzAssetBytes: 0,
            closed: false,
            warnings: new Set()
        };

        this.offlineDspSession = session;
        try {
            const windowObject = globalThis.window;
            const preference = windowObject?.audioPreferences ||
                windowObject?.electronIntegration?.audioPreferences || {};
            const location = windowObject?.location || globalThis.location;
            const preflightRollout = this.dspDependencies.getDspRolloutConfig({ preference, location });
            if (preflightRollout.forceOff || isWasmDspPreferenceOff(preference)) return null;

            let moduleInfo = await this.dspDependencies.getModuleInfo();
            if (!moduleInfo) {
                const pathname = location?.pathname || '';
                const basePath = pathname.substring(0, pathname.lastIndexOf('/'));
                moduleInfo = await this.dspDependencies.loadDspModule({ basePath });
            }
            if (!moduleInfo) return null;
            session.moduleInfo = moduleInfo;

            const rollout = this.dspDependencies.getDspRolloutConfig({
                meta: moduleInfo.meta,
                paramPackers: moduleInfo.paramPackers,
                preference,
                location
            });
            const enabledTypes = new Set(rollout.enabledTypes || []);
            const kernelHashes = new Map(
                (moduleInfo.meta?.kernels || []).map(kernel => [kernel.name, kernel.hash >>> 0])
            );
            const eligiblePackers = new Map();
            for (const typeName of enabledTypes) {
                const packer = moduleInfo.paramPackers?.get(typeName);
                const kernelHash = kernelHashes.get(typeName);
                if (packer && typeof packer.pack === 'function' && kernelHash !== undefined &&
                    (packer.hash >>> 0) === kernelHash) {
                    eligiblePackers.set(typeName, packer);
                }
            }
            if (!activePlugins.some(plugin => eligiblePackers.has(plugin.constructor.name))) return null;

            const moduleOrBytes = moduleInfo.module || moduleInfo.bytes;
            if (!moduleOrBytes) throw new Error('loaded module has no executable payload');
            session.binding = await this.dspDependencies.instantiateDsp(moduleOrBytes, {
                warning: this.dspDependencies.warning
            });
            if (!session.binding?.createEngine()) throw new Error('engine creation failed');
            const prepareStatus = session.binding.prepare(
                sampleRate,
                outputChannelCount,
                OFFLINE_BLOCK_SIZE,
                0
            );
            if (prepareStatus !== 0 || session.binding.live === false) {
                throw new Error(`engine preparation failed with status ${prepareStatus}`);
            }
            session.arena = session.binding.getArenaViews();

            for (const plugin of activePlugins) {
                const typeName = plugin.constructor.name;
                const packer = eligiblePackers.get(typeName);
                const unsupportedReason = this.offlineExecutionUnsupportedReason(
                    session, plugin, outputChannelCount, sampleRate
                );
                if (!packer || unsupportedReason) continue;

                let offlineState = null;
                const requirementResult = offlineDspAssetRequirements.get(plugin);
                if (requirementResult?.error) {
                    this.warnOfflineDspOnce(
                        session,
                        `offline-state:${plugin.id}`,
                        `${typeName} offline state preparation failed: ${
                            requirementResult.error?.message || String(requirementResult.error)
                        }`
                    );
                    continue;
                }
                if (typeof plugin.createOfflineDspState === 'function') {
                    try {
                        offlineState = await plugin.createOfflineDspState({
                            sampleRate,
                            outputChannelCount,
                            isCurrent: () => !session.closed && !this.isCancelled,
                            offlineDspAssetRequirement: requirementResult?.requirement
                        });
                        if (this.isCancelled) {
                            this.destroyOfflineDspSession(session);
                            return null;
                        }
                    } catch (error) {
                        if (this.isCancelled) {
                            this.destroyOfflineDspSession(session);
                            return null;
                        }
                        if (plugin.offlineDspAssetFromOriginal && error?.userMessageKey) throw error;
                        this.warnOfflineDspOnce(
                            session,
                            `offline-state:${plugin.id}`,
                            `${typeName} offline state preparation failed: ${error?.message || String(error)}`
                        );
                        continue;
                    }
                }
                if (offlineState?.offlineDspAssetRequired === true) {
                    session.requiredAssetPlugins.add(plugin);
                } else if (offlineState?.offlineDspAssetRequired === false) {
                    session.requiredAssetPlugins.delete(plugin);
                }
                const instanceId = session.binding.createInstance(typeName);
                session.arena = session.binding.getArenaViews();
                if (!instanceId) {
                    this.warnOfflineDspOnce(session, `create:${plugin.id}`, `instance creation failed for ${typeName}`);
                    continue;
                }
                const entry = {
                    plugin,
                    typeName,
                    packer,
                    instanceId,
                    disabled: false,
                    offlineState,
                    offlineAssetsReady: false,
                    residentAssetBytes: 0
                };
                session.entries.set(plugin, entry);
                const parameters = this.getOfflinePluginParameters(session, plugin, sampleRate);
                if (!this.updateOfflineDspParameters(session, entry, parameters)) continue;
                if (!await this.stageOfflineDspAssets(session, entry)) continue;
            }

            const liveEntryCount = [...session.entries.values()].filter(entry => !entry.disabled).length;
            // The full-pipeline descriptor routes channels inside the engine and has
            // no bypass of its own, so a plugin with an unsupported channel mode
            // forces the per-plugin hybrid path, exactly as refreshDspPipeline() does
            // during playback.
            session.descriptorEligible = liveEntryCount === activePlugins.length &&
                activePlugins.length > 0 &&
                !activePlugins.some(plugin => this.offlineExecutionUnsupportedReason(
                    session, plugin, outputChannelCount, sampleRate
                ));
            if (liveEntryCount === 0) {
                this.destroyOfflineDspSession(session);
                return null;
            }
            return session;
        } catch (error) {
            this.warnOfflineDspOnce(session, 'setup', `offline setup failed: ${error?.message || String(error)}`);
            this.destroyOfflineDspSession(session);
            if (error?.userMessageKey) throw error;
            return null;
        }
    }

    prepareOfflineSfzAsset(session, plugin, type, descriptor) {
        if (type !== 'SFZNotePlayerPlugin' && type !== 'SoundFontPlayerPlugin') return descriptor;
        const context = sfzPluginPreparationContext(plugin, { sampleRate: session.sampleRate,
            outputChannelCount: session.outputChannelCount, maxFrames: OFFLINE_BLOCK_SIZE, timeline: session.midiTimeline,
            playerKind: sfzPlayerKind(type) });
        const estimate = (payload, context, formatTag) => {
            session.effectCost ??= new SfzEffectCost(session.moduleInfo.bytes ?? session.moduleInfo.module);
            return session.effectCost.estimate(payload, context, formatTag);
        };
        return prepareSfzAssetForContext(descriptor, context, OFFLINE_DSP_SFZ_ASSET_BUDGET_BYTES, estimate);
    }

    async stageOfflineDspAssets(session, entry) {
        let assets = entry.offlineState?.assets ?? entry.plugin.getWasmAssets?.();
        if (!(assets instanceof Map) || assets.size === 0) return true;
        const sfz = ['SFZNotePlayerPlugin', 'SoundFontPlayerPlugin'].includes(entry.typeName);
        if (sfz) {
            const prepared = new Map();
            for (const [slot, previous] of assets) {
                const descriptor = await this.prepareOfflineSfzAsset(session, entry.plugin, entry.typeName, previous);
                prepared.set(slot, descriptor);
            }
            assets = prepared;
            entry.offlineState = { ...entry.offlineState, assets };
        }
        const budget = sfz ? OFFLINE_DSP_SFZ_ASSET_BUDGET_BYTES : OFFLINE_DSP_ASSET_BUDGET_BYTES;
        let entryFootprintBytes = 0;
        for (const asset of assets.values()) {
            const payloadBytes = asset?.payload?.byteLength;
            const footprintBytes = asset?.footprintBytes;
            if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 0 ||
                !Number.isSafeInteger(footprintBytes) || footprintBytes < payloadBytes ||
                entryFootprintBytes > budget - footprintBytes) {
                this.warnOfflineDspOnce(
                    session,
                    `asset-admission:${entry.plugin.id}`,
                    `asset admission failed for ${entry.typeName}`
                );
                this.disableOfflineDspEntry(session, entry);
                return false;
            }
            entryFootprintBytes += footprintBytes;
        }
        const residentSfzBytes = session.residentSfzAssetBytes ?? 0;
        const residentBytes = sfz ? residentSfzBytes : session.residentAssetBytes - residentSfzBytes;
        if (residentBytes > budget - entryFootprintBytes) {
            this.warnOfflineDspOnce(
                session,
                `asset-budget:${entry.plugin.id}`,
                `asset budget exceeded for ${entry.typeName}`
            );
            this.disableOfflineDspEntry(session, entry);
            return false;
        }
        for (const [slot, asset] of assets) {
            let status = -1;
            let stagingError = null;
            try {
                status = session.binding.instanceSetAsset(
                    entry.instanceId,
                    slot,
                    asset.payload,
                    asset,
                    asset.formatTag
                );
            } catch (error) {
                stagingError = error;
            }
            try {
                session.arena = session.binding.getArenaViews();
            } catch (error) {
                stagingError ||= error;
            }
            if (stagingError || status !== 0) {
                this.warnOfflineDspOnce(
                    session,
                    `asset:${entry.plugin.id}:${slot}`,
                    `asset staging failed for ${entry.typeName}${
                        stagingError ? `: ${stagingError.message || String(stagingError)}` : ''
                    }`
                );
                this.disableOfflineDspEntry(session, entry);
                return false;
            }
            if (typeof asset.sampleProviderFactory === 'function') {
                try {
                    if (!session.binding.hasSfzSampleStreaming?.() || !session.binding.hasOfflineGraph?.()) {
                        throw new Error('Streamed offline rendering is unavailable in this DSP module');
                    }
                    const generation = 1; // Each export owns a fresh native instance and provider.
                    if (session.binding.configureSfzSampleStream(entry.instanceId, generation) !== 0) {
                        throw new Error('Sample stream configuration failed');
                    }
                    entry.sampleProvider = await asset.sampleProviderFactory({
                        generation,
                        publish: async page => {
                            if (session.closed || this.isCancelled) return false;
                            const status = session.binding.publishSfzSamplePage(entry.instanceId, page);
                            session.arena = session.binding.getArenaViews();
                            return status === 0;
                        },
                        onProvider: provider => {
                            entry.sampleProvider = provider;
                            if (session.closed || this.isCancelled) provider.close();
                        }
                    });
                    if (session.closed || this.isCancelled) {
                        entry.sampleProvider.close();
                        return false;
                    }
                    session.arena = session.binding.getArenaViews();
                } catch (error) {
                    this.warnOfflineDspOnce(session, `stream:${entry.plugin.id}`, String(error));
                    if (!session.closed) session.binding.instanceAssetAbort?.(entry.instanceId, slot);
                    this.disableOfflineDspEntry(session, entry);
                    return false;
                }
            }
            const processingChannelCount = asset.processingChannels ?? 1;
            const silence = session.arena.scratch.allChannels.subarray(
                0,
                processingChannelCount * OFFLINE_BLOCK_SIZE
            );
            const pointer = session.binding.pointerForArenaView(silence);
            let state = session.binding.instanceAssetState(entry.instanceId, slot);
            const descriptorWarmupSamples = Number.isSafeInteger(asset.warmupSamples) &&
                asset.warmupSamples > 0 ? asset.warmupSamples : 0;
            // PluginBase normalizes descriptors; the SFZ table retains its preparation counts.
            const requestedWarmupSamples = Math.max(descriptorWarmupSamples,
                sfz ? sfzAssetWarmupSamples(asset.payload) : 0);
            const maximumWarmupBlocks = Math.ceil(
                (2 * session.sampleRate + requestedWarmupSamples) / OFFLINE_BLOCK_SIZE
            );
            for (let block = 0; (state & 0xff) === 2 && block < maximumWarmupBlocks; block++) {
                silence.fill(0);
                const processStatus = session.binding.instanceProcess(
                    entry.instanceId,
                    pointer,
                    processingChannelCount,
                    OFFLINE_BLOCK_SIZE,
                    block * OFFLINE_BLOCK_SIZE / session.sampleRate
                );
                if (processStatus !== 0) break;
                state = session.binding.instanceAssetState(entry.instanceId, slot);
            }
            if ((state & 0xff) !== 3 || session.binding.resetInstance(entry.instanceId) !== 0) {
                this.warnOfflineDspOnce(
                    session,
                    `asset-prepare:${entry.plugin.id}:${slot}`,
                    `asset preparation did not complete for ${entry.typeName}`
                );
                this.disableOfflineDspEntry(session, entry);
                return false;
            }
        }
        entry.residentAssetBytes = entryFootprintBytes;
        session.residentAssetBytes += entryFootprintBytes;
        if (sfz) session.residentSfzAssetBytes = residentSfzBytes + entryFootprintBytes;
        entry.offlineAssetsReady = true;
        return true;
    }

    prepareOfflineDspGraph(session, pipeline, outputChannelCount, sampleRate) {
        if (!session || session.closed) return;
        const streamed = [...session.entries.values()].find(entry => entry.sampleProvider);
        if (!session.descriptorEligible || !session.binding.hasOfflineGraph?.()) {
            if (streamed) throw this.requiredOfflineDspExecutionError(session, streamed.plugin);
            return;
        }
        const descriptor = buildOfflineGraphDescriptor(pipeline, outputChannelCount, {
            getInstanceId: plugin => session.entries.get(plugin)?.instanceId,
            getParameters: plugin => this.getOfflinePluginParameters(session, plugin, sampleRate)
        });
        const status = session.binding.graphConfigureOffline(descriptor);
        session.arena = session.binding.getArenaViews();
        if (status !== 0) {
            if (streamed) throw this.requiredOfflineDspExecutionError(session, streamed.plugin);
            this.warnOfflineDspOnce(session, 'graph-configure', `offline graph configuration failed: ${status}`);
            return;
        }
        session.graphGeneration = session.binding.graphPrepareOffline();
        if (!session.graphGeneration) throw new Error('Offline graph preparation failed');
        session.arena = session.binding.getArenaViews();
    }

    async processOfflineDspGraph({ session, inputBlock, outputChannelCount, blockSize, offset, sampleRate }) {
        session.arena.combined.subarray(0, inputBlock.length).set(inputBlock);
        for (;;) {
            if (this.isCancelled || session.closed) throw new Error('Offline rendering cancelled');
            const status = session.binding.graphProcessOffline(outputChannelCount, blockSize,
                offset / sampleRate, session.graphGeneration);
            if (status === 0) {
                session.arena = session.binding.getArenaViews();
                return session.arena.combined.subarray(0, inputBlock.length);
            }
            if (status !== 1) {
                this.flushOfflineDspDiagnostics(session);
                this.warnOfflineDspOnce(session, 'graph-process', `graph processing failed with status ${status}`);
                const failed = [...session.entries.values()].find(entry =>
                    (session.binding.instanceMidiState?.(entry.instanceId) ?? 0) & 8);
                if (failed) {
                    const error = new Error('Instrument playback stopped. Load it again or choose another instrument.');
                    error.userMessageKey = 'sfzNotePlayer.error.playback';
                    throw error;
                }
                const required = session.requiredAssetPlugins?.values().next().value;
                if (required) throw this.requiredOfflineDspExecutionError(session, required);
                throw new Error('The audio could not be rendered. Try again.');
            }
            let requested = false;
            for (const entry of session.entries.values()) {
                if (!entry.sampleProvider) continue;
                const requests = session.binding.takeSfzSampleRequests(entry.instanceId);
                if (requests.length === 0) continue;
                requested = true;
                await entry.sampleProvider.requestPages(requests);
                if (this.isCancelled || session.closed) throw new Error('Offline rendering cancelled');
                session.arena = session.binding.getArenaViews();
            }
            if (!requested) throw new Error('Offline graph requested samples without a page request');
            // Native Graph retains the input, node cursor, MIDI and transport for this block.
        }
    }

    flushOfflineDspDiagnostics(session) {
        if (typeof session.binding.telemetryRead !== 'function') return;
        const packet = new Uint8Array(256 * 1024);
        const hub = new TelemetryHub();
        try {
            let bytes;
            while ((bytes = session.binding.telemetryRead(packet)) > 0) {
                hub.handleMessage({ type: 'dspTelemetry', packet, bytes });
            }
        } catch (error) {
            this.warnOfflineDspOnce(session, 'terminal-telemetry', `terminal diagnostics could not be read: ${error.message}`);
        } finally { hub.clearVisualSyncQueue(); }
    }

    tryProcessOfflineDspPipeline({
        session,
        pipeline,
        inputBlock,
        sampleRate,
        outputChannelCount,
        blockSize,
        offset
    }) {
        if (!session || session.closed || !session.descriptorEligible) return null;

        const activePlugins = this.getSectionAwareActivePlugins(pipeline).filter(
            plugin => plugin.constructor.name !== 'SectionPlugin'
        );
        for (const plugin of session.requiredAssetPlugins) {
            if (!activePlugins.includes(plugin)) {
                throw this.requiredOfflineDspExecutionError(session, plugin);
            }
        }
        if (activePlugins.length !== session.activePlugins.length ||
            activePlugins.some((plugin, index) => plugin !== session.activePlugins[index])) {
            session.descriptorEligible = false;
            return null;
        }

        let processingStarted = false;
        try {
            const parametersByPlugin = new Map();
            for (const plugin of activePlugins) {
                const entry = session.entries.get(plugin);
                if (!entry || entry.disabled) {
                    if (this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                        throw this.requiredOfflineDspExecutionError(session, plugin);
                    }
                    session.descriptorEligible = false;
                    return null;
                }
                const parameters = this.getOfflineDspParameters(entry, sampleRate);
                parametersByPlugin.set(plugin, parameters);
                if (!this.updateOfflineDspParameters(session, entry, parameters)) {
                    if (this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                        throw this.requiredOfflineDspExecutionError(session, plugin);
                    }
                    return null;
                }
            }

            const descriptor = buildDspPipelineDescriptor(pipeline, {
                getInstanceId: plugin => session.entries.get(plugin)?.instanceId,
                getParameters: plugin => parametersByPlugin.get(plugin) || {},
                omitInactive: true
            });
            if (!session.descriptorConfigured || !this.offlineDescriptorsEqual(descriptor, session.descriptorBytes)) {
                let configureStatus;
                try {
                    configureStatus = session.binding.pipelineConfigure(descriptor);
                } finally {
                    // Pipeline configuration may grow WASM memory. Adopt the new
                    // arena object before touching views backed by the old buffer.
                    session.arena = session.binding.getArenaViews();
                }
                if (configureStatus !== 0) {
                    session.descriptorEligible = false;
                    this.warnOfflineDspOnce(
                        session,
                        'pipeline-configure',
                        `pipeline configuration failed with status ${configureStatus}`
                    );
                    return null;
                }
                session.descriptorBytes = descriptor;
                session.descriptorConfigured = true;
            }

            processingStarted = true;
            const combined = session.arena.combined.subarray(0, inputBlock.length);
            combined.set(inputBlock);
            const processStatus = session.binding.pipelineProcess(
                outputChannelCount,
                blockSize,
                offset / sampleRate,
                false
            );
            if (processStatus !== 0) {
                this.warnOfflineDspOnce(
                    session,
                    'pipeline-process',
                    `pipeline processing failed with status ${processStatus}`
                );
                this.destroyOfflineDspSession(session);
                const requiredPlugin = session.requiredAssetPlugins.values().next().value;
                if (requiredPlugin) {
                    throw this.requiredOfflineDspExecutionError(session, requiredPlugin);
                }
                return null;
            }
            return combined;
        } catch (error) {
            if (error?.userMessageKey) throw error;
            this.warnOfflineDspOnce(
                session,
                'pipeline-runtime',
                `pipeline execution failed: ${error?.message || String(error)}`
            );
            if (processingStarted) {
                this.destroyOfflineDspSession(session);
                const requiredPlugin = session.requiredAssetPlugins.values().next().value;
                if (requiredPlugin) {
                    throw this.requiredOfflineDspExecutionError(session, requiredPlugin);
                }
            } else {
                session.descriptorEligible = false;
            }
            return null;
        }
    }

    processOfflineHybridBlock({
        session,
        pipeline,
        inputBlock,
        sampleRate,
        outputChannelCount,
        blockSize,
        offset,
        pluginContexts,
        createContext
    }) {
        this.ensureRequiredOfflineDspHybridExecution(session, pipeline);
        const totalSize = inputBlock.length;
        const busBuffers = new Map();
        let activeSectionEnabled = true;
        let insideSection = false;
        const usedBuses = new Set([0]);

        for (const plugin of pipeline) {
            if (plugin.constructor.name === 'SectionPlugin') {
                insideSection = true;
                activeSectionEnabled = plugin.enabled;
                this.ensureRequiredOfflineDspHybridExecution(session, pipeline);
                continue;
            }
            if (!plugin.enabled || (insideSection && !activeSectionEnabled)) {
                if (this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                    throw this.requiredOfflineDspExecutionError(session, plugin);
                }
                continue;
            }

            const pluginParameters = this.getOfflinePluginParameters(session, plugin, sampleRate);
            usedBuses.add(this.getOfflineBusIndex(pluginParameters, plugin, 'inputBus'));
            usedBuses.add(this.getOfflineBusIndex(pluginParameters, plugin, 'outputBus'));
        }

        busBuffers.set(0, new Float32Array(inputBlock));
        for (const busIndex of usedBuses) {
            if (busIndex !== 0) busBuffers.set(busIndex, new Float32Array(totalSize));
        }

        activeSectionEnabled = true;
        insideSection = false;
        const executedRequiredPlugins = new Set();
        for (const plugin of pipeline) {
            if (plugin.constructor.name === 'SectionPlugin') {
                insideSection = true;
                activeSectionEnabled = plugin.enabled;
                this.ensureRequiredOfflineDspHybridExecution(session, pipeline);
                continue;
            }
            if (!plugin.enabled || (insideSection && !activeSectionEnabled)) {
                if (this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                    throw this.requiredOfflineDspExecutionError(session, plugin);
                }
                continue;
            }

            const pluginParameters = this.getOfflinePluginParameters(session, plugin, sampleRate);
            const inputBus = this.getOfflineBusIndex(pluginParameters, plugin, 'inputBus');
            const outputBus = this.getOfflineBusIndex(pluginParameters, plugin, 'outputBus');
            const channel = pluginParameters.channel ?? plugin.channel ?? null;
            const routing = this.getOfflineChannelRouting(channel, outputChannelCount);
            if (routing.processMode === 'skip') {
                if (routing.invalid) {
                    console.warn(`Invalid channel specifier "${channel}" for plugin ${plugin.id}`);
                }
                continue;
            }
            const executionUnsupported = getPluginExecutionUnsupportedReason(plugin, {
                sampleRate,
                channelCount: outputChannelCount,
                channelMode: this.offlineChannelModeForRouting(routing)
            }) !== null;

            try {
                const inputBuffer = busBuffers.get(inputBus);
                let outputBuffer = busBuffers.get(outputBus);
                if (!inputBuffer) {
                    console.error(`Offline Processor: input bus ${inputBus} not found for plugin ${plugin.id}`);
                    continue;
                }
                if (!outputBuffer) {
                    outputBuffer = new Float32Array(totalSize);
                    busBuffers.set(outputBus, outputBuffer);
                }

                let processingBuffer;
                if (routing.processMode === 'all') {
                    processingBuffer = inputBus !== outputBus ? new Float32Array(inputBuffer) : inputBuffer;
                } else if (routing.processMode === 'pair') {
                    processingBuffer = new Float32Array(blockSize * 2);
                    processingBuffer.set(
                        inputBuffer.subarray(
                            routing.pairStartChannel * blockSize,
                            (routing.pairStartChannel + 1) * blockSize
                        ),
                        0
                    );
                    processingBuffer.set(
                        inputBuffer.subarray(
                            (routing.pairStartChannel + 1) * blockSize,
                            (routing.pairStartChannel + 2) * blockSize
                        ),
                        blockSize
                    );
                } else {
                    processingBuffer = new Float32Array(blockSize);
                    processingBuffer.set(
                        inputBuffer.subarray(
                            routing.singleChannelIndex * blockSize,
                            (routing.singleChannelIndex + 1) * blockSize
                        )
                    );
                }

                const wasmResult = executionUnsupported
                    ? { processed: false, result: null }
                    : this.tryProcessOfflineDspInstance({
                        session,
                        plugin,
                        pluginParameters,
                        processingBuffer,
                        routing,
                        blockSize,
                        currentTime: offset / sampleRate
                    });

                let finalResultBuffer;
                if (wasmResult.processed) {
                    finalResultBuffer = wasmResult.result;
                } else if (executionUnsupported) {
                    finalResultBuffer = processingBuffer;
                } else {
                    const hasExistingContext = pluginContexts.has(plugin.id);
                    const pluginContext = createContext(plugin.id);
                    pluginContext.currentTime = offset / sampleRate;
                    const parameters = {
                        ...pluginParameters,
                        id: plugin.id,
                        inputBus,
                        outputBus,
                        channel,
                        channelCount: routing.numProcessingChannels,
                        blockSize,
                        sampleRate,
                        initialized: hasExistingContext
                    };
                    const result = plugin.executeProcessor(
                        pluginContext,
                        processingBuffer,
                        parameters,
                        pluginContext.currentTime
                    );
                    finalResultBuffer = result instanceof Float32Array ? result : processingBuffer;
                }

                const expectedLength = routing.processMode === 'all'
                    ? totalSize
                    : (routing.processMode === 'pair' ? blockSize * 2 : blockSize);
                if (!(finalResultBuffer instanceof Float32Array) || finalResultBuffer.length !== expectedLength) {
                    throw new Error(
                        `Invalid plugin output for plugin ${plugin.id}. ` +
                        `Expected length ${expectedLength}, got ${finalResultBuffer.length}`
                    );
                }
                this.applyOfflineRoutingResult(
                    outputBuffer,
                    finalResultBuffer,
                    routing,
                    inputBus,
                    outputBus,
                    blockSize,
                    totalSize
                );
                if (wasmResult.processed && this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                    executedRequiredPlugins.add(plugin);
                }
            } catch (error) {
                if (error?.userMessageKey) throw error;
                console.error('Plugin processing error:', error);
                if (outputBus === 0) busBuffers.set(0, new Float32Array(inputBlock));
            }
        }

        this.ensureRequiredOfflineDspHybridExecution(session, pipeline);
        for (const plugin of session?.requiredAssetPlugins || []) {
            if (!executedRequiredPlugins.has(plugin)) {
                throw this.requiredOfflineDspExecutionError(session, plugin);
            }
        }

        return busBuffers.get(0);
    }

    tryProcessOfflineDspInstance({
        session,
        plugin,
        pluginParameters,
        processingBuffer,
        routing,
        blockSize,
        currentTime
    }) {
        const entry = session && !session.closed ? session.entries.get(plugin) : null;
        if (!entry || entry.disabled) {
            if (this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                throw this.requiredOfflineDspExecutionError(session, plugin);
            }
            return { processed: false, result: null };
        }

        try {
            if (!this.updateOfflineDspParameters(session, entry, pluginParameters)) {
                if (this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                    throw this.requiredOfflineDspExecutionError(session, plugin);
                }
                return { processed: false, result: null };
            }
            const scratchName = routing.processMode === 'all'
                ? 'allChannels'
                : (routing.processMode === 'pair' ? 'stereo' : 'mono');
            const scratch = session.arena.scratch[scratchName].subarray(0, processingBuffer.length);
            if (scratch.length !== processingBuffer.length) {
                throw new Error(`arena ${scratchName} view is too small`);
            }
            scratch.set(processingBuffer);
            const pointer = session.binding.pointerForArenaView(scratch);
            if (!Number.isInteger(pointer)) throw new Error('arena scratch pointer is unavailable');
            const status = session.binding.instanceProcess(
                entry.instanceId,
                pointer,
                routing.numProcessingChannels,
                blockSize,
                currentTime
            );
            if (status !== 0) throw new Error(`instance processing failed with status ${status}`);
            return { processed: true, result: scratch };
        } catch (error) {
            if (error?.userMessageKey) throw error;
            this.warnOfflineDspOnce(
                session,
                `instance-process:${plugin.id}`,
                `${entry.typeName} fell back to JavaScript: ${error?.message || String(error)}`
            );
            this.disableOfflineDspEntry(session, entry);
            if (this.isRequiredOfflineDspAssetPlugin(session, plugin)) {
                throw this.requiredOfflineDspExecutionError(session, plugin);
            }
            return { processed: false, result: null };
        }
    }

    updateOfflineDspParameters(session, entry, parameters) {
        if (!session || session.closed || entry.disabled) return false;
        try {
            const packed = entry.packer.pack(parameters);
            const values = packed instanceof Float32Array ? packed : Float32Array.from(packed || []);
            let status;
            try {
                status = session.binding.instanceSetParams(
                    entry.instanceId,
                    values,
                    entry.packer.hash >>> 0
                );
            } finally {
                // Resizable parameters may grow WASM memory and detach the adopted arena.
                const currentMemory = session.binding.memory?.buffer;
                if (currentMemory && session.arena.combined.buffer !== currentMemory) {
                    session.arena = session.binding.getArenaViews();
                }
            }
            if (status !== 0) throw new Error(`parameter update failed with status ${status}`);
            if (typeof entry.packer.packBytes === 'function') {
                const packedBytes = entry.packer.packBytes(parameters);
                if (!(packedBytes instanceof Uint8Array) ||
                    packedBytes.byteLength > entry.packer.byteCapacity) {
                    throw new Error('structured parameter packer returned an invalid payload');
                }
                const byteStatus = session.binding.instanceSetParamBytes(
                    entry.instanceId,
                    packedBytes,
                    entry.packer.hash >>> 0
                );
                if (byteStatus !== 0) {
                    throw new Error(`structured parameter update failed with status ${byteStatus}`);
                }
            }
            return true;
        } catch (error) {
            this.warnOfflineDspOnce(
                session,
                `instance-params:${entry.plugin.id}`,
                `${entry.typeName} parameter update failed: ${error?.message || String(error)}`
            );
            this.disableOfflineDspEntry(session, entry);
            return false;
        }
    }

    disableOfflineDspEntry(session, entry) {
        if (!entry || entry.disabled) return;
        entry.disabled = true;
        entry.sampleProvider?.close();
        session.descriptorEligible = false;
        session.residentAssetBytes -= entry.residentAssetBytes;
        if (['SFZNotePlayerPlugin', 'SoundFontPlayerPlugin'].includes(entry.typeName)) {
            session.residentSfzAssetBytes = (session.residentSfzAssetBytes ?? 0) - entry.residentAssetBytes;
        }
        entry.residentAssetBytes = 0;
        try {
            session.binding?.destroyInstance(entry.instanceId);
        } catch (error) {
            this.warnOfflineDspOnce(
                session,
                `instance-destroy:${entry.plugin.id}`,
                `instance cleanup failed: ${error?.message || String(error)}`
            );
        }
    }

    destroyOfflineDspSession(session) {
        if (!session || session.closed) return;
        session.closed = true;
        session.effectCost?.close();
        if (this.offlineDspSession === session) this.offlineDspSession = null;
        for (const entry of session.entries.values()) {
            if (entry.disabled) continue;
            entry.disabled = true;
            entry.sampleProvider?.close();
            try {
                session.binding?.destroyInstance(entry.instanceId);
            } catch (error) {
                this.warnOfflineDspOnce(
                    session,
                    `instance-destroy:${entry.plugin.id}`,
                    `instance cleanup failed: ${error?.message || String(error)}`
                );
            }
        }
        try {
            session.binding?.close();
        } catch (error) {
            this.warnOfflineDspOnce(
                session,
                'engine-destroy',
                `engine cleanup failed: ${error?.message || String(error)}`
            );
        }
    }

    warnOfflineDspOnce(session, key, message) {
        if (session?.warnings.has(key)) return;
        session?.warnings.add(key);
        this.dspDependencies.warning(`[dsp-wasm] offline ${message}`);
    }

    offlineDescriptorsEqual(left, right) {
        if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array) || left.length !== right.length) {
            return false;
        }
        for (let index = 0; index < left.length; index++) {
            if (left[index] !== right[index]) return false;
        }
        return true;
    }

    cleanupOfflineResources(sourceNode = null) {
        if (sourceNode && typeof sourceNode.disconnect === 'function') {
            try {
                sourceNode.disconnect();
            } catch (error) {
                console.warn('Error disconnecting offline source node:', error);
            }
        }

        if (this.offlineWorkletNode) {
            try {
                this.offlineWorkletNode.disconnect();
            } catch (error) {
                console.warn('Error disconnecting offline worklet node:', error);
            }
            this.offlineWorkletNode = null;
        }

        this.offlineContext = null;
    }

    getOfflineOutputChannelCount(inputChannelCount) {
        let outputChannelCount = inputChannelCount > 2 ? inputChannelCount : 2;
        if (typeof window !== 'undefined') {
            const preferences = window.electronIntegration?.audioPreferences || window.audioPreferences;
            const preferredOutputChannels = Number(preferences?.outputChannels);
            if (Number.isFinite(preferredOutputChannels) && preferredOutputChannels > outputChannelCount) {
                outputChannelCount = preferredOutputChannels;
            }
        }
        return outputChannelCount;
    }

    getPluginParameters(plugin, sampleRate = null) {
        return typeof plugin.getParameters === 'function' ? plugin.getParameters({ sampleRate }) : {};
    }

    getOfflineDspParameters(entry, sampleRate = null) {
        return entry?.offlineState?.parameters ?? this.getPluginParameters(entry?.plugin, sampleRate);
    }

    getOfflinePluginParameters(session, plugin, sampleRate = null) {
        return this.getOfflineDspParameters(session?.entries.get(plugin) || { plugin }, sampleRate);
    }

    getOfflineBusIndex(parameters, plugin, property) {
        return parameters[property] ?? plugin[property] ?? 0;
    }

    getOfflineChannelRouting(channel, outputChannelCount) {
        const routing = {
            processMode: 'skip',
            numProcessingChannels: 0,
            pairStartChannel: -1,
            singleChannelIndex: -1,
            invalid: false
        };

        switch (channel) {
            case 'A':
                if (outputChannelCount > 0) {
                    routing.processMode = 'all';
                    routing.numProcessingChannels = outputChannelCount;
                }
                break;
            case 'L':
                if (outputChannelCount > 0) {
                    routing.processMode = 'single';
                    routing.singleChannelIndex = 0;
                    routing.numProcessingChannels = 1;
                }
                break;
            case 'R':
                if (outputChannelCount > 1) {
                    routing.processMode = 'single';
                    routing.singleChannelIndex = 1;
                    routing.numProcessingChannels = 1;
                }
                break;
            case null:
            case undefined:
                if (outputChannelCount >= 2) {
                    routing.processMode = 'pair';
                    routing.pairStartChannel = 0;
                    routing.numProcessingChannels = 2;
                }
                break;
            case '34':
                if (outputChannelCount >= 4) {
                    routing.processMode = 'pair';
                    routing.pairStartChannel = 2;
                    routing.numProcessingChannels = 2;
                }
                break;
            case '56':
                if (outputChannelCount >= 6) {
                    routing.processMode = 'pair';
                    routing.pairStartChannel = 4;
                    routing.numProcessingChannels = 2;
                }
                break;
            case '78':
                if (outputChannelCount >= 8) {
                    routing.processMode = 'pair';
                    routing.pairStartChannel = 6;
                    routing.numProcessingChannels = 2;
                }
                break;
            case '910':
            case '1112':
            case '1314':
            case '1516': {
                const pairStart = Number(channel.slice(0, channel.length / 2)) - 1;
                if (outputChannelCount >= pairStart + 2) {
                    routing.processMode = 'pair';
                    routing.pairStartChannel = pairStart;
                    routing.numProcessingChannels = 2;
                }
                break;
            }
            default: {
                const parsedChannel = parseInt(channel, 10);
                if (!isNaN(parsedChannel) && parsedChannel > 0 && parsedChannel <= outputChannelCount) {
                    routing.processMode = 'single';
                    routing.singleChannelIndex = parsedChannel - 1;
                    routing.numProcessingChannels = 1;
                } else {
                    routing.invalid = true;
                }
                break;
            }
        }

        return routing;
    }

    // Offline routing names the stereo case 'pair'; the worklet capability
    // vocabulary calls it 'stereo-pair'. 'all' and 'single' are already shared.
    // The worklet's 'mono' mode has no offline counterpart because
    // getOfflineChannelRouting() already yields 'skip' for a 1-channel output.
    offlineChannelModeForRouting(routing) {
        return routing?.processMode === 'pair' ? 'stereo-pair' : routing?.processMode;
    }

    offlineExecutionUnsupportedReason(session, plugin, outputChannelCount, sampleRate) {
        const parameters = this.getOfflinePluginParameters(session, plugin, sampleRate);
        const channel = parameters.channel ?? plugin.channel ?? null;
        return getPluginFormatUnsupportedReason(plugin, { sampleRate, channelCount: outputChannelCount }, channel);
    }

    applyOfflineRoutingResult(outputBuffer, finalResultBuffer, routing, inputBus, outputBus, blockSize, totalSize) {
        if (inputBus !== outputBus) {
            if (routing.processMode === 'all') {
                for (let i = 0; i < totalSize; i++) {
                    outputBuffer[i] += finalResultBuffer[i];
                }
            } else if (routing.processMode === 'pair') {
                const offset1 = routing.pairStartChannel * blockSize;
                const offset2 = (routing.pairStartChannel + 1) * blockSize;
                for (let i = 0; i < blockSize; i++) {
                    outputBuffer[offset1 + i] += finalResultBuffer[i];
                    outputBuffer[offset2 + i] += finalResultBuffer[blockSize + i];
                }
            } else if (routing.processMode === 'single') {
                const offset = routing.singleChannelIndex * blockSize;
                for (let i = 0; i < blockSize; i++) {
                    outputBuffer[offset + i] += finalResultBuffer[i];
                }
            }
            return;
        }

        if (routing.processMode === 'all') {
            if (finalResultBuffer !== outputBuffer) {
                outputBuffer.set(finalResultBuffer);
            }
        } else if (routing.processMode === 'pair') {
            const offset1 = routing.pairStartChannel * blockSize;
            const offset2 = (routing.pairStartChannel + 1) * blockSize;
            outputBuffer.set(finalResultBuffer.subarray(0, blockSize), offset1);
            outputBuffer.set(finalResultBuffer.subarray(blockSize, blockSize * 2), offset2);
        } else if (routing.processMode === 'single') {
            outputBuffer.set(finalResultBuffer, routing.singleChannelIndex * blockSize);
        }
    }
    
    /**
     * Cancel the current offline processing
     */
    cancelProcessing() {
        this.isCancelled = true;
        this.destroyOfflineDspSession(this.offlineDspSession);
        this.encodingAbortController?.abort();
    }
    
    /**
     * Check if offline processing is in progress
     * @returns {boolean} - Whether offline processing is in progress
     */
    isProcessing() {
        return this.isOfflineProcessing;
    }

    /**
     * Get plugins that are effectively active considering Section plugin states
     * @param {Array} pipeline - The plugin pipeline
     * @returns {Array} Array of plugins that should be processed
     */
    getSectionAwareActivePlugins(pipeline) {
        let activeSectionEnabled = true;
        let insideSection = false;
        const result = [];

        for (const plugin of pipeline) {
            // If this is a section plugin, update section state
            if (plugin.constructor.name === 'SectionPlugin') {
                insideSection = true;
                activeSectionEnabled = plugin.enabled;
            }

            // Calculate effective enabled state
            const effectiveEnabled = plugin.enabled && 
                (!insideSection || (insideSection && activeSectionEnabled));

            // Only add effectively enabled plugins to the result
            if (effectiveEnabled) {
                result.push(plugin);
            }
        }

        return result;
    }
}
