import { isLayerEffect, paletteColor, paletteGradient, scrollingPaletteStops } from './visualizer-effects.js';
import { THEME_COLOR_ROLES, DEFAULT_THEME_COLORS, DEFAULT_TRACE_COLOR, REFERENCE_WIDTH, RHYTHM_BEAT_STYLE_DEFAULTS, NOTE_TEXT_TYPES } from './visualizer-model.js';
import { baseType } from './visualizer-3d-types.js';
import { createBallistics, stepBallistics } from './visualizer-ballistics.js';
import { drawStyledText } from './visualizer-text.js';
import { LiveStaffDisplay } from './visualizer-live-staff.js';
import { GuitarFretboardDisplay } from './visualizer-guitar.js';
import { DrumsDisplay } from './visualizer-drums.js';
import { NoteTextDisplay } from './visualizer-note-text.js';
import { midiChannelRgb } from './visualizer-midi.js';

const ANALYZERS = {
    spectrum: ['SpectrumAnalyzerPlugin', 'handleDspSpectrumTelemetry', 'drawGraph'],
    spectrogram: ['SpectrogramPlugin', 'handleDspSpectrogramTelemetry', 'drawGraph'],
    oscilloscope: ['OscilloscopePlugin', 'handleDspScopeTelemetry', 'drawWaveform'],
    stereo: ['StereoMeterPlugin', 'handleDspStereoFieldTelemetry', 'drawMeter'],
    notes: ['NoteSpectrogramPlugin', 'handleTelemetry', 'drawGraph'],
    ...Object.fromEntries(NOTE_TEXT_TYPES.map(type => [type, [NoteTextDisplay, 'handleTelemetry', 'drawGraph']])),
    'live-staff': [LiveStaffDisplay, 'handleTelemetry', 'drawGraph'],
    guitar: [GuitarFretboardDisplay, 'handleTelemetry', 'drawGraph'],
    drums: [DrumsDisplay, 'handleTelemetry', 'drawGraph'],
    chroma: ['ChromaSpiralPlugin', 'handleTelemetry', 'drawGraph'],
    'level-meter': ['LevelMeterPlugin', 'handleDspLevelTelemetry', 'updateMeter'],
    phase: ['PhaseSelectEqPlugin', 'handleDspTelemetry', 'drawVisualizerPhaseMap'],
    'analog-meter': ['AnalogMeterPlugin', 'handleVisualizerTelemetry', 'drawVisualizerMeter'],
    'rhythm-analyzer': ['RhythmAnalyzerPlugin', 'handleVisualizerTelemetry', 'drawVisualizerRhythm'],
    'tuning-meter': ['TuningMeterPlugin', 'handleTelemetry', 'drawGraph']
};

// Input channel numbers behind the two-channel scratch of a source: null, L, R, a pair such as 34, or one channel.
const channelNumbers = channel => {
    if (channel === null || channel === undefined) return [1, 2];
    if (channel === 'L') return [1];
    if (channel === 'R') return [2];
    if (Number(channel) <= 16) return [Number(channel)];
    const first = Number(channel.slice(0, Math.floor(channel.length / 2)));
    return [first, first + 1];
};

const frequencyMidi = frequency => 69 + 12 * Math.log2(frequency / 440);
const colorCss = color => `rgb(${color.map(value => Math.round(value)).join(',')})`;
const hexRgb = hex => [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
const themeColorCss = hex => hex.length === 9
    ? `rgba(${hexRgb(hex).join(',')},${parseInt(hex.slice(7), 16) / 255})`
    : `rgb(${hexRgb(hex).join(',')})`;
const DEFAULT_THEME_PALETTE = Object.fromEntries(Object.entries({ ...DEFAULT_THEME_COLORS,
    'graph-trace': DEFAULT_TRACE_COLOR }).map(([role, color]) => [role, themeColorCss(color)]));
const DB_POWER = Math.LN10 / 10;
const SPECTRUM_FLOOR_POWER = 10 ** -14.5;
const MIDI_CHANNEL_COLORS = Array.from({ length: 16 }, (_, channel) => midiChannelRgb(channel));

// Chord and key captions share a baseline. Reflect their anchors, keeping the
// glyphs upright without moving them as the ink bounds change between names.
function orientChordText(context, x, y) {
    const { a, d } = context.getTransform();
    context.translate(x, y);
    context.scale(a < 0 ? -1 : 1, d < 0 ? -1 : 1);
    context.translate(-x, -y);
    if (a < 0) context.textAlign = context.textAlign === 'right' ? 'left' : 'right';
}

// Native traces can use a CanvasGradient directly. Pixel histories and individually
// colored markers need their signal opacity masked with a spatial palette instead.
const usesSpatialGradient = item => !NOTE_TEXT_TYPES.includes(item.type) && item.palette.mode === 'gradient' && (item.palette.direction === 'radial' ||
    item.type === 'stereo' || (['analog-meter', 'rhythm-analyzer'].includes(item.type) &&
        (item.palette.direction === 'linear' || item.palette.angle)) ||
    (item.palette.angle && (['spectrogram', 'notes', 'live-staff', 'guitar', 'phase'].includes(item.type) ||
        (item.type === 'chroma' && item.palette.direction === 'intensity'))));

// Spectrum smoothing: a Gaussian in log2 frequency (FWHM = sm octaves) on power, as
// three box passes of half-width sigma over prefix sums, so each frame costs O(n).
// HQ cells are log-uniform and smoothed only within their valid range; linear FFT
// bins use 1/k weights and bounds k*2^-sigma..k*2^sigma, skipping DC. sm = 0 returns
// the input array itself. The prefix sums carry a Neumaier compensation term, so each
// window sum is accurate relative to the window rather than to the running total, and
// quiet high bands next to a loud low end keep their level.
export function createSpectrumSmoother() {
    let key, input, lower, upper, weight, weightSum, prefix, prefixError, power, next, output;
    return (levels, sm, hqRange = null) => {
        if (!(sm > 0)) return levels;
        const count = levels.length;
        const start = hqRange ? hqRange.start : 1;
        const end = hqRange ? hqRange.end : count;
        const sigma = sm / (2 * Math.sqrt(2 * Math.LN2));
        const configKey = `${count}|${start}|${end}|${sigma}|${Boolean(hqRange)}`;
        if (configKey === key && levels === input) return output;
        if (configKey !== key) {
            key = configKey;
            lower = new Int32Array(count);
            upper = new Int32Array(count);
            weight = new Float64Array(count);
            weightSum = new Float64Array(count + 1);
            prefix = new Float64Array(count + 1);
            prefixError = new Float64Array(count + 1);
            power = new Float64Array(count);
            next = new Float64Array(count);
            output = new Float64Array(count);
            const radius = hqRange ? Math.round(sigma * (count - 1) / Math.log2(2000)) : 0;
            const ratio = 2 ** sigma;
            for (let i = start; i < end; i++) {
                const low = hqRange ? i - radius : Math.ceil(i / ratio);
                const high = hqRange ? i + radius : Math.floor(i * ratio);
                lower[i] = low < start ? start : low;
                upper[i] = (high < end ? high : end - 1) + 1;
                weight[i] = hqRange ? 1 : 1 / i;
                weightSum[i + 1] = weightSum[i] + weight[i];
            }
        }
        input = levels;
        output.set(levels);
        for (let i = start; i < end; i++) power[i] = Math.exp(levels[i] * DB_POWER);
        for (let pass = 0; pass < 3; pass++) {
            for (let i = start; i < end; i++) {
                // Both terms are non-negative, so the larger one is the plain comparison.
                const sum = prefix[i], term = power[i] * weight[i], total = sum + term;
                prefix[i + 1] = total;
                prefixError[i + 1] = prefixError[i] + (sum >= term ? sum - total + term : term - total + sum);
            }
            for (let i = start; i < end; i++) {
                const low = lower[i], high = upper[i];
                next[i] = (prefix[high] - prefix[low] + (prefixError[high] - prefixError[low])) /
                    (weightSum[high] - weightSum[low]);
            }
            [power, next] = [next, power];
        }
        // Sums at or below the -145 dB spectrum floor, including non-positive ones, clamp to it.
        for (let i = start; i < end; i++) output[i] = power[i] > SPECTRUM_FLOOR_POWER ? Math.log(power[i]) / DB_POWER : -145;
        return output;
    };
}

let heatmapStyles;
const heatmapColor = intensity => {
    if (!heatmapStyles) {
        const lut = window.SpectrogramPlugin.getHeatmapLuts().rgba;
        heatmapStyles = Array.from({ length: 256 }, (_, index) => {
            const offset = index * 4, alpha = lut[offset + 3] / 255;
            const rgb = Array.from(lut.slice(offset, offset + 3));
            return { alpha, rgb, css: `rgba(${rgb.join(',')},${alpha})` };
        });
    }
    return heatmapStyles[Math.round(Math.max(0, Math.min(1, intensity)) * 255)];
};

// Follows an item's analysis in its analyzer plugin without a canvas or any drawing.
export function createAnalyzerState(item, sources) {
    const type = baseType(item.type);
    const definition = ANALYZERS[type];
    const Plugin = definition && (typeof definition[0] === 'string' ? window[definition[0]] : definition[0]);
    if (!Plugin?.prototype.initializeDisplayState) return null;
    return new AnalyzerState(Plugin, definition[1], type, item, sources);
}

class AnalyzerState {
    constructor(Plugin, telemetryHandler, type, item, sources) {
        this.type = type;
        this.sources = sources;
        // Share the plugin's display initialization without constructing a pipeline
        // plugin, registering DSP, or creating its worklet/DOM observers.
        this.plugin = Object.create(Plugin.prototype);
        this.plugin.initializeDisplayState();
        this.channel = item.channel;
        this.plugin.enabled = this.plugin._sectionEnabled = true;
        // This adapter owns neither pipeline updates nor the plugin's DOM controls.
        this.plugin.updateParameters = () => {};
        this.plugin.syncUIControls = () => {};
        this.plugin.ensureDspTelemetrySubscription = () => false;
        // Counts deliveries, because a plugin may keep its snapshot when the same content arrives again.
        this.arrivals = 0;
        this.unsubscribe = sources.subscribeItem(item.id, (frame, producer) => {
            this.arrivals++;
            if (this.sourceKind === 'midi' && type !== 'live-staff') {
                if (type === 'notes') this.plugin.clearHistory();
                else this.plugin.initializeDisplayState();
                this.sourceKind = 'audio';
            }
            this.plugin._dspTelemetryHub = { port: producer };
            const handler = type === 'notes' && frame.frameType === 32
                ? 'handleChordKeyTelemetry' : telemetryHandler;
            this.plugin[handler](frame, producer);
        });
    }

    // Call once per drawn frame. beforeMidi applies parameters that a MIDI snapshot is read with.
    sync(item, beforeMidi) {
        const { plugin } = this;
        const frame = this.sources.getFrame(item.id);
        const midi = frame?.sourceKind === 'midi' ? frame : null;
        if (this.type === 'rhythm-analyzer') {
            const clock = midi?.beat ? midi : null;
            plugin.handleMidiSnapshot(clock, clock ? this.sources.getTelemetryLeadSeconds(item.id) : 0);
            return;
        }
        const wasMidi = this.sourceKind === 'midi';
        if (midi ? !wasMidi || this.midiIdentity !== midi.source : wasMidi) {
            if (!midi) plugin.midiSnapshot = null;
            plugin.clearDetections?.();
            plugin.clearHistory?.();
            plugin.voices = [];
            plugin.peaks = [];
        }
        this.sourceKind = midi ? 'midi' : 'audio';
        this.midiIdentity = midi?.source;
        if (this.channel !== item.channel) {
            this.clearChannel(item);
            this.channel = item.channel;
        }
        if (midi) {
            beforeMidi?.();
            plugin.handleMidiSnapshot?.(midi);
        }
    }

    clearChannel(item) {
        const { plugin, type } = this;
        // The new channel can deliver its first pitch and chord pair before this draw.
        // Clear only the retired source and leave MIDI performance history intact.
        if (type === 'drums') plugin.clearDetections();
        else if (type === 'level-meter' || type === 'analog-meter') plugin.initializeDisplayState();
        else if (this.sourceKind !== 'midi' && !this.sources.isCurrentSource?.(item.id, plugin.telemetrySource ?? plugin.source)) {
            if (type === 'notes') plugin.clearHistory();
            else if (type === 'guitar' || type === 'live-staff' || NOTE_TEXT_TYPES.includes(type)) plugin.initializeDisplayState();
        }
    }

    dispose() { this.unsubscribe(); this.plugin.disposeDisplay?.(); }
}

export function createAnalyzerDisplay(item, canvas, sources, getStage) {
    const definition = ANALYZERS[item.type];
    const state = definition ? createAnalyzerState(item, sources) : null;
    return state && new AnalyzerDisplay(state, definition[2], item, canvas, getStage);
}

class AnalyzerDisplay {
    constructor(state, drawMethod, item, canvas, getStage) {
        this.state = state;
        this.type = item.type;
        this.drawMethod = drawMethod;
        this.plugin = state.plugin;
        this.plugin.getStage = getStage;
        this.plugin.canvas = canvas;
        this.plugin.ctx = canvas.getContext('2d');
        this.plugin.displayOptions = {
            transparent: true,
            visualizerAxisLabels: true,
            themePalette: { get: role => this.themeColors?.[role] ?? DEFAULT_THEME_PALETTE[role] },
            drawSignal: (context, draw, clip) => this.drawSignal(context, draw, clip),
            drawChordKey: (context, draw) => {
                if (!this.spatialPalette) { draw(context); return; }
                // Keep outlines on the signal canvas while the group's fills accumulate
                // in the palette mask, then composite the recolored fills over them once.
                this.flushPalette();
                const outline = this.signalCanvas.getContext('2d');
                outline.save();
                outline.setTransform(context.getTransform());
                try { this.drawSignal(context, target => draw(target, outline)); }
                finally { outline.restore(); }
                this.flushPalette();
            },
            drawUnderlay: (context, draw) => this.drawSignal(context, draw, null, this.underlayCanvas),
            drawKeyboard: (context, draw, geometry) => this.drawKeyboard(context, draw, geometry),
            drawLevelValue: (context, text, x, y, width) => this.drawLevelValue(context, text, x, y, width),
            textContext: {
                fillText: (text, x, y, centerOffset) => this.drawText('fillText', text, x, y, centerOffset),
                strokeText: (text, x, y, centerOffset) => this.drawText('strokeText', text, x, y, centerOffset)
            }
        };
        this.plugin.initializeDisplayCanvas?.(canvas);
        if (this.type === 'spectrum') {
            this.smoothSpectrum = createSpectrumSmoother();
            // Peak off: draw the peak trace with non-finite levels, which the canvas skips.
            const { drawSpectrumLines, drawSpectrumBars } = this.plugin;
            const showPeaks = () => this.plugin.displayOptions.showPeaks !== false;
            this.plugin.drawSpectrumLines = (context, levels, ...rest) => drawSpectrumLines.call(this.plugin, context,
                showPeaks() ? levels : levels.map(([x, [level]]) => [x, [level, -Infinity]]), ...rest);
            this.plugin.drawSpectrumBars = (context, bands, ...rest) => drawSpectrumBars.call(this.plugin, context,
                showPeaks() ? bands : { ...bands, peaks: bands.peaks.map(() => -Infinity) }, ...rest);
        }
        this.params = {};
        this.colors = [];
        this.update(item, 0, canvas.width);
    }

    update(item, time, cssWidth) {
        const plugin = this.plugin;
        plugin.graphCssWidth = cssWidth;
        const graphDpr = cssWidth > 0 ? plugin.canvas.width / cssWidth : 1;
        // The note volume history is cached with the old line width.
        if (plugin.graphDpr !== graphDpr) plugin.volumeHistoryDirty = true;
        plugin.graphDpr = graphDpr;
        const params = item.params;
        const changed = {};
        for (const [key, value] of Object.entries(params)) {
            if (value !== this.params[key]) changed[key] = value;
        }
        const options = plugin.displayOptions;
        options.showAxes = params.showAxes;
        options.showAxisNumbers = params.showAxisNumbers;
        if (this.type === 'spectrum' || this.type === 'level-meter') {
            options.orientation = params.orientation;
            options.showPeaks = params.pk;
        }
        if (this.type === 'spectrum') {
            options.quantizeBars = params.quantizeBars;
            options.barCount = params.bc;
        }
        if (this.type === 'spectrum' || this.type === 'spectrogram') options.maxFrequency = params.mf;
        if (this.type === 'spectrum' || this.type === 'level-meter') options.segmentDb = params.ds;
        if (this.type === 'spectrum' || this.type === 'spectrogram' || this.type === 'notes') {
            options.keyboardLength = params.kl / 100;
        }
        if (this.type === 'level-meter') {
            plugin.dbStart = params.dr ?? -96;
            plugin.dbRange = -plugin.dbStart;
            options.showLevelValues = params.showLevelValues;
            options.channel = item.channel;
            // Fall times are seconds per 20 dB; reapplied after every initializeDisplayState().
            // Instant fall uses the largest finite rate, so a zero time step never yields NaN.
            plugin.FALL_RATE = params.cf > 0 ? 20 / params.cf : Number.MAX_VALUE;
            plugin.PEAK_HOLD_TIME = params.ph;
            plugin.PEAK_FALL_RATE = 20 / params.pf;
        }
        if (this.type === 'analog-meter') {
            options.meterAppearance = params;
            options.channelLabels = channelNumbers(item.channel);
            // Before the first telemetry frame arrives, fold the display to the
            // selected channel count immediately instead of waiting for a frame.
            if (!plugin.reading) plugin.channelCount = options.channelLabels.length;
        }
        if (this.type === 'notes') {
            options.showKeyboard = params.kb;
            options.keyboardLabelFontSize = (cssWidth < 500 ? 11 : 12) * plugin.graphDpr;
        }
        if (this.type === 'stereo') {
            options.showCorrelation = params.showCorrelation;
            options.showBalance = params.showBalance;
        }
        if (this.type === 'tuning-meter') options.showReadout = params.showReadout;
        if (this.type === 'rhythm-analyzer') {
            options.showBeat = params.showBeat;
            options.showBpm = params.showBpm;
            options.beatStyle = { ...RHYTHM_BEAT_STYLE_DEFAULTS, ...item.style };
            options.textScale = this.textScale;
            options.drawBpm = (context, value, color, fitRadius) => this.drawSignal(context, target =>
                drawStyledText(target, value, item.style, plugin.canvas.width, plugin.canvas.height, this.textScale,
                    this.spatialPalette ? paletteGradient(target, this.spatialPalette, plugin.canvas.width, this.paletteTime, false, plugin.canvas.height)
                        : color, fitRadius), { palette: false });
        }
        if (NOTE_TEXT_TYPES.includes(this.type)) {
            options.textType = item.type;
            options.drawText = (context, value, root) => this.drawSignal(context, target =>
                drawStyledText(target, value, item.style, plugin.canvas.width, plugin.canvas.height, this.textScale,
                    item.palette.mode === 'note-colors' ? colorCss(window.NoteSpectrogramPlugin.noteColor(root))
                        : item.palette.mode === 'solid' ? item.palette.color : paletteGradient(target, item.palette,
                        plugin.canvas.width, time, false, plugin.canvas.height)), { palette: false });
        }
        // The effect's on-screen visibility gate does not apply to this host.
        if (this.type === 'phase') plugin.isVisible = true;
        if (Object.keys(changed).length) {
            // Native controls repaint immediately; this host draws once after all
            // parameters and layers are ready instead.
            options.deferDraw = true;
            try { plugin.setParameters(changed); }
            finally { options.deferDraw = false; }
            if (changed.showAxes !== undefined) plugin.volumeHistoryDirty = true;
            this.params = { ...params };
        }
        const paletteKey = JSON.stringify(item.palette);
        const notePlugin = window.NoteSpectrogramPlugin;
        // Spatial gradients reuse the signal's opacity while coloring its layer below.
        const spatial = usesSpatialGradient(item);
        const mode = spatial ? 'solid' : item.palette.mode;
        const intensityGradient = mode === 'gradient' && item.palette.direction === 'intensity';
        const fixedNotes = mode === 'note-colors' && Boolean(notePlugin?.noteColor);
        const phase = mode !== 'gradient' || item.palette.motion.mode === 'none' || !item.palette.motion.speed ? 0 : time;
        if (this.paletteKey === paletteKey && this.phase === phase && changed.preferMidi === undefined &&
            ['mn', 'mx', 'lo', 'hi', 'sc', 'mf', 'orientation'].every(key => changed[key] === undefined)) return;
        this.paletteKey = paletteKey;
        this.phase = phase;
        this.colors = mode === 'gradient' ? Array.from({ length: 256 }, (_, index) =>
            paletteColor(item.palette, index / 255, time).match(/[\d.]+/g).map(Number)) : [];
        const scrollingStops = mode === 'gradient' && item.palette.motion.mode === 'scroll' &&
            this.type === 'chroma' ? scrollingPaletteStops(item.palette, time) : null;
        const paletteRgb = position => mode === 'solid' ? hexRgb(item.palette.color)
            : this.colors[Math.max(0, Math.min(255, Math.round(position * 255)))];
        // The vertical Spectrum layout reflects its native plot axes; reverse the
        // local angle so positive angles still rotate clockwise around the displayed basis.
        const tracePalette = this.type === 'spectrum' && params.orientation === 'vertical'
            ? { ...item.palette, angle: -(item.palette.angle || 0) } : item.palette;
        options.barColor = fixedNotes && this.type === 'spectrum'
            ? (band, count) => colorCss(notePlugin.noteColor(frequencyMidi(
                plugin.displayXToFrequency((band + .5) / count))))
            : null;
        if (this.type === 'oscilloscope' || this.type === 'tuning-meter') {
            options.traceStyle = context => mode === 'solid'
                ? item.palette.color : paletteGradient(context, item.palette, plugin.canvas.width, time, false, plugin.canvas.height);
        } else if (this.type === 'level-meter') {
            const vertical = params.orientation === 'vertical';
            let cachedContext, cachedWidth, cachedHeight, cachedGradient;
            options.traceStyle = (context, _y, width) => {
                if (mode === 'solid') return item.palette.color;
                if (context !== cachedContext || plugin.canvas.width !== cachedWidth || plugin.canvas.height !== cachedHeight) {
                    cachedContext = context; cachedWidth = plugin.canvas.width; cachedHeight = plugin.canvas.height;
                    if (mode === 'heatmap') {
                        cachedGradient = context.createLinearGradient(0, vertical ? width : 0,
                            vertical ? 0 : width, 0);
                        for (let intensity = 0; intensity <= 255; intensity++)
                            cachedGradient.addColorStop(intensity / 255, heatmapColor(intensity / 255).css);
                    } else cachedGradient = paletteGradient(context, item.palette, plugin.canvas.width, time, vertical, plugin.canvas.height);
                }
                return cachedGradient;
            };
        } else if (mode === 'solid' && this.type === 'spectrum') {
            options.traceStyle = () => item.palette.color;
        } else if (this.type === 'spectrum' && (mode === 'heatmap' || intensityGradient)) {
            let cachedContext, cachedWidth, cachedHeight, cachedGradient;
            options.traceStyle = (context, width, height) => {
                if (context !== cachedContext || width !== cachedWidth || height !== cachedHeight) {
                    cachedContext = context; cachedWidth = width; cachedHeight = height;
                    if (mode === 'heatmap') {
                        cachedGradient = context.createLinearGradient(0, cachedHeight, 0, 0);
                        for (let intensity = 0; intensity <= 255; intensity++)
                            cachedGradient.addColorStop(intensity / 255, heatmapColor(intensity / 255).css);
                    } else cachedGradient = paletteGradient(context, tracePalette, width, time, true, height);
                }
                return cachedGradient;
            };
        } else if (fixedNotes && this.type === 'spectrum') {
            let cachedContext, cachedWidth, cachedHeight, cachedFlipX, cachedFlipY, cachedGradient;
            options.traceStyle = (context, width) => {
                if (context !== cachedContext || width !== cachedWidth || plugin.canvas.height !== cachedHeight ||
                    this.flipX !== cachedFlipX || this.flipY !== cachedFlipY) {
                    cachedContext = context; cachedWidth = width; cachedHeight = plugin.canvas.height;
                    cachedFlipX = this.flipX; cachedFlipY = this.flipY;
                    cachedGradient = context.createLinearGradient(0, 0, width, 0);
                    const firstMidi = frequencyMidi(plugin.displayXToFrequency(0));
                    const lastMidi = frequencyMidi(plugin.displayXToFrequency(1));
                    cachedGradient.addColorStop(0, colorCss(notePlugin.noteColor(firstMidi)));
                    for (let midi = Math.ceil(firstMidi); midi <= Math.floor(lastMidi); midi++) {
                        const frequency = 440 * 2 ** ((midi - 69) / 12);
                        cachedGradient.addColorStop(plugin.frequencyToX(frequency, width) / width,
                            colorCss(notePlugin.noteColor(midi)));
                    }
                    cachedGradient.addColorStop(1, colorCss(notePlugin.noteColor(lastMidi)));
                }
                return cachedGradient;
            };
        } else options.traceStyle = (context, width, height) => paletteGradient(context, tracePalette, width, time, false, height ?? plugin.canvas.height);
        const pitchRotation = mode === 'gradient' && this.type === 'chroma' ? (item.palette.angle || 0) / 30 : 0;
        // Fretless Guitar marks blend neighboring note colors, as Note Spectrogram does at fine pitch.
        options.midiChannelColor = mode === 'channel-colors' && params.preferMidi !== false
            ? channel => MIDI_CHANNEL_COLORS[channel] : null;
        options.noteColor = mode === 'channel-colors'
            ? (_midi, _intensity, channel) => options.midiChannelColor && Number.isInteger(channel)
                ? options.midiChannelColor(channel) : hexRgb(item.palette.color)
            : mode === 'solid' || mode === 'heatmap' ? () => hexRgb(item.palette.color) : fixedNotes
            ? this.type === 'guitar' || this.type === 'live-staff' ? midi => notePlugin.noteColor(midi) : midi => notePlugin.noteColors[((Math.round(midi) % 12) + 12) % 12]
            : intensityGradient ? (_midi, intensity) => paletteRgb(intensity)
            : midi => paletteRgb(item.palette.mapping === 'octave'
                ? (((midi - pitchRotation) % 12) + 12) % 12 / 12
                : this.type === 'chroma'
                    ? (midi - pitchRotation - (plugin.lo + 1) * 12) / Math.max(12, (plugin.hi - plugin.lo + 1) * 12)
                    : (midi - plugin.mn) / Math.max(1, plugin.mx - plugin.mn));
        options.signalColor = mode === 'heatmap' ? (_midi, intensity) => heatmapColor(intensity) : null;
        if (this.type === 'notes') options.chordKeyColor = root => {
            // A chord/key is a full-strength annotation. For a frequency palette,
            // represent its root in the octave nearest the displayed range's center.
            const midi = root + 12 * Math.round(((plugin.mn + plugin.mx) / 2 - root) / 12);
            return spatial ? [255, 255, 255]
                : options.signalColor?.(midi, 1)?.rgb ?? options.noteColor(midi, 1);
        };
        if (intensityGradient && this.type === 'chroma') {
            const colors = this.colors.map((rgb, index) => ({ rgb, alpha: index / 255,
                css: `rgba(${rgb.join(',')},${index / 255})` }));
            options.signalColor = (_midi, intensity) => colors[Math.max(0, Math.min(255, Math.round(intensity * 255)))];
        }
        options.heatmapColorLut = mode === 'heatmap' ? window.SpectrogramPlugin.getHeatmapLuts().rgba : null;
        if (this.type === 'chroma') {
            options.spiralFillColor = mode === 'gradient' && !intensityGradient && item.palette.mapping !== 'octave'
                ? midi => colorCss(options.noteColor(midi)) : null;
            if (mode === 'solid') options.spiralFillStyle = () => item.palette.color;
            else if (mode === 'heatmap' || intensityGradient || options.spiralFillColor) options.spiralFillStyle = null;
            else {
                let cachedContext, cachedWidth, cachedHeight, cachedFlipX, cachedFlipY, cachedGradient;
                options.spiralFillStyle = context => {
                    if (context !== cachedContext || plugin.canvas.width !== cachedWidth || plugin.canvas.height !== cachedHeight ||
                        this.flipX !== cachedFlipX || this.flipY !== cachedFlipY) {
                        cachedContext = context; cachedWidth = plugin.canvas.width; cachedHeight = plugin.canvas.height;
                        cachedFlipX = this.flipX; cachedFlipY = this.flipY;
                        cachedGradient = context.createConicGradient(-Math.PI / 2 + (mode === 'gradient' ? (item.palette.angle || 0) * Math.PI / 180 : 0), 0, 0);
                        if (scrollingStops) {
                            for (const { pos, color } of scrollingStops) cachedGradient.addColorStop(pos, colorCss(color));
                        } else for (let index = 0; index <= 24; index++) {
                            const color = fixedNotes ? notePlugin.noteColor(index / 2) : paletteRgb(index === 24 ? 0 : index / 24);
                            cachedGradient.addColorStop(index / 24, colorCss(color));
                        }
                    }
                    return cachedGradient;
                };
            }
        }
        if (this.type === 'phase') {
            const styles = mode === 'solid' ? null : Array.from({ length: 256 }, (_, index) =>
                colorCss(mode === 'heatmap' ? heatmapColor(index / 255).rgb : paletteRgb(index / 255)));
            const byLevel = mode === 'heatmap' || intensityGradient;
            options.pointColor = styles
                ? (position, level) => styles[Math.max(0, Math.min(255, Math.round((byLevel ? level : position) * 255)))]
                : () => item.palette.color;
        }
        // Solid, or the gradient color at a 0..1 position along the needle's dial or the tempo axis.
        const positionColor = mode === 'solid' ? () => item.palette.color : position => colorCss(paletteRgb(position));
        if (this.type === 'analog-meter') options.needleColor = positionColor;
        if (this.type === 'rhythm-analyzer') {
            options.markerColor = positionColor;
            options.tempogramColor = mode === 'gradient' ? positionColor : null;
        }
        if (this.type === 'drums') options.glowColor = hexRgb(item.palette.color);
        if (this.type === 'stereo') {
            // Keep the original age buckets, fading into the scene beneath the graph.
            // Gradients recolor the finished signal layer, so samples only carry opacity.
            const rgb = hexRgb(item.palette.color).join(',');
            options.sampleStyle = (_context, _x, _y, age) => `rgba(${rgb},${age / 255})`;
        }
        if (this.type === 'spectrogram') {
            options.colorLut = intensityGradient ? Uint8ClampedArray.from(this.colors.flat()) : null;
            options.frequencyColorLut = mode === 'heatmap' || intensityGradient ? null : Uint8ClampedArray.from(
                Array.from({ length: 256 }, (_, row) =>
                    fixedNotes ? notePlugin.noteColor(frequencyMidi(plugin.displayRowToFrequency(row)))
                        : paletteRgb(1 - row / 255)).flat());
            plugin.spectrogramColorLut = plugin.createSpectrogramColorLut();
            // Recolor history now; the host draws it once after all updates finish.
            options.deferDraw = true;
            try { plugin.repaintSpectrogramHistory(); }
            finally { options.deferDraw = false; }
        } else if (this.type === 'notes') {
            plugin.paintHistoryImage();
            plugin.volumeHistoryDirty = true;
        }
    }

    draw(item, time, cssWidth, themeColors, textScale = this.plugin.canvas.width / (item.rect.w * REFERENCE_WIDTH)) {
        this.textScale = textScale;
        this.flipX = item.flipX;
        this.flipY = item.flipY;
        const themeKey = JSON.stringify(themeColors || {});
        if (this.themeKey !== themeKey) {
            this.themeKey = themeKey;
            this.themeColors = {};
            for (const role of THEME_COLOR_ROLES) {
                const color = themeColors?.[role];
                if (color) this.themeColors[role] = themeColorCss(color);
            }
        }
        const themeSignature = THEME_COLOR_ROLES.map(role => this.plugin.displayOptions.themePalette.get(role)).join('|');
        if (this.themeSignature !== themeSignature) {
            this.themeSignature = themeSignature;
            this.plugin.volumeHistoryDirty = true;
        }
        const options = this.plugin.displayOptions;
        options.orientChordText = this.flipX || this.flipY ? orientChordText : null;
        this.state.sync(item, () => this.update(item, time, cssWidth));
        this.spatialPalette = usesSpatialGradient(item) ? item.palette : null;
        this.paletteTime = time;
        this.palettePending = false;
        const separate = Boolean(this.spatialPalette) || item.effects.some(isLayerEffect);
        if (options.separateAnnotations !== separate) this.plugin.volumeHistoryDirty = true;
        options.separateAnnotations = separate;
        if (this.type === 'oscilloscope') {
            this.update(item, time, cssWidth);
            const snapshot = this.plugin.scopeSnapshot;
            const end = snapshot?.rolling ? this.plugin.scopeDisplayEnd(time * 1000) : 0;
            const key = JSON.stringify([item.params, item.palette, this.phase, this.flipX, this.flipY,
                cssWidth, this.plugin.canvas.width, this.plugin.canvas.height, themeSignature, separate]);
            if (this.scopeFrame?.key === key && this.scopeFrame.snapshot === snapshot && this.scopeFrame.end === end) return false;
            this.scopeFrame = { key, snapshot, end };
        }
        this.signalCanvas = null;
        this.underlayCanvas = null;
        this.overflowLevelValues = [];
        this.capturedUnderlay = false;
        if (separate) {
            this.signalLayer ||= document.createElement('canvas');
            if (this.signalLayer.width !== this.plugin.canvas.width) this.signalLayer.width = this.plugin.canvas.width;
            if (this.signalLayer.height !== this.plugin.canvas.height) this.signalLayer.height = this.plugin.canvas.height;
            this.signalLayer.getContext('2d').clearRect(0, 0, this.signalLayer.width, this.signalLayer.height);
            this.signalCanvas = this.signalLayer;
            if (this.type === 'spectrum' || this.type === 'stereo' || this.type === 'chroma' || this.type === 'oscilloscope' || this.type === 'phase' || this.type === 'analog-meter' ||
                this.type === 'guitar' || this.type === 'live-staff' || this.type === 'tuning-meter') {
                this.underlayLayer ||= document.createElement('canvas');
                if (this.underlayLayer.width !== this.plugin.canvas.width) this.underlayLayer.width = this.plugin.canvas.width;
                if (this.underlayLayer.height !== this.plugin.canvas.height) this.underlayLayer.height = this.plugin.canvas.height;
                this.underlayLayer.getContext('2d').clearRect(0, 0, this.underlayLayer.width, this.underlayLayer.height);
                this.underlayCanvas = this.underlayLayer;
            }
        }
        const context = this.plugin.ctx;
        context.save();
        context.translate(this.flipX ? this.plugin.canvas.width : 0, this.flipY ? this.plugin.canvas.height : 0);
        context.scale(this.flipX ? -1 : 1, this.flipY ? -1 : 1);
        const plugin = this.plugin;
        let measurements = null;
        try {
            if (this.type !== 'oscilloscope') this.update(item, time, cssWidth);
            const dt = this.lastTime === undefined || time < this.lastTime ? 0 : time - this.lastTime;
            this.lastTime = time;
            if (this.type === 'spectrum') this.stepSpectrum(item, dt);
            else if (this.type === 'chroma') this.stepChroma(item.params.cf, dt);
            else if (this.type === 'stereo' && item.params.pk && plugin.currentMeasurements) {
                measurements = plugin.currentMeasurements;
                plugin.currentMeasurements = { ...measurements,
                    peakBuffer: this.stepStereo(measurements.peakBuffer, item.params, dt) };
            }
            plugin[this.drawMethod](time * 1000);
        } finally {
            if (measurements) plugin.currentMeasurements = measurements;
            context.restore();
        }
        this.flushPalette();
        return true;
    }

    // Replace the DSP's fixed 20 dB/s peak decay with the item's smoothing and ballistics.
    stepSpectrum(item, dt) {
        const plugin = this.plugin, params = item.params;
        // Telemetry, point-count and scale changes assign fresh arrays; our own output stays assigned otherwise.
        if (plugin.spectrum !== this.ballistics?.cur) this.rawSpectrum = plugin.spectrum;
        const raw = this.rawSpectrum;
        const key = `${raw.length}|${params.sc}|${item.channel}`;
        if (this.ballisticsKey !== key) {
            this.ballisticsKey = key;
            this.ballistics = createBallistics(raw.length, true);
        }
        const snapshot = plugin.dspSpectrumSnapshot;
        const hqRange = snapshot?.highQuality ? { start: snapshot.firstValidIndex,
            end: snapshot.firstValidIndex + snapshot.validCellCount } : null;
        stepBallistics(this.ballistics, this.smoothSpectrum(raw, params.sm, hqRange), dt, params.cf, params.ph, params.pf);
        plugin.spectrum = this.ballistics.cur;
        plugin.peaks = this.ballistics.peak;
        plugin.peakDecayPaused = true;
        plugin.peakDecayFrozenElapsed = 0;
    }

    // Hold and slow the DSP's peak envelope, which already falls 20 dB/s between telemetry frames.
    stepStereo(envelope, params, dt) {
        if (envelope !== this.stereoEnvelope) {
            this.stereoEnvelope = envelope;
            if (this.stereoRaw?.length !== envelope.length) {
                this.stereoRaw = new Float64Array(envelope.length);
                this.stereoPeaks = new Float32Array(envelope.length);
                this.ballistics = createBallistics(envelope.length, true);
            }
            for (let i = 0; i < envelope.length; i++) this.stereoRaw[i] = envelope[i] > 0 ? 20 * Math.log10(envelope[i]) : -Infinity;
        }
        stepBallistics(this.ballistics, this.stereoRaw, dt, 0, params.ph, params.pf);
        const peak = this.ballistics.peak;
        for (let i = 0; i < peak.length; i++) this.stereoPeaks[i] = 10 ** (peak[i] / 20);
        return this.stereoPeaks;
    }

    // Release the chroma cell levels; updateDisplay() assigns a fresh cell array per frame.
    stepChroma(fallTime, dt) {
        const cells = this.plugin.display;
        if (!cells?.length) return;
        if (cells !== this.chromaCells) {
            this.chromaCells = cells;
            if (this.rawChroma?.length !== cells.length) {
                this.rawChroma = new Float64Array(cells.length);
                this.ballistics = createBallistics(cells.length, false);
            }
            for (let i = 0; i < cells.length; i++) this.rawChroma[i] = cells[i].level;
        }
        stepBallistics(this.ballistics, this.rawChroma, dt, fallTime);
        for (let i = 0; i < cells.length; i++) cells[i].level = this.ballistics.cur[i];
    }

    drawSignal(context, draw, clip, layer = this.signalCanvas) {
        if (!layer) { draw(context); return; }
        if (this.type !== 'analog-meter' && this.underlayCanvas && !this.capturedUnderlay) {
            // Preserve the native order: these grid lines and labels precede
            // the first signal, while subsequent labels stay in the foreground.
            this.underlayCanvas.getContext('2d').drawImage(this.plugin.canvas, 0, 0);
            context.save();
            context.resetTransform();
            context.clearRect(0, 0, this.plugin.canvas.width, this.plugin.canvas.height);
            context.restore();
            this.capturedUnderlay = true;
        }
        const recolor = this.spatialPalette && layer === this.signalCanvas && clip?.palette !== false;
        let paintLayer = layer;
        if (recolor) {
            this.paletteLayer ||= document.createElement('canvas');
            paintLayer = this.paletteLayer;
            if (paintLayer.width !== layer.width) paintLayer.width = layer.width;
            if (paintLayer.height !== layer.height) paintLayer.height = layer.height;
            if (!this.palettePending) paintLayer.getContext('2d').clearRect(0, 0, paintLayer.width, paintLayer.height);
            this.palettePending = true;
        } else if (layer === this.signalCanvas) this.flushPalette();
        const target = paintLayer.getContext('2d');
        target.save();
        target.setTransform(context.getTransform());
        // Only these native drawing blocks move to the signal layer. Their
        // calculations and history updates still run once, in the original order.
        for (const property of ['fillStyle', 'strokeStyle', 'lineWidth', 'lineCap', 'lineJoin',
            'miterLimit', 'globalAlpha', 'globalCompositeOperation', 'imageSmoothingEnabled']) target[property] = context[property];
        if (clip?.width !== undefined) { target.beginPath(); target.rect(0, 0, clip.width, clip.height); target.clip(); }
        try { draw(target); }
        finally { target.restore(); }
    }

    // Batch palette-colored signals, flushing before custom colors or decorated text
    // to retain their native paint order without recoloring their outlines and shadows.
    flushPalette() {
        if (!this.palettePending) return;
        const canvas = this.paletteLayer, target = canvas.getContext('2d');
        const width = canvas.width, height = canvas.height;
        target.save();
        target.translate(this.flipX ? width : 0, this.flipY ? height : 0);
        target.scale(this.flipX ? -1 : 1, this.flipY ? -1 : 1);
        // Frequency rises upward in these plots; Horizontal Notes rotates that axis rightward.
        const vertical = this.type === 'spectrogram' || this.type === 'phase' || this.type === 'chroma' ||
            (this.type === 'notes' && this.params.ly !== 'Horizontal');
        target.globalCompositeOperation = 'source-in';
        target.fillStyle = paletteGradient(target, this.spatialPalette, width, this.paletteTime, vertical, height);
        target.fillRect(0, 0, width, height);
        target.restore();
        this.signalCanvas.getContext('2d').drawImage(canvas, 0, 0);
        this.palettePending = false;
    }

    drawKeyboard(context, draw, { horizontal, width, height, rollWidth, boundary }) {
        // The native horizontal layout rotates the keyboard, swapping its canvas axes.
        // Keys are mirrored back in place across their depth; boundary marks stay
        // on the boundary so they still face the roll.
        const flipWidth = !boundary && (horizontal ? this.flipY : this.flipX);
        const flipHeight = horizontal ? this.flipX : this.flipY;
        if (!flipWidth && !flipHeight) { draw(); return; }
        context.save();
        context.translate(flipWidth ? width + rollWidth : 0, flipHeight ? height : 0);
        context.scale(flipWidth ? -1 : 1, flipHeight ? -1 : 1);
        this.drawingKeyboard = true;
        try { draw(); }
        finally { this.drawingKeyboard = false; context.restore(); }
    }

    drawLevelValue(context, text, x, y, fixedWidth) {
        const metrics = context.measureText(text);
        const width = metrics.width;
        const left = fixedWidth ?? metrics.actualBoundingBoxLeft ?? (context.textAlign === 'right' ? width : width / 2);
        const right = fixedWidth === undefined ? metrics.actualBoundingBoxRight ?? (context.textAlign === 'right' ? 0 : width / 2) : 0;
        const ascent = metrics.actualBoundingBoxAscent ?? 0;
        const descent = metrics.actualBoundingBoxDescent ?? 0;
        const centerX = (right - left) / 2;
        const centerY = (descent - ascent) / 2;
        const transform = context.getTransform?.();
        const matrix = Number.isFinite(transform?.a) ? transform : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
        const originX = matrix.a * (x + centerX) + matrix.c * (y + centerY) + matrix.e - centerX;
        const originY = matrix.b * (x + centerX) + matrix.d * (y + centerY) + matrix.f - centerY;
        // The value sits over the palette-colored bar or, beyond the item, over the scene.
        const outline = { strokeStyle: this.plugin.displayOptions.themePalette.get('graph-bg-deep'),
            lineWidth: 2 * this.plugin.graphDpr, lineJoin: 'round' };
        if (originX - left >= 0 && originX + right <= this.plugin.canvas.width) {
            context.save();
            Object.assign(context, outline);
            const centerOffset = fixedWidth === undefined ? undefined : -fixedWidth / 2;
            this.drawText('strokeText', text, x, y, centerOffset);
            context.restore();
            this.drawText('fillText', text, x, y, centerOffset);
            return;
        }
        this.overflowLevelValues.push({ text, x: originX, y: originY, font: context.font, ...outline,
            fillStyle: context.fillStyle, textAlign: context.textAlign, textBaseline: context.textBaseline });
    }

    drawText(method, text, x, y, centerOffset) {
        const context = this.plugin.ctx;
        const uprightSpectrum = this.type === 'spectrum' && this.params.orientation === 'vertical';
        if (this.drawingKeyboard || (!this.flipX && !this.flipY && !uprightSpectrum)) {
            context[method](text, x, y);
            return;
        }
        const matrix = context.getTransform();
        const metrics = context.measureText(text);
        const centerX = centerOffset ?? (metrics.actualBoundingBoxRight - metrics.actualBoundingBoxLeft) / 2;
        const centerY = (metrics.actualBoundingBoxDescent - metrics.actualBoundingBoxAscent) / 2;
        const sx = this.flipX ? -1 : 1, sy = this.flipY ? -1 : 1;
        // Reflect the label's position and alignment box, while preserving its
        // original glyph orientation (including the native rotated axis titles).
        const a = matrix.a * sx, b = matrix.b * sy;
        const c = matrix.c * sx, d = matrix.d * sy;
        const px = matrix.a * (x + centerX) + matrix.c * (y + centerY) + matrix.e;
        const py = matrix.b * (x + centerX) + matrix.d * (y + centerY) + matrix.f;
        context.save();
        if (uprightSpectrum) {
            // Frequency is the vertical axis; keep its title readable along that axis.
            const frequencyTitle = text === 'Frequency (Hz)';
            const ta = frequencyTitle ? 0 : 1, tb = frequencyTitle ? -1 : 0;
            const tc = frequencyTitle ? 1 : 0, td = frequencyTitle ? 0 : 1;
            context.setTransform(ta, tb, tc, td, px - ta * centerX - tc * centerY,
                py - tb * centerX - td * centerY);
        } else context.setTransform(a, b, c, d, px - a * centerX - c * centerY, py - b * centerX - d * centerY);
        context[method](text, 0, 0);
        context.restore();
    }

    dispose() { this.state.dispose(); }
}
