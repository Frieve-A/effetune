import { TelemetryFrameType } from '../audio/telemetry-hub.js';
import { isWasmDspEnabled } from '../audio/dsp-rollout.js';
import { TYPES_3D, baseType } from './visualizer-3d-types.js';
import { guitarAnalysis, normalizeParams, NOTE_TEXT_TYPES } from './visualizer-model.js';
import { MIDI_VISUALIZER_TYPES, MidiVisualizerAdapter, hasMidiPerformance } from './visualizer-midi.js';
import { getMidiEventList } from '../midi/event-list.js';
import { midiBeatAt } from '../midi/smf-timeline.js';

const SOURCE_TYPES = Object.freeze({
    spectrum: { type: 'SpectrumAnalyzerPlugin', frameType: TelemetryFrameType.TAP_SPECTRUM,
        parse: 'parseDspSpectrumTelemetryFrame' },
    spectrogram: { type: 'SpectrogramPlugin', frameType: TelemetryFrameType.TAP_SPECTROGRAM_COL,
        parse: 'parseDspSpectrogramTelemetryFrame' },
    oscilloscope: { type: 'OscilloscopePlugin', frameType: TelemetryFrameType.TAP_SCOPE_SNAPSHOT,
        parse: 'parseDspScopeTelemetryFrame' },
    stereo: { type: 'StereoMeterPlugin', frameType: TelemetryFrameType.TAP_STEREO_FIELD,
        parse: 'parseDspStereoFieldTelemetryFrame' },
    'level-meter': { type: 'LevelMeterPlugin', frameType: TelemetryFrameType.TAP_LEVEL,
        parse: 'parseDspLevelTelemetryFrame' },
    ...Object.fromEntries(['notes', 'live-staff', 'guitar', ...NOTE_TEXT_TYPES].map(type => [type, {
        type: 'NoteSpectrogramPlugin', frameType: TelemetryFrameType.TAP_NOTE_SPECTROGRAM, parse: 'parseTelemetryFrame'
    }])),
    drums: { type: 'RhythmAnalyzerPlugin', frameType: 28, parse: 'parseTelemetryFrame' },
    chroma: { type: 'ChromaSpiralPlugin', frameType: TelemetryFrameType.TAP_SPECTRUM },
    phase: { type: 'PhaseSelectEqPlugin', frameType: 20 },
    'analog-meter': { type: 'AnalogMeterPlugin', frameType: TelemetryFrameType.TAP_ANALOG_METER },
    'rhythm-analyzer': { type: 'RhythmAnalyzerPlugin', frameType: 28, parse: 'parseTelemetryFrame' },
    'tuning-meter': { type: 'TuningMeterPlugin', frameType: TelemetryFrameType.TAP_TUNING_METER }
});

const usesAudioModulation = (effects, modulator) => Array.isArray(effects) &&
    effects.some(effect => effect?.enabled !== false &&
        (effect?.mod?.source === modulator ||
            (modulator === 'bass' && effect?.type === 'particles')));

const MODULATION_RANGE_DB = 24;
const MODULATION_REFERENCE_HOLD_SECONDS = 1;
const MODULATION_REFERENCE_RELEASE_DB_PER_SECOND = 20;
const MODULATION_FLOOR_DB = { level: -60, bass: -66, mid: -66, treble: -66 };
const MODULATION_RELEASE_SECONDS = { level: 0.18, bass: 0.25, mid: 0.25, treble: 0.25 };
const MODULATION_ANALYZERS = { level: 'level-meter', bass: 'spectrum', mid: 'spectrum',
    treble: 'spectrum', beat: 'rhythm-analyzer', width: 'stereo' };
const MODULATION_BANDS = { bass: [20, 150], mid: [150, 2000], treble: [2000, 20000] };
const createModulator = () => ({ value: 0, reference: null, hold: 0, lastTime: null });

const BEAT_CORRECTION_SECONDS = 0.1;

// Beat count at a performance.now() time in seconds, or null without a detected beat.
const beatPositionAt = (state, now) => {
    if (!(state.period > 0)) return null;
    const elapsed = Math.max(0, now - state.lastTime);
    return state.phase + elapsed / state.period + state.correction * Math.exp(-elapsed / BEAT_CORRECTION_SECONDS);
};

// Beat period and phase at a frame's newest analysed audio.
function detectedBeat(snapshot) {
    // The timeline's pending beats are the displayed grid. They continue while the summary
    // fields have no estimate and are dropped in silence.
    const newest = snapshot.timeline?.beats.at(-1);
    const pending = newest && !newest.committed ? newest : null;
    // Forward detections track the current beat grid ahead of committed history.
    const beat = pending || snapshot.previewBeats?.at(-1) || snapshot.forwardBeats?.at(-1);
    const period = !pending && snapshot.confidence === 0 && snapshot.strongestBpm === 0 ? 0
        : beat?.periodSeconds || snapshot.periodSeconds;
    const anchor = beat?.time ?? (snapshot.anchorFrame + snapshot.anchorFraction) * snapshot.hopSeconds;
    return { period, phase: period > 0 ? (snapshot.frameCount * snapshot.hopSeconds - anchor) / period : 0 };
}

function updateModulator(state, rms, type, now) {
    const elapsed = state.lastTime === null ? 0 : Math.max(0, now - state.lastTime);
    state.lastTime = now;
    const level = rms > 0 ? 20 * Math.log10(rms) : -240;
    if (state.reference === null || level >= state.reference) {
        state.reference = level;
        state.hold = MODULATION_REFERENCE_HOLD_SECONDS;
    } else {
        const decayTime = Math.max(0, elapsed - state.hold);
        state.hold = Math.max(0, state.hold - elapsed);
        state.reference = Math.max(level,
            state.reference - MODULATION_REFERENCE_RELEASE_DB_PER_SECOND * decayTime);
    }
    const lower = Math.max(MODULATION_FLOOR_DB[type], state.reference - MODULATION_RANGE_DB);
    const normalized = Math.max(0, Math.min(1, (level - lower) / MODULATION_RANGE_DB));
    state.value = normalized >= state.value ? normalized :
        normalized + (state.value - normalized) * Math.exp(-elapsed / MODULATION_RELEASE_SECONDS[type]);
}

function analysisSettings(type, input = {}) {
    if (type === 'drums') return { params: { mn: 40, mx: 240, dm: 'drums' }, gainDb: 0 };
    // Chroma chooses its HQ resolution in the kernel; Level Meter and Phase Map
    // have no analysis controls. Their display settings do not affect source lifetime.
    if (type === 'chroma' || type === 'level-meter' || type === 'phase') return { params: {}, gainDb: 0 };
    // The dial is calibrated in dBFS/LUFS, so no gain applies. Mode and ballistics keys
    // are always included, whatever the mode; ln also feeds the visual-sync delay rule.
    if (type === 'analog-meter') return { params: {
        md: input.md ?? 'VU', it: input.it ?? 0.3, at: input.at ?? 5, rt: input.rt ?? 1.5, ln: input.ln ?? 0,
        de: input.de ?? 'Average Rectified', nr: input.nr ?? 300, os: input.os ?? 1.25
    }, gainDb: 0 };
    // Only the BPM range affects analysis; the display settings never restart the source.
    if (type === 'rhythm-analyzer') return { params: { mn: input.mn ?? 40, mx: input.mx ?? 240, dm: input.dm === 'drums' ? 'drums' : 'band' }, gainDb: 0 };
    if (type === 'tuning-meter') return { params: { rf: input.rf ?? 440, av: input.av ?? 10 }, gainDb: 0 };
    // The fretboard's tuning, fret range, and capo decide the detected notes.
    if (type === 'guitar') return { params: {
        ...guitarAnalysis(input), ck: input.pm === 'chord' || input.lb === 'detected'
    }, gainDb: 0 };
    const gainDb = type === 'notes' || NOTE_TEXT_TYPES.includes(type) ? 0 :
        Number.isFinite(input.gainDb) ? Math.max(-24, Math.min(24, Math.round(input.gainDb))) : 0;
    if (type === 'spectrum' || type === 'spectrogram') {
        const hq = input.sc === 'log-hq';
        const params = { pt: input.pt ?? 12, sc: hq ? 'log-hq' : 'log', hq };
        params.dr = type === 'spectrogram' ? input.dr ?? -96 : -96;
        return { params, gainDb };
    }
    if (type === 'stereo') return { params: { wt: input.wt ?? 0.1 }, gainDb };
    if (type === 'oscilloscope') return { params: {
        dt: input.dt ?? 0.01, tm: input.tm ?? 'Auto', tl: input.tl ?? 0,
        te: input.te ?? 'Rising', ho: input.ho ?? 0.0001
    }, gainDb: 0 };
    return { params: { mn: input.mn ?? 28, mx: input.mx ?? 91,
        ck: type === 'live-staff' ? input.chordLane === true || ['auto', 'signature'].includes(input.spelling)
            : NOTE_TEXT_TYPES.includes(type) || input.ck === true }, gainDb: 0 };
}

// A 3D item stores only its own controls, so its 2D base supplies the other analysis settings.
const analysisParams = item => TYPES_3D[item.type]
    ? { ...normalizeParams(baseType(item.type)), ...TYPES_3D[item.type].analysis, ...item.params } : item.params;

const sourceKey = (type, channel, params, gainDb) =>
    JSON.stringify([SOURCE_TYPES[type].type, channel, params, gainDb]);

export class VisualizerSources {
    constructor(audioManager, getMidiPresentation = () => null) {
        this.audioManager = audioManager;
        this.getMidiPresentation = getMidiPresentation;
        this.midiAdapter = new MidiVisualizerAdapter();
        this.midiMode = false;
        this.midiPerformance = false;
        this.midiItems = new Map();
        this.midiMixerTarget = null;
        this.releaseMidiMixerMetering = null;
        this.layout = null;
        this.visible = false;
        this.active = false;
        this.nextTapId = 0xf0000000;
        this.sources = new Map();
        this.itemKeys = new Map();
        this.itemSubscribers = new Map();
        this.modulators = Object.fromEntries(Object.keys(MODULATION_ANALYZERS).map(type => [type, createModulator()]));
        this.modulatorKeys = {};
        this.hostHidden = null;
        this._onVisibilityChange = () => this._publish();
        this._onDspReady = () => { if (this.active) this._publish(true); };
        document.addEventListener('visibilitychange', this._onVisibilityChange);
        this.audioManager.addEventListener?.('dspReady', this._onDspReady);
        this._stopHostVisibility = window.electronAPI?.onWindowVisibilityChanged?.(snapshot => {
            if (typeof snapshot?.hidden === 'boolean') {
                this.hostHidden = snapshot.hidden;
                this._publish();
            }
        });
        void window.electronAPI?.getWindowVisibility?.().then(snapshot => {
            if (typeof snapshot?.hidden === 'boolean' && this.hostHidden === null) {
                this.hostHidden = snapshot.hidden;
                this._publish();
            }
        }).catch(error => console.warn('Unable to read Visualizer window visibility.', error));
    }

    setLayout(layout) {
        this.layout = layout;
        const presentation = this.getMidiPresentation();
        // The MIDI mixer follows any MIDI source; analyzer displays follow only a performance.
        this.midiMode = presentation?.hasMidi === true;
        this.midiPerformance = hasMidiPerformance(presentation);
        this.midiItems.clear();
        const wanted = new Map();
        const itemKeys = new Map();
        for (const item of layout?.items || []) {
            if (item?.type === 'midi') {
                if (this.midiMode) this.midiItems.set(item.id, item);
                continue;
            }
            const type = baseType(item?.type);
            const definition = SOURCE_TYPES[type];
            if (!definition) continue;
            let midiStaff = false;
            if (this.midiPerformance && MIDI_VISUALIZER_TYPES.includes(type) && item.params?.preferMidi !== false) {
                this.midiItems.set(item.id, item);
                // MIDI supplies the notes or clock, but the local key and rhythm still come from audio.
                midiStaff = type === 'live-staff';
                if (!midiStaff && type !== 'rhythm-analyzer') continue;
            }
            const channel = item.channel ?? null;
            const input = analysisParams(item);
            const { params, gainDb } = analysisSettings(type, input);
            if (midiStaff && !params.ck) continue;
            const key = sourceKey(type, channel, params, gainDb);
            // Automatic spelling can follow a matching detector without starting one for MIDI alone.
            if (!midiStaff || item.params.chordLane || item.params.spelling === 'signature') {
                // Display-only options follow the union of consumers, not the detector identity.
                if (definition.type === 'NoteSpectrogramPlugin') {
                    const shared = wanted.get(key)?.params;
                    if (shared?.pd || (!midiStaff && !NOTE_TEXT_TYPES.includes(type) &&
                        !(type === 'guitar' && item.params?.pm === 'chord'))) params.pd = true;
                    if (shared?.hp || (type === 'notes' && input?.pr === 'High')) params.hp = true;
                }
                wanted.set(key, { definition, channel, params, gainDb });
            }
            itemKeys.set(item.id, key);
        }
        const needsModulator = type => usesAudioModulation(layout?.background?.effects, type) ||
            (layout?.items || []).some(item => usesAudioModulation(item.effects, type));
        for (const [modulator, type] of Object.entries(MODULATION_ANALYZERS)) {
            const settings = analysisSettings(type);
            const key = needsModulator(modulator) ? sourceKey(type, null, settings.params, settings.gainDb) : null;
            if (key) wanted.set(key, { definition: SOURCE_TYPES[type], channel: null, ...settings });
            if (this.modulatorKeys[modulator] !== key) this.modulators[modulator] = createModulator();
            this.modulatorKeys[modulator] = key;
        }
        // Display edits can remap item IDs without changing the audio taps.
        let analysisChanged = wanted.size !== this.sources.size || [...wanted.keys()].some(key => !this.sources.has(key));
        // Reuse the beat tracker for a mode-only edit. Simultaneous band and drum
        // views still have distinct sources so each receives its selected mode.
        for (const [key, settings] of wanted) {
            if (this.sources.has(key) || settings.definition.type !== 'RhythmAnalyzerPlugin') continue;
            const previous = [...this.sources].find(([oldKey, source]) => !wanted.has(oldKey) &&
                source.definition.type === settings.definition.type && source.channel === settings.channel &&
                source.params.mn === settings.params.mn && source.params.mx === settings.params.mx);
            if (!previous) continue;
            const [oldKey, source] = previous;
            this.sources.delete(oldKey);
            Object.assign(source, { key, params: settings.params });
            this.sources.set(key, source);
        }
        this.itemKeys = itemKeys;
        for (const [key, source] of this.sources) {
            if (wanted.has(key)) continue;
            source.unsubscribe();
            this.sources.delete(key);
        }
        for (const [key, { definition, channel, params, gainDb }] of wanted) {
            const existing = this.sources.get(key);
            if (existing) {
                const subscriptionChanged = existing.params.pd !== params.pd;
                if (subscriptionChanged || existing.params.hp !== params.hp) {
                    existing.params = params;
                    if (subscriptionChanged) {
                        existing.unsubscribe();
                        this._subscribe(existing);
                    }
                    analysisChanged = true;
                }
                continue;
            }
            const tapId = this.nextTapId++;
            const source = { tapId, key, definition, channel, params, gainDb,
                identity: {}, wasActive: false,
                itemIds: new Set(), frame: null, unsubscribe: null };
            this._subscribe(source);
            this.sources.set(key, source);
        }
        for (const source of this.sources.values()) source.itemIds.clear();
        for (const [itemId, key] of itemKeys) this.sources.get(key)?.itemIds.add(itemId);
        if (analysisChanged) this._publish();
        else this._syncMidiMixerMetering();
    }

    subscribeItem(itemId, callback) {
        let callbacks = this.itemSubscribers.get(itemId);
        if (!callbacks) {
            callbacks = new Set();
            this.itemSubscribers.set(itemId, callbacks);
        }
        callbacks.add(callback);
        return () => {
            callbacks.delete(callback);
            if (callbacks.size === 0) this.itemSubscribers.delete(itemId);
        };
    }

    setVisible(visible) {
        this.visible = visible === true;
        this._publish();
    }

    _subscribe(source) {
        const tapId = source.tapId;
        // Pitch displays can share the same detector; keep all telemetry streams
        // on that source's identity so delayed chords match its pitch history.
        const frameTypes = source.definition.type === 'NoteSpectrogramPlugin'
            ? [32, source.definition.frameType] : [source.definition.frameType];
        if (source.params.pd) frameTypes.unshift(TelemetryFrameType.TAP_NOTE_REVISION);
        const unsubscribe = frameTypes.map(frameType => this.audioManager.telemetryHub.subscribe(tapId,
            frameType, (frame, producer) => {
                if (source.tapId === tapId) this._receive(source, frame, producer);
            }));
        source.unsubscribe = () => unsubscribe.forEach(stop => stop());
    }

    _publish(workletRestarted = false) {
        const active = this.visible && !document.hidden &&
            !(this.hostHidden ?? this.audioManager.powerPolicyController?.hostHidden);
        if (active) {
            for (const source of this.sources.values()) {
                if (source.wasActive && (!this.active || workletRestarted)) {
                    // A resumed or reinitialized instance starts its frame counters
                    // over, so give its stream a fresh tap and display identity.
                    source.unsubscribe();
                    source.tapId = this.nextTapId++;
                    source.identity = {};
                    this._subscribe(source);
                }
                source.wasActive = true;
            }
        }
        this.active = active;
        this._syncMidiMixerMetering();
        this.audioManager.setVisualizerSources(this.active ? [...this.sources.values()].map(source => ({
            tapId: source.tapId, type: source.definition.type,
            params: source.params, channel: source.channel, gainDb: source.gainDb
        })) : []);
        if (!this.active || workletRestarted) {
            for (const source of this.sources.values()) source.frame = null;
            for (const type of Object.keys(this.modulators)) this.modulators[type] = createModulator();
        }
    }

    _receive(source, frame, producer) {
        if (!this.active || this.sources.get(source.key) !== source) return;
        const delivered = Object.freeze({ ...frame, source: source.identity });
        const definition = source.definition;
        const snapshot = window[definition.type]?.prototype?.[definition.parse]?.(delivered);
        if (snapshot) source.frame = snapshot;
        const now = performance.now() / 1000;
        const modulates = type => snapshot && this.modulatorKeys[type] === source.key;
        if (modulates('level')) {
            let rms = 0;
            for (const channel of snapshot.channels || []) if (channel.rms > rms) rms = channel.rms;
            updateModulator(this.modulators.level, rms, 'level', now);
        }
        for (const [type, [minimum, maximum]] of Object.entries(MODULATION_BANDS)) {
            if (!modulates(type)) continue;
            const bins = snapshot.current;
            if (bins?.length) {
                const binWidth = (snapshot.sampleRate || 48000) / (2 ** (snapshot.points || 12));
                const first = Math.max(1, type === 'bass' ? Math.ceil(minimum / binWidth) : Math.floor(minimum / binWidth) + 1);
                const end = Math.min(bins.length, Math.floor(maximum / binWidth) + 1);
                let power = 0;
                for (let index = first; index < end; index++) power += 10 ** (bins[index] / 10);
                // The analyzer's Hann-window correction makes summed bin power
                // about three times the corresponding time-domain mean square.
                updateModulator(this.modulators[type], Math.sqrt(power / 3), type, now);
            }
        }
        if (modulates('width')) this.modulators.width.value = 1 - Math.abs(snapshot.correlation);
        if (modulates('beat')) {
            const state = this.modulators.beat;
            const previous = beatPositionAt(state, now);
            Object.assign(state, detectedBeat(snapshot));
            // Ease a revised phase into place from the nearest equivalent beat.
            const shift = previous === null ? 0 : previous - state.phase;
            state.correction = shift - Math.round(shift);
            state.lastTime = now;
        }
        for (const itemId of source.itemIds) {
            for (const callback of this.itemSubscribers.get(itemId) || []) callback(delivered, producer);
        }
    }

    getFrame(itemId) {
        const presentation = this.getMidiPresentation();
        if ((presentation?.hasMidi === true) !== this.midiMode ||
            hasMidiPerformance(presentation) !== this.midiPerformance) this.setLayout(this.layout);
        if (this.midiItems.has(itemId) && (presentation?.timeline || presentation?.live)) return this.midiAdapter.snapshot(presentation);
        return this.sources.get(this.itemKeys.get(itemId))?.frame ?? null;
    }

    isCurrentSource(itemId, identity) {
        return !!identity && this.sources.get(this.itemKeys.get(itemId))?.identity === identity;
    }

    // Seconds by which the item's newest analysed audio is ahead of the heard audio.
    getTelemetryLeadSeconds(itemId) {
        const tapId = this.sources.get(this.itemKeys.get(itemId))?.tapId;
        return tapId === undefined ? 0 : this.audioManager.getTelemetryLeadSeconds?.(tapId) ?? 0;
    }

    getSoundFontMixer() {
        this._syncMidiMixerMetering();
        return this.midiMixerTarget?.getVisualizerMidiMixerSnapshot?.() ?? null;
    }

    getMidiEventList() {
        const presentation = this.getMidiPresentation();
        return presentation?.timeline ? {
            rows: getMidiEventList(presentation.timeline),
            position: presentation.position
        } : null;
    }

    _syncMidiMixerMetering() {
        const wanted = this.active && this.midiMode && [...this.midiItems.values()].some(item => item.type === 'midi');
        const pipeline = this.audioManager.getCurrentPipeline?.() ?? [];
        let sectionEnabled = true;
        let target = null;
        for (const plugin of pipeline) {
            if (plugin.constructor?.name === 'SectionPlugin') {
                sectionEnabled = plugin.enabled !== false;
                continue;
            }
            // A player standing by for another standard is skipped, so the display follows
            // the first player that sounds the current song.
            if (wanted && sectionEnabled && plugin.enabled !== false &&
                plugin.constructor?.name === 'SoundFontPlayerPlugin' &&
                plugin.respondsToCurrentSystem?.() !== false) {
                if (plugin.sf && plugin.acquireVisualizerMidiMetering) target = plugin;
                break;
            }
        }
        if (target === this.midiMixerTarget) return;
        this.releaseMidiMixerMetering?.();
        this.midiMixerTarget = target;
        this.releaseMidiMixerMetering = target?.acquireVisualizerMidiMetering() ?? null;
    }

    getModulators() {
        const beat = this.modulators.beat;
        const midi = this.modulatorKeys.beat ? this.getMidiPresentation() : null;
        // MIDI playback supplies the file's quarter-note grid; otherwise extrapolate the
        // detected beat between telemetry frames so every rendered frame moves smoothly.
        const position = midi?.hasMidi && midi.timeline ? midiBeatAt(midi.timeline, midi.position).quarter
            : beatPositionAt(beat, performance.now() / 1000);
        // Peak on each beat head and fade through the beat, as a percussive hit does; a
        // symmetric wave makes its mid-beat trough look like the beat.
        beat.value = position === null ? 0 : (1 - (position - Math.floor(position))) ** 2;
        return Object.fromEntries(Object.entries(this.modulators).map(([type, state]) => [type, state.value]));
    }

    getStatus() {
        const preference = window.audioPreferences || window.electronIntegration?.audioPreferences || {};
        if (!isWasmDspEnabled(preference, window.location)) return 'disabled';
        return this.audioManager.isDspReady?.() ? 'ready' : 'unavailable';
    }

    dispose() {
        this.setVisible(false);
        this.releaseMidiMixerMetering?.();
        this.midiMixerTarget = null;
        this.releaseMidiMixerMetering = null;
        document.removeEventListener('visibilitychange', this._onVisibilityChange);
        this.audioManager.removeEventListener?.('dspReady', this._onDspReady);
        this._stopHostVisibility?.();
        for (const source of this.sources.values()) source.unsubscribe();
        this.sources.clear();
        this.itemSubscribers.clear();
    }
}
