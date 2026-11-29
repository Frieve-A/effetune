// Offline audio engine (`--backend null`) used by file processing, the Pipeline Analyzer
// and measurement when the native driver runs enabled VST 3 nodes (plan H-22 and H-23).
import { NativeControlClient, waitForEvent } from './engine-connection.js';
import { describeEnginePipeline, packRecords } from './engine-endpoint.js';
import { encodeDspPipelineDescriptor } from '../audio/dsp-pipeline-descriptor.js';
import { packInstrumentMessage } from './instrument-transport.js';
import { sampleStreamSupply } from '../sfz/sample-stream-supply.js';

export const ENGINE_BLOCK_FRAMES = 4096;
// getTailSamples() reports an endless tail with kInfiniteTail.
export const INFINITE_TAIL = 0xffffffff;
const SETTLE_LIMIT_MS = 60000;
const SETTLE_POLL_MS = 5;
const IDLE_CLOSE_MS = 5 * 60 * 1000;
const ASSET_STATE_ACTIVE = 3;
const MIDI_GENERATION = 1;
const VST3_TYPE = 'Vst3Plugin';
const RUNNING_STATES = new Set(['ready', 'recovered']);
const FAILED_STATES = new Set(['failed', 'crashed']);

export function vst3ProcessingFailed(cause) {
    const error = new Error('A VST 3 plug-in stopped the processing', { cause });
    error.code = 'vst3-failed';
    error.userMessageKey = 'vst3.processing.failed';
    return error;
}

function isVst3(plugin, Vst3) {
    return typeof Vst3 === 'function' && plugin instanceof Vst3 && plugin.enabled !== false;
}

function isVst3Bypassed(node) {
    return node?.state === 'channels' || (node?.state === 'failed' && node.reason === 'missing');
}

// The path is chosen once when a job starts.
export function selectOfflineEngine(plugins, Vst3 = globalThis.window?.Vst3Plugin) {
    if (!Vst3 || Vst3.hostUnavailableReason() !== null) return false;
    return plugins.some(plugin => isVst3(plugin, Vst3) && plugin.staticUnavailableReason() === null);
}

// The stored state body of every VST 3 node, refreshed by the caller beforehand (plan 2.9).
export function collectVst3States(plugins, Vst3 = globalThis.window?.Vst3Plugin) {
    return plugins.filter(plugin => typeof Vst3 === 'function' && plugin instanceof Vst3)
        .map(plugin => ({ id: plugin.id, hash: plugin.sh || '', payload: plugin.getStateBytes() }));
}

// Whether the native driver will pass some enabled VST 3 node through, as far as is known
// now. Without the offline engine every enabled node is unusable and passes through, so the
// answer does not depend on the chosen path (plan 1.3).
export function predictVst3Skipped(plugins, Vst3 = globalThis.window?.Vst3Plugin) {
    if (!Vst3 || Vst3.hostUnavailableReason() !== null) return false;
    return plugins.some(plugin => isVst3(plugin, Vst3) &&
        (plugin.staticUnavailableReason() !== null || plugin._runtimeState === 'channels'));
}

// Worklet-format plugin data and the assets of the active plugins for one job, after the
// VST 3 state bodies are refreshed (plan 2.9). A streamed asset keeps its page provider factory.
export async function collectEngineJob(pipeline, active, audioManager, { timeoutMs = 10000 } = {}) {
    await globalThis.window?.Vst3Plugin?.refreshStateBodies(pipeline);
    const assets = [];
    for (const plugin of active) {
        const slots = [...(plugin.getWasmAssets?.().keys?.() ?? [])];
        if (!slots.length) continue;
        const effective = await audioManager.waitForEffectiveActiveWasmAssets(plugin, slots, { timeoutMs });
        if (!effective?.ready) throw new Error(`Assets of ${plugin.name} are not ready`);
        for (const slot of slots) {
            const { sampleProviderFactory, ...descriptor } = effective.assets.get(slot);
            assets.push({ pluginId: plugin.id, slot, ...Object.fromEntries(
                Object.entries(descriptor).filter(([, value]) => typeof value !== 'function')),
            ...(typeof sampleProviderFactory === 'function' ? { sampleProviderFactory } : {}) });
        }
    }
    return {
        plugins: audioManager._buildBlindPluginData(pipeline),
        masterBypass: false,
        assets,
        vst3States: collectVst3States(pipeline)
    };
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export class OfflineEngine {
    // Starts the engine of `slot` ('file' or 'analysis') and opens a session in `format`.
    static async open(slot, format, target = globalThis.window) {
        const bridge = target.electronAPI.vst3V1;
        const received = waitForEvent(target, 'message', event => event.source === target &&
            event.data?.type === 'effetune-vst3-offline-ports' && event.data.slot === slot && event.ports.length === 3);
        let ports;
        try {
            const [event] = await Promise.all([received, bridge.offlineStart(slot).then(result => {
                if (!result?.ok) throw new Error('The offline audio engine did not start');
            })]);
            ports = event.ports;
        } catch (error) {
            void bridge.offlineStop(slot);
            throw vst3ProcessingFailed(error);
        }
        ports.slice(1).forEach(port => port.close());
        const engine = new OfflineEngine(slot, format, new NativeControlClient(ports[0]), bridge);
        try {
            const state = await engine.client.request({ type: 'openSession', sampleRate: format.sampleRate,
                outputChannels: format.channelCount, inputChannels: 0, periodFrames: ENGINE_BLOCK_FRAMES },
            'sessionState', reply => reply.state === 'open' || reply.state === 'failed');
            if (state.state !== 'open') throw new Error(`Offline session failed: ${state.reason}`);
        } catch (error) {
            engine.close();
            throw vst3ProcessingFailed(error);
        }
        return engine;
    }

    constructor(slot, format, client, bridge) {
        this.slot = slot;
        this.format = format;
        this.client = client;
        this.bridge = bridge;
        this.closed = false;
        this.failure = null;
        this.watching = false;
        this.revision = 0;
        this.requestId = 0;
        this.stateRev = 0;
        this.assetRevision = 0;
        this.nodes = new Map();
        this.watchedLatency = new Map();
        this.sentStates = new Map();
        this.sentAssets = new Map();
        this.activeAssets = new Set();
        this.factories = new Map();
        this.streams = new Map();
        this.midiPrepared = false;
        this.queue = Promise.resolve();
        this.idleTimer = null;
        this.client.port.addEventListener('message', ({ data }) => this.receive(data));
        this.client.lifetime.signal.addEventListener('abort', () => {
            if (!this.closed) this.fail(new Error('The offline audio engine stopped'));
        });
    }

    matches(format) {
        return !this.closed && this.format.sampleRate === format.sampleRate &&
            this.format.channelCount === format.channelCount;
    }

    receive(data) {
        if (data?.type === 'vst3State') {
            if (!this.configured?.has(data.id)) return;
            this.nodes.set(data.id, data);
            if (FAILED_STATES.has(data.state) && !isVst3Bypassed(data)) {
                this.fail(new Error(`VST 3 node ${data.id} ${data.state}`));
                return;
            }
            // A latency change would shift the rendered result against the input (H-23).
            if (this.watching && this.watchedLatency.has(data.id) && this.watchedLatency.get(data.id) !== data.latency) {
                this.fail(new Error(`VST 3 node ${data.id} changed its latency`));
            }
        } else if (data?.type === 'assetState' && data.state === ASSET_STATE_ACTIVE) {
            this.activeAssets.add(`${data.pluginId}:${data.slot}`);
        } else if (data?.type === 'assetLoadRejected') {
            this.fail(new Error(`Asset ${data.pluginId}:${data.slot} was rejected`));
        } else if (data?.type === 'midiPrepared' && data.generation === MIDI_GENERATION) {
            this.midiPrepared = true;
        } else if (data?.type === 'sfzStreamReady') {
            this.openStream(data);
        } else if (data?.type === 'sfzStreamStop') {
            this.closeStream(data.pluginId, data.generation);
        }
    }

    // The null engine renders without waiting for pages, so render() supplies every page a
    // stream requests before each block. A supply failure ends the job (H-23).
    openStream(data) {
        const factory = this.factories.get(data.pluginId);
        if (!factory) return;
        this.closeStream(data.pluginId);
        const stream = { generation: data.generation, provider: null, closed: false };
        const current = () => !stream.closed && !this.closed;
        stream.supply = sampleStreamSupply(data, (type, replyType, payload) => {
            const requestId = ++this.requestId;
            const message = { type, ...payload, requestId };
            if (payload.page) {
                const { pcm, ...page } = payload.page;
                message.page = page;
                message.attachment = pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength);
            }
            return this.request(message, replyType, reply => reply.requestId === requestId);
        }, current);
        stream.started = Promise.resolve().then(() => factory({ generation: data.generation,
            publish: stream.supply.publish,
            onProvider: provider => {
                stream.provider = provider;
                if (!current()) provider.close();
            } })).then(provider => {
            stream.provider ??= provider;
        });
        stream.started.catch(error => this.fail(error));
        this.streams.set(data.pluginId, stream);
    }

    closeStream(pluginId, generation = null) {
        const stream = this.streams.get(pluginId);
        if (!stream || generation !== null && generation !== stream.generation) return;
        stream.closed = true;
        stream.provider?.close();
        this.streams.delete(pluginId);
    }

    async supplyPages(deadline) {
        for (const stream of [...this.streams.values()]) {
            await stream.started;
            while (!stream.closed && await stream.supply.poll(stream.provider)) {
                if (performance.now() > deadline) throw new Error('Sample pages were not supplied');
            }
            this.check();
        }
    }

    // H-23: a failure ends the job without a result and stops the engine; there is no restart.
    fail(cause) {
        if (this.failure) return;
        this.failure = vst3ProcessingFailed(cause);
        console.warn('[VST 3] Offline processing failed:', cause);
        this.close();
    }

    check() {
        if (this.failure) throw this.failure;
    }

    // Runs `job(engine)` after every earlier job; resident engines close after idling.
    run(job, { resident = true } = {}) {
        clearTimeout(this.idleTimer);
        const result = this.queue.then(async () => {
            this.check();
            try {
                return await job(this);
            } catch (error) {
                if (this.failure) throw this.failure;
                if (error?.userMessageKey || error?.name === 'AbortError') throw error;
                this.fail(error);
                throw this.failure;
            }
        });
        this.queue = result.catch(() => {}).then(() => {
            if (!resident) this.close();
            else if (!this.closed && this.queue === tail) this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS);
        });
        const tail = this.queue;
        return result;
    }

    async request(message, type, accept) {
        try {
            return await this.client.request(message, type, accept);
        } catch (error) {
            this.check();
            throw error;
        }
    }

    // Sends the pipeline and waits for its enabled VST 3 hosts and active assets.
    // Returns whether some enabled VST 3 node is passed through.
    async configure({ plugins, masterBypass = false, assets = [], vst3States = [] }) {
        this.watching = false;
        const { sampleRate, channelCount } = this.format;
        const { items, nodes, active } = describeEnginePipeline(plugins, sampleRate, channelCount, masterBypass);
        const vst3 = masterBypass ? [] : active.filter(item => item.type === VST3_TYPE);
        const configured = new Set(vst3.filter(item => !item.skip).map(item => item.id));
        this.configured = configured;
        // The live engine keeps bypassed hosts loaded. An offline job only creates hosts it uses.
        for (const item of items) {
            if (item.type === VST3_TYPE && !configured.has(item.id)) item.skip = true;
        }

        const ids = new Set(items.map(item => item.id));
        for (const id of this.nodes.keys()) if (!configured.has(id)) this.nodes.delete(id);
        for (const id of this.sentStates.keys()) if (!configured.has(id)) this.sentStates.delete(id);
        for (const key of this.sentAssets.keys()) if (!ids.has(Number.parseInt(key, 10))) this.sentAssets.delete(key);

        const confirm = [];
        for (const { id, hash, payload } of vst3States) {
            if (!configured.has(id) || this.sentStates.get(id) === hash) continue;
            this.sentStates.set(id, hash);
            const rev = ++this.stateRev;
            this.client.send(payload ? { type: 'vst3SetState', id, rev, attachment: payload.slice().buffer }
                : { type: 'vst3Reset', id, rev });
            confirm.push(id);
        }

        const { records, ...binary } = packRecords(items, encodeDspPipelineDescriptor(nodes, channelCount));
        const revision = ++this.revision;
        await this.request({ type: 'configurePipeline', revision, plugins: records, gate: false, masterBypass,
            ...binary }, 'pipelineApplied', reply => reply.revision === revision);

        const pending = new Set();
        for (const { pluginId, slot, payload, sampleProviderFactory, ...asset } of assets) {
            const key = `${pluginId}:${slot}`;
            if (sampleProviderFactory) this.factories.set(pluginId, sampleProviderFactory);
            if (this.sentAssets.get(key) === payload) continue;
            this.sentAssets.set(key, payload);
            this.activeAssets.delete(key);
            pending.add(key);
            this.client.send({ type: 'setPluginAsset', pluginId, slot, operationRevision: ++this.assetRevision,
                ...asset, attachment: payload });
        }

        const deadline = performance.now() + SETTLE_LIMIT_MS;
        const skipped = item => item.skip || isVst3Bypassed(this.nodes.get(item.id));
        const settled = () => vst3.every(item => skipped(item) || RUNNING_STATES.has(this.nodes.get(item.id)?.state));
        // Plug-ins load in their host processes without rendering. The null engine reports
        // their states while it handles a command, so a latency query polls them.
        const poll = async (done, failure) => {
            while (!done()) {
                this.check();
                if (performance.now() > deadline) throw new Error(failure);
                await sleep(SETTLE_POLL_MS);
                await this.latency();
            }
        };
        await poll(settled, 'VST 3 plug-ins did not start');
        // The host answers a fetch after the state sent before it, so the body confirms it,
        // also for a new node that restores it when it starts.
        for (const id of confirm.filter(id => RUNNING_STATES.has(this.nodes.get(id)?.state))) {
            const requestId = ++this.requestId;
            let answered = false;
            const answer = this.request({ type: 'vst3FetchState', id, requestId }, 'vst3StateBody',
                body => body.id === id && body.requestId === requestId).finally(() => { answered = true; });
            await Promise.all([answer, poll(() => answered, 'VST 3 plug-ins did not apply their states')]);
        }
        const silence = new Float32Array(ENGINE_BLOCK_FRAMES * channelCount);
        // The engine adopts a changed plug-in latency behind a closed gate over the next blocks
        // it renders, so silence runs until the pipeline latency holds across two blocks.
        for (let latency = -1, held = 0; configured.size && held < 2;) {
            if (performance.now() > deadline) throw new Error('The pipeline latency did not settle');
            await this.render(silence, ENGINE_BLOCK_FRAMES);
            // A probe discovers channel changes on retained nodes. Wait for the host to
            // finish that change before trusting subsequent probes or real input blocks.
            if (!settled()) {
                await poll(settled, 'VST 3 plug-ins did not reconfigure');
                latency = -1;
                held = 0;
                continue;
            }
            const current = await this.latency();
            held = current === latency ? held + 1 : 0;
            latency = current;
        }
        // Assets activate on the render thread.
        while ([...pending].some(key => !this.activeAssets.has(key))) {
            if (performance.now() > deadline) throw new Error('Assets did not activate');
            await this.render(silence, ENGINE_BLOCK_FRAMES);
        }
        this.check();
        this.watchedLatency = new Map([...configured].map(id => [id, this.nodes.get(id)?.latency]));
        this.watching = true;
        return vst3.some(skipped);
    }

    async reset() {
        const requestId = ++this.requestId;
        const reply = await this.request({ type: 'resetProcessingState', requestId }, 'processingStateReset',
            data => data.requestId === requestId);
        if (reply.ok !== true) throw new Error('The offline engine could not reset');
    }

    async latency() {
        const requestId = ++this.requestId;
        const { samples } = await this.request({ type: 'requestDspLatency', requestId }, 'dspLatencyResponse',
            data => data.requestId === requestId);
        return Number.isSafeInteger(samples) && samples > 0 ? samples : 0;
    }

    // Tail of a VST 3 node in samples, INFINITE_TAIL when endless or unreported.
    tail(id) {
        const tail = this.nodes.get(id)?.tail;
        return Number.isFinite(tail) && tail >= 0 ? tail : INFINITE_TAIL;
    }

    // `planar` holds `frames` samples per session channel; resolves with the same layout.
    async render(planar, frames) {
        await this.supplyPages(performance.now() + SETTLE_LIMIT_MS);
        const reply = await this.request({ type: 'renderNull', frames, attachment: planar.slice().buffer },
            'nullOutput', data => data.frames === frames);
        this.check();
        return new Float32Array(reply.attachment);
    }

    // Starts a score from frame 0 once the instruments have prepared its notes.
    async midi(timeline) {
        this.midiPrepared = false;
        this.client.send(packInstrumentMessage({ type: 'midiTransport', generation: MIDI_GENERATION, position: 0,
            preparing: true, timeline }));
        const silence = new Float32Array(ENGINE_BLOCK_FRAMES * this.format.channelCount);
        const deadline = performance.now() + SETTLE_LIMIT_MS;
        while (!this.midiPrepared) {
            if (performance.now() > deadline) throw new Error('The score did not prepare');
            await this.render(silence, ENGINE_BLOCK_FRAMES);
        }
        this.client.send({ type: 'midiStart', generation: MIDI_GENERATION, delayFrames: 0 });
    }

    // Renders per-channel input with the reported latency removed, so the output lines up
    // with the input and has the same length. Stops with an AbortError when `signal` aborts.
    async renderAligned(input, signal) {
        const { channelCount } = this.format;
        const frameCount = input[0].length;
        const latency = await this.latency();
        const total = frameCount + latency;
        const output = input.map(() => new Float32Array(frameCount));
        const block = new Float32Array(ENGINE_BLOCK_FRAMES * channelCount);
        for (let processed = 0; processed < total; processed += ENGINE_BLOCK_FRAMES) {
            if (signal?.aborted) throw new DOMException('Offline rendering was cancelled', 'AbortError');
            block.fill(0);
            for (let channel = 0; channel < channelCount; channel++) {
                if (processed < frameCount) {
                    block.set(input[channel].subarray(processed, processed + ENGINE_BLOCK_FRAMES),
                        channel * ENGINE_BLOCK_FRAMES);
                }
            }
            const rendered = await this.render(block, ENGINE_BLOCK_FRAMES);
            const end = total - processed < ENGINE_BLOCK_FRAMES ? total - processed : ENGINE_BLOCK_FRAMES;
            const first = latency > processed ? latency - processed : 0;
            for (let channel = 0; channel < channelCount; channel++) {
                output[channel].set(rendered.subarray(channel * ENGINE_BLOCK_FRAMES + first,
                    channel * ENGINE_BLOCK_FRAMES + end), processed + first - latency);
            }
        }
        return output;
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        clearTimeout(this.idleTimer);
        for (const pluginId of [...this.streams.keys()]) this.closeStream(pluginId);
        this.client.close();
        void this.bridge.offlineStop(this.slot);
    }
}

// Serves render and latency requests that a worker posts on `port` for the current job.
export function relayEngine(engine, port) {
    port.onmessage = async ({ data }) => {
        try {
            if (data?.type === 'render') {
                const output = await engine.render(new Float32Array(data.attachment), data.frames);
                port.postMessage({ id: data.id, attachment: output.buffer }, [output.buffer]);
            } else if (data?.type === 'latency') {
                port.postMessage({ id: data.id, samples: await engine.latency() });
            }
        } catch {
            port.postMessage({ id: data?.id, type: 'failed' });
        }
    };
    return () => {
        port.onmessage = null;
        port.close();
    };
}
