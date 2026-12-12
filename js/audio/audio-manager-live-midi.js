import { isPluginHostType } from '../native/plugin-host-formats.js';
import { MidiInputState } from '../midi/smf-timeline.js';
import { musicPlayerOwnsMidi } from '../midi/live-input.js';
import { audibleContextTime } from './visual-sync.js';

const INPUT_CAPACITY = 4096;
const INPUT_TIMEOUT_MS = 5000;
const JITTER_SECONDS = 0.01;
const matchesTarget = (arrival, target) => arrival.plugin === target.plugin &&
    arrival.owner === target.owner && arrival.token === target.token;

// A hosted instrument is ready while the engine runs its plug-in; it has no asset (H-17).
export const isHostedInstrument = plugin => isPluginHostType(plugin.constructor.name) && plugin.kd === 'inst';

// An instrument live input and file playback are delivered to (H-17).
export const isMidiTarget = plugin => plugin.constructor.name === 'SoundFontPlayerPlugin' || isHostedInstrument(plugin);

export const audioManagerLiveMidiMethods = {
    nextMidiGeneration(previous = 0) {
        this._midiGeneration = Math.max(this._midiGeneration ?? 0,
            Number.isSafeInteger(previous) && previous >= 0 ? previous : 0) + 1;
        return this._midiGeneration;
    },

    setLiveMidiInputSource(sourceKey) {
        sourceKey = typeof sourceKey === 'string' && sourceKey ? sourceKey : null;
        if (musicPlayerOwnsMidi(this.powerPolicyController)) sourceKey = null;
        if ((this._liveMidi?.sourceKey ?? null) === sourceKey) return;
        this._cancelLiveMidiInput();
        const generation = this.nextMidiGeneration();
        this._liveMidi = { sourceKey, generation, state: new MidiInputState(), queue: [],
            before: new Map(), nodes: new Map(), hydrationRequests: new Map(), notice: false, flushing: false };
        this._syncLiveMidiInputTargets();
    },

    getLiveMidiInputSource() {
        return this._liveMidi?.sourceKey ?? null;
    },

    _restartLiveMidiInput(live) {
        if (this._liveMidi !== live || !live.sourceKey) return;
        const sourceKey = live.sourceKey;
        this.setLiveMidiInputSource(null);
        this.setLiveMidiInputSource(sourceKey);
    },

    _liveMidiTargets() {
        const targets = [];
        if (this.masterBypass) return targets;
        for (const node of this._getActiveDspWorklets?.() ?? []) {
            let enabled = true;
            for (const plugin of this._wasmAssetMembershipByNode?.get(node)?.values() ?? []) {
                if (plugin.constructor.name === 'SectionPlugin') { enabled = plugin.enabled !== false; continue; }
                if (!isMidiTarget(plugin) || !enabled || plugin.enabled === false) continue;
                if (isHostedInstrument(plugin)) {
                    const iosHost = globalThis.window?.effetuneIOSPluginHost;
                    const target = iosHost && !this.isIOSCoreAudio && plugin.constructor.format === 'au'
                        ? { ...iosHost.liveMidiTarget(node, plugin), owner: node }
                        : { token: 0, ready: plugin._running };
                    targets.push({ node, plugin, id: plugin.id, ...target });
                    continue;
                }
                const snapshot = this.getEffectiveActiveWasmAssetSnapshot?.(plugin, [0], { primaryWorklet: node });
                // Internal replay can temporarily remove READY without changing
                // the user's asset operation or its already accepted events.
                const token = this._wasmAssetExpectedRevisionsByNode?.get(node)?.get(`${plugin.id}:0`);
                targets.push({ node, plugin, id: plugin.id, token, ready: snapshot?.ready === true &&
                    Number.isSafeInteger(token) && plugin._runtimeAssetErrorRevision !== token });
            }
        }
        return targets;
    },

    // A desktop hosted instrument keeps token 0 across host restarts, so its channel state is
    // sent again whenever it becomes ready (ruling 16).
    refreshLiveMidiTarget(pluginId) {
        const live = this._liveMidi;
        if (!live) return;
        for (const sent of live.nodes.values()) sent.delete(pluginId);
        this._syncLiveMidiInputTargets();
    },

    _syncLiveMidiInputTargets() {
        const live = this._liveMidi;
        if (!live || live.sourceKey && musicPlayerOwnsMidi(this.powerPolicyController)) return;
        const worklets = [...(this._getActiveDspWorklets?.() ?? [])];
        // A replacement graph is not authoritative until its membership is
        // registered. Asset/state callbacks may arrive during this interval.
        if (!worklets.length || worklets.some(node => !this._wasmAssetMembershipByNode?.has(node))) return;
        for (const node of worklets) {
            if (!live.nodes.has(node)) {
                live.nodes.set(node, new Map());
                node.port.postMessage({ type: 'midiInputConfigure', generation: live.generation,
                    enabled: !!live.sourceKey, anchorFrame: Math.round((this.audioContext?.currentTime ?? 0) * (this.audioContext?.sampleRate ?? 48000)) });
            }
        }
        const targets = this._liveMidiTargets();
        for (const event of live.queue) event.targets = event.targets.filter(arrival =>
            targets.some(target => target.plugin === arrival.plugin && target.owner === arrival.owner &&
                // Staged membership can precede asset replay. Only a registered
                // revision can invalidate an arrival for the same instrument.
                (target.owner === undefined && target.token === undefined || target.token === arrival.token)));
        for (const [plugin, before] of live.before) if (!live.queue.some(event =>
            event.targets.some(target => target.plugin === plugin && target.owner === before.owner && target.token === before.token)))
            live.before.delete(plugin);
        for (const { node, plugin, id, token, ready, owner } of targets) {
            const request = live.hydrationRequests.get(node)?.get(id);
            const requested = request?.token === token;
            if (!ready || !requested && live.nodes.get(node)?.get(id) === token) continue;
            const inflight = live.inflightBefore?.get(plugin), queued = live.before.get(plugin);
            node.port.postMessage({ type: 'midiInputState', generation: live.generation, pluginId: id, token,
                activation: requested ? request.activation : undefined,
                events: (inflight?.token === token && inflight.owner === owner ? inflight.events : null) ??
                    (queued?.token === token && queued.owner === owner ? queued.events : null) ?? live.state.hydration() });
            live.nodes.get(node)?.set(id, token);
            if (requested) live.hydrationRequests.get(node).delete(id);
        }
        for (const node of live.nodes.keys()) if (!this._isActiveDspWorklet?.(node)) {
            live.nodes.delete(node);
            live.hydrationRequests.delete(node);
        }
    },

    enqueueLiveMidiInput({ data, timeStamp, sourceKey, systemReset = 0, drumMode = null }) {
        const live = this._liveMidi;
        if (!live?.sourceKey || sourceKey !== live.sourceKey || musicPlayerOwnsMidi(this.powerPolicyController) ||
            !data || (drumMode ? systemReset || data[0] !== 0 || !Number.isInteger(drumMode.channel) || drumMode.channel < 0 ||
                drumMode.channel > 15 || !Number.isInteger(drumMode.mode) || drumMode.mode < 0 || drumMode.mode > 3 ||
                data[1] !== drumMode.channel || data[2] !== drumMode.mode : systemReset ? ![1, 2, 3].includes(systemReset) || data[0] !== 0 : data[0] < 0x80 || data[0] >= 0xf0)) return false;
        const kind = data[0] & 0xf0, length = kind === 0xc0 || kind === 0xd0 ? 2 : 3;
        if (data.length !== length || [...data].slice(1).some(value => value < 0 || value > 127)) return false;
        const targets = this._liveMidiTargets().filter(target => target.ready);
        let before;
        for (const { plugin, token, owner } of targets) if (live.before.get(plugin)?.token !== token ||
                live.before.get(plugin)?.owner !== owner) {
            before ??= live.state.hydration();
            live.before.set(plugin, { token, owner, events: before });
        }
        const event = { status: data[0], data1: data[1], data2: data[2] ?? 0,
            ...(systemReset && { systemReset }), ...(drumMode && { drumMode }),
            seconds: this.getPresentationRenderSeconds?.() ?? this.audioContext?.currentTime ?? 0,
            timeStamp: Number.isFinite(timeStamp) ? timeStamp : performance.now(),
            targets: targets.map(({ plugin, token, owner }) => ({ plugin, token, owner })) };
        live.state.apply(event);
        if (!targets.length) {
            if (!live.notice) {
                live.notice = true;
                globalThis.window?.uiManager?.showTransientMessage?.('sfzPlayer.status.addPlayer', false, {}, 7000);
            }
        }
        if (live.queue.length >= INPUT_CAPACITY) {
            console.error('Live MIDI input exceeded the bounded event queue');
            this._restartLiveMidiInput(live);
            return false;
        }
        live.queue.push(event);
        void this._flushLiveMidiInput();
        return true;
    },

    async _flushLiveMidiInput() {
        const live = this._liveMidi;
        if (!live?.sourceKey || live.flushing || !live.queue.length) return;
        live.flushing = true;
        const release = this.powerPolicyController?.started
            ? this.powerPolicyController.acquireLease('midi-input-event', { mode: 'force-active' }) : null;
        let events = null, delivery = null;
        try {
            // A processor that wakes itself on MIDI needs no power round trip first.
            if (release && !this.powerPolicyController.midiInputWakesProcessor())
                await this.powerPolicyController.requestReconcile('midi-input-event');
            if (this.audioContext?.state !== 'running') await this.contextManager?.resumeAudioContext?.();
            if (this._liveMidi !== live || !live.sourceKey || musicPlayerOwnsMidi(this.powerPolicyController)) return;
            // Arrival-time targets survive a context wake. A newly loaded font
            // never acquires events which arrived while it was unavailable.
            const pendingPlugins = new Map(live.queue.flatMap(event => event.targets.map(target => [target.plugin, target.token])));
            for (const { node, plugin } of this._liveMidiTargets()) if (pendingPlugins.has(plugin) && !isHostedInstrument(plugin))
                await this.waitForEffectiveActiveWasmAssets?.(plugin, [0], { primaryWorklet: node, timeoutMs: INPUT_TIMEOUT_MS });
            const clockReady = this.waitForNativeClock?.(INPUT_TIMEOUT_MS);
            if (clockReady) await clockReady;
            if (this._liveMidi !== live || !live.sourceKey || musicPlayerOwnsMidi(this.powerPolicyController)) return;
            this._syncLiveMidiInputTargets();
            events = live.queue.splice(0);
            const targets = this._liveMidiTargets().filter(target => target.ready);
            // Hydration of a target with undelivered events uses the state
            // before the oldest batch still in flight.
            live.inflightBefore ??= new Map();
            for (const [plugin, before] of live.before) if (!live.inflightBefore.has(plugin)) live.inflightBefore.set(plugin, before);
            live.before = new Map();
            const frames = this._liveMidiFrames(live, events);
            const promises = [];
            for (const node of live.nodes.keys()) {
                const members = targets.filter(target => target.node === node);
                const batch = events.map((event, index) => ({ status: event.status, data1: event.data1, data2: event.data2,
                    ...(event.systemReset && { systemReset: event.systemReset }), ...(event.drumMode && { drumMode: event.drumMode }),
                    frame: frames[index],
                    targets: members.filter(target => event.targets.some(arrival => matchesTarget(arrival, target)))
                        .map(({ id, token }) => ({ id, token })) })).filter(event => event.targets.length);
                if (!batch.length) continue;
                this._liveMidiRequest = (this._liveMidiRequest ?? 0) + 1;
                const requestId = this._liveMidiRequest;
                this._liveMidiAcks ??= new Map();
                promises.push(new Promise((resolve, reject) => {
                    const timeout = setTimeout(() => { this._liveMidiAcks.delete(requestId); reject(new Error('Live MIDI delivery timed out')); }, INPUT_TIMEOUT_MS);
                    this._liveMidiAcks.set(requestId, { node, generation: live.generation,
                        finish: accepted => { clearTimeout(timeout); accepted ? resolve() : reject(new Error('Live MIDI delivery was not accepted')); } });
                }));
                node.port.postMessage({ type: 'midiInputEvents', generation: live.generation, requestId, events: batch });
            }
            live.inflight = (live.inflight ?? 0) + 1;
            delivery = Promise.all(promises);
        } catch (error) {
            console.error('Live MIDI input could not be delivered:', error);
            if (events) this._restartLiveMidiInput(live);
        } finally {
            live.flushing = false;
            if (!delivery) release?.();
            // Post later input promptly, even while an earlier batch's
            // acknowledgement is outstanding.
            if (this._liveMidi === live && live.queue.length) void this._flushLiveMidiInput();
        }
        if (!delivery) return;
        try {
            await delivery;
        } catch (error) {
            console.error('Live MIDI input could not be delivered:', error);
            this._restartLiveMidiInput(live);
        } finally {
            if (--live.inflight === 0) live.inflightBefore = null;
            release?.();
        }
    },

    _liveMidiFrames(live, events) {
        const context = this.audioContext, rate = context?.sampleRate ?? 48000;
        const now = performance.now(), firstTime = events[0].timeStamp;
        if (!live.clock || live.clock.context !== context)
            live.clock = { context, lead: 0, slack: 0, lastFrame: -Infinity, lastTime: -Infinity };
        const clock = live.clock;

        if (this.getNativeRenderFrameAt) {
            // Use performance time for order across batches because the engine frame offset can change.
            const framesPerMs = rate / 1000;
            let frameAtNow = this.getNativeRenderFrameAt(now);
            let shiftMs = now - firstTime;
            if (!Number.isFinite(frameAtNow)) {
                frameAtNow = (context?.currentTime ?? 0) * rate + 128;
                shiftMs = Math.max(0, shiftMs);
            }
            shiftMs = Math.max(shiftMs, clock.lastTime - firstTime);
            clock.lastTime = events.at(-1).timeStamp + shiftMs;
            return events.map(event => Math.round(frameAtNow + (event.timeStamp + shiftMs - now) * framesPerMs));
        }

        // Extrapolate from the audible clock to retain arrival spacing while currentTime
        // stays on a render quantum boundary. A long dispatch delay shifts only its own batch.
        const currentTime = context?.currentTime ?? 0;
        const heard = context ? (this.getAudibleContextMs?.() ?? audibleContextTime({
            outputTimestamp: context.getOutputTimestamp?.(), currentTime, outputLatency: context.outputLatency,
            baseLatency: context.baseLatency, performanceTime: now })) / 1000 : currentTime;
        clock.lead = Math.max(clock.lead, currentTime - heard);
        const at = timeStamp => Math.round((heard + clock.lead + (timeStamp - now) / 1000) * rate) + 128;
        const firstFrame = at(firstTime);
        const late = Math.round(currentTime * rate) + 128 - firstFrame;
        if (late > clock.slack && late <= JITTER_SECONDS * rate) clock.slack = late;
        const shift = Math.max(late, clock.slack, clock.lastFrame - firstFrame);
        const frames = events.map(event => at(event.timeStamp) + shift);
        clock.lastFrame = frames.at(-1);
        return frames;
    },

    _handleLiveMidiInputMessage(node, data) {
        if (data.type === 'midiInputStateRequested') {
            const live = this._liveMidi;
            if (data.generation === live?.generation && this._isActiveDspWorklet?.(node)) {
                if (!live.hydrationRequests.has(node)) live.hydrationRequests.set(node, new Map());
                live.hydrationRequests.get(node).set(data.pluginId, data);
                this._syncLiveMidiInputTargets();
            }
            return true;
        }
        if (data.type === 'midiInputAccepted') {
            const request = this._liveMidiAcks?.get(data.requestId);
            if (request?.node === node && request.generation === data.generation) {
                this._liveMidiAcks.delete(data.requestId);
                request.finish(data.accepted === true);
            }
            return true;
        }
        if (data.type === 'assetState' || data.type === 'sfzRuntimeIdentity')
            queueMicrotask(() => this._syncLiveMidiInputTargets());
        return false;
    },

    getLiveMidiPresentation() {
        const live = this._liveMidi;
        if (!live?.sourceKey || musicPlayerOwnsMidi(this.powerPolicyController)) return null;
        const position = this.getPresentationRenderSeconds?.() ?? this.audioContext?.currentTime ?? 0;
        live.state.prune(position);
        return { hasMidi: true, live: live.state, position, generation: live.generation,
            playing: true, paused: false, speed: 1, preparing: false };
    },

    _cancelLiveMidiInput() {
        if (this._liveMidi) {
            this._liveMidi.queue.length = 0;
            this._liveMidi.sourceKey = null;
        }
        for (const request of this._liveMidiAcks?.values() ?? []) request.finish(false);
        this._liveMidiAcks?.clear();
    }
};
