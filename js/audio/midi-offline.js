import { isPluginHostType } from '../native/plugin-host-formats.js';
import { MidiFrameScheduler, validateMidiSchedule } from '../midi/smf-scheduler.js';
import { sfzAssetTailSeconds } from '../sfz/asset.js';
import { INFINITE_TAIL } from '../native/offline-engine.js';
import { offlineChannelSelection } from './offline-graph-descriptor.js';

export const MIDI_MAX_TAIL_SECONDS = 120;

export function snapshotMidiPipeline(pipeline, sampleRate) {
    return pipeline.map(plugin => {
        const snapshot = Object.assign(Object.create(Object.getPrototypeOf(plugin)), plugin);
        const parameters = structuredClone(plugin.getParameters?.({ sampleRate }) ?? {});
        snapshot.getParameters = () => parameters;
        snapshot._wasmAssets = new Map(plugin.getWasmAssets?.() ?? []);
        if (plugin.constructor.name === 'SoundFontPlayerPlugin') {
            snapshot._pending = null;
            snapshot.resolveOfflineDspAssetRequirement = async () => ({ required: !!snapshot.sf });
        }
        return snapshot;
    });
}

export function prepareOfflineMidiSession(session, timeline, pipeline, sampleRate) {
    validateMidiSchedule(timeline, sampleRate);
    const instruments = [...(session?.entries.values() ?? [])]
        .filter(entry => entry.typeName === 'SoundFontPlayerPlugin' && !entry.disabled && entry.offlineAssetsReady);
    if (!instruments.length) {
        const error = new Error('Add SFZ Player and choose an instrument from SFZ Library before rendering this MIDI file.');
        error.userMessageKey = 'sfzPlayer.error.offlineInstrument';
        throw error;
    }
    const scheduler = new MidiFrameScheduler(sampleRate);
    scheduler.configure({ timeline, position: 0, anchorFrame: 0, speed: 1, gain: 1,
        generation: 1, playing: false, preparing: true });
    session.binding.prepareMidiTransport?.(scheduler.transportPoints);
    const transportEffects = [];
    const delays = new Map();
    const channels = session.outputChannelCount ?? 2;
    const busDelays = Array.from({ length: 5 }, () => new Float64Array(channels));
    const dataEntry = midiDataEntry(timeline);
    let tailSeconds = 0, maxDelay = 0, bounded = true;
    for (const plugin of pipeline) {
        if (!plugin.enabled || plugin.constructor.name === 'SectionPlugin') continue;
        const entry = session.entries.get(plugin);
        const params = entry?.offlineState?.parameters ?? plugin.getParameters({ sampleRate });
        const inputBus = params.inputBus ?? plugin.inputBus ?? 0;
        const outputBus = params.outputBus ?? plugin.outputBus ?? 0;
        const { first, count } = offlineChannelSelection(params.channel ?? plugin.channel, channels);
        if (first + count > channels) continue;
        const inputDelay = Math.max(...busDelays[inputBus].subarray(first, first + count));
        const latency = entry && !entry.disabled ? session.binding.instanceLatency(entry.instanceId) : 0;
        maxDelay = Math.max(maxDelay, inputDelay + latency);
        for (let channel = first; channel < first + count; channel++) {
            busDelays[outputBus][channel] = Math.max(busDelays[outputBus][channel], inputDelay + latency);
        }
        if (entry?.typeName === 'SwingPlugin' && !entry.disabled) {
            transportEffects.push({ instanceId: entry.instanceId, inputDelay });
        } else if (entry?.typeName === 'SoundFontPlayerPlugin') {
            scheduler.register(plugin.id, entry.instanceId);
            session.binding.instanceSetSeed?.(entry.instanceId, 0x4d494449, 1);
            delays.set(plugin.id, inputDelay);
        }
        const tail = pluginTailSeconds(plugin, params, dataEntry, {
            sampleRate, offlineState: entry?.offlineState, soundFont: entry?.typeName === 'SoundFontPlayerPlugin' });
        if (tail === null) bounded = false;
        else tailSeconds += tail;
    }
    return { scheduler, instruments, delays, transportEffects,
        ...limitTail(bounded, tailSeconds + maxDelay / sampleRate + 1 / sampleRate) };
}

// The highest Data Entry values each MIDI channel sends, which select SoundFont ranges.
function midiDataEntry(timeline) {
    const dataEntry = Array.from({ length: 16 }, () => null);
    for (const event of timeline.events) {
        if ((event.status & 0xf0) !== 0xb0 || (event.data1 !== 6 && event.data1 !== 38)) continue;
        const channel = dataEntry[event.status & 15] ??= { coarse: 0, fine: 0 };
        const field = event.data1 === 6 ? 'coarse' : 'fine';
        channel[field] = Math.max(channel[field], event.data2);
    }
    return dataEntry;
}

// Seconds of output one plug-in can add after its input ends, or null when unbounded.
function pluginTailSeconds(plugin, params, dataEntry, { sampleRate, offlineState, soundFont }) {
    if (soundFont) {
        const assets = offlineState?.assets ?? plugin.getWasmAssets?.();
        // mco holds the MIDI channels turned off; only the played channels extend the tail.
        const range = dataEntry.filter((value, channel) => value && !(params.mco >> channel & 1)).reduce((result, value) => ({
            coarse: Math.max(result?.coarse ?? 0, value.coarse),
            fine: Math.max(result?.fine ?? 0, value.fine)
        }), null);
        const asset = assets?.get(0);
        const tail = asset?.payload ? sfzAssetTailSeconds(asset.payload, range) : range ? null : asset?.tailSeconds;
        return Number.isFinite(tail) && tail >= 0 ? tail : null;
    }
    // A stateless gain cannot retain future output.
    if (plugin.constructor.name === 'VolumePlugin') return 0;
    if (plugin.constructor.name === 'DelayPlugin' && params.fb === 0) return (params.pd + params.ds) / 1000;
    if (typeof plugin.getOfflineTailSeconds !== 'function') return null;
    const tail = plugin.getOfflineTailSeconds({ sampleRate, offlineState });
    return Number.isFinite(tail) && tail >= 0 ? tail : null;
}

export function limitTail(bounded, tailSeconds) {
    const tailLimitReached = !bounded || tailSeconds > MIDI_MAX_TAIL_SECONDS;
    return { tailLimitReached, tailSeconds: tailLimitReached ? MIDI_MAX_TAIL_SECONDS : tailSeconds };
}

// Tail of a score rendered by the offline engine. A hosted node that reports no tail or an
// endless one runs to the limit; the whole pipeline latency stands in for the bus delays.
export function engineMidiTail(timeline, pipeline, engine, latency, sampleRate) {
    const dataEntry = midiDataEntry(timeline);
    let tailSeconds = 0, bounded = true;
    for (const plugin of pipeline) {
        if (!plugin.enabled || plugin.constructor.name === 'SectionPlugin') continue;
        let tail;
        if (isPluginHostType(plugin.constructor.name)) {
            const samples = engine.tail(plugin.id);
            tail = samples === INFINITE_TAIL ? null : samples / sampleRate;
        } else {
            tail = pluginTailSeconds(plugin, plugin.getParameters({ sampleRate }), dataEntry, {
                sampleRate, soundFont: plugin.constructor.name === 'SoundFontPlayerPlugin' });
        }
        if (tail === null) bounded = false;
        else tailSeconds += tail;
    }
    return limitTail(bounded, tailSeconds + latency / sampleRate + 1 / sampleRate);
}

export async function prepareOfflineMidiPlayback(midi, session, {
    processPending, configureGraph, isCancelled
}) {
    const binding = session.binding;
    const checkpoints = [];
    const preserveAcrossGraphReset = session.descriptorEligible && binding.hasOfflineGraph?.();
    let processed = 0;
    for (const entry of midi.instruments) {
        let ready = false;
        // History and script initialization are bounded native slices. Source time
        // stays at zero, so even an event at zero belongs to the first output block.
        for (let attempt = 0; attempt < 4096; attempt++) {
            if (isCancelled()) return false;
            ready = midi.scheduler.processInstance(binding, entry.plugin.id, 0, 128,
                midi.delays.get(entry.plugin.id) ?? 0);
            if (ready) break;
            processPending(entry);
            if (++processed % 16 === 0) await new Promise(resolve => setTimeout(resolve, 0));
        }
        if (!ready) throw new Error('The instrument could not finish preparing for export.');
    }
    if (isCancelled()) return false;
    if (preserveAcrossGraphReset) {
        for (const entry of midi.instruments) {
            if (binding.instanceSetMidiEvents(entry.instanceId, [], midi.scheduler.generation, 16) !== 0) {
                throw new Error('The instrument could not be prepared for export.');
            }
            checkpoints.push([entry.instanceId, binding.instanceWriteMidiCheckpoint(entry.instanceId)]);
        }
    }
    // Configuring the graph resets its members; preserve only the prepared MIDI
    // state. No upstream/downstream audio, graph delay or output clock is advanced.
    configureGraph();
    for (const [instanceId, checkpoint] of checkpoints) {
        if (binding.instanceReadMidiCheckpoint(instanceId, checkpoint) !== 0) {
            throw new Error('The instrument could not be prepared for export.');
        }
    }
    // Checkpoint restoration can grow memory after graph preparation cached the arena.
    session.arena = binding.getArenaViews();
    if (isCancelled()) return false;
    if (checkpoints.length) {
        // A restored checkpoint is paused. Use the scheduler's normal resume
        // marker at the first output frame, retaining its already prepared cursor.
        midi.scheduler.configure({ generation: midi.scheduler.generation, position: 0,
            anchorFrame: 0, speed: 1, gain: 1, preparing: true, mode: 'resume' });
    }
    midi.scheduler.start(midi.scheduler.generation, 0);
    return true;
}

export function processOfflineMidiBlock(midi, session, offset, frames) {
    for (const effect of midi.transportEffects) {
        midi.scheduler.syncEffectTransport(session.binding, effect.instanceId, offset, frames, effect.inputDelay);
    }
    for (const entry of midi.instruments) {
        if (!midi.scheduler.processInstance(session.binding, entry.plugin.id, offset, frames,
            midi.delays.get(entry.plugin.id) ?? 0)) {
            throw new Error('The instrument was not ready to render this MIDI file.');
        }
    }
}
