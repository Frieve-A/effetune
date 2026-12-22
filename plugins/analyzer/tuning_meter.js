const TUNING_METER_FRAME_TYPE = 39;
const TUNING_METER_TELEMETRY_VERSION = 1;
const TUNING_METER_BINS = 100;
const TUNING_METER_HEADER_BYTES = 36;
const TUNING_METER_PAYLOAD_BYTES = TUNING_METER_HEADER_BYTES + 4 * TUNING_METER_BINS;
const TUNING_METER_HALF_RANGE_CENTS = 50;
const TUNING_METER_DEFAULTS = Object.freeze({ rf: 440, av: 10 });

// Rounds before choosing the sign so that a tiny negative offset never reads -0.0.
function formatTuningMeterCents(cents) {
    const rounded = Math.round(cents * 10) / 10;
    return `${rounded < 0 ? '' : '+'}${rounded.toFixed(1)}`;
}

class TuningMeterPlugin extends PluginBase {
    static executionCapabilities = Object.freeze({ requiresWasm: true });

    constructor() {
        super('Tuning Meter', 'Reference pitch of mixed music');
        this.initializeDisplayState();
        this._dspTelemetryHub = null;
        this._dspTelemetryTapId = null;
        this._dspTelemetryUnsubscribe = null;
        this._boundTelemetry = frame => this.handleTelemetry(frame);
        this.observer = null;
        this.resizeGraphDisposer = null;
        this.isVisible = false;
        this.animationFrameId = null;
        this.registerProcessor('return data;');
    }

    // Shared with the Visualizer item, which draws without a pipeline plugin.
    initializeDisplayState() {
        Object.assign(this, TUNING_METER_DEFAULTS);
        this.snapshot = null;
        this.stream = null;
        this.canvas = null;
        this.ctx = null;
        this.graphDpr = 1;
    }

    initializeDisplayCanvas(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d', { alpha: this.displayOptions?.transparent === true });
    }

    reset() {
        this.setParameters(TUNING_METER_DEFAULTS);
        this.syncUIControls?.();
    }

    getParameters() {
        this.ensureDspTelemetrySubscription();
        return { type: this.constructor.name, enabled: this.enabled, rf: this.rf, av: this.av };
    }

    setParameters(params = {}) {
        if (params.enabled !== undefined) this.enabled = params.enabled !== false;
        if (params.rf !== undefined) this.rf = this.parseFiniteNumber(params.rf, 400, 480, this.rf);
        if (params.av !== undefined) this.av = this.parseFiniteNumber(params.av, 2, 60, this.av);
        this.updateParameters();
        if (!this.displayOptions?.deferDraw) this.drawGraph();
    }

    _setupMessageHandler() {
        const previousWorkletNode = this._messageHandlerWorkletNode;
        super._setupMessageHandler();
        if (this._messageHandlerWorkletNode !== previousWorkletNode) this.snapshot = null;
        this.ensureDspTelemetrySubscription();
    }

    onMessage(message) {
        this.ensureDspTelemetrySubscription();
        super.onMessage(message);
    }

    ensureDspTelemetrySubscription() {
        const hub = window.dspTelemetryHub;
        const tapId = this.id;
        const validTapId = Number.isInteger(tapId) && tapId >= 0 && tapId <= 0xffffffff;
        const validHub = hub && typeof hub.subscribe === 'function';
        if (!validTapId || !validHub) {
            if (this._dspTelemetryUnsubscribe &&
                (hub !== this._dspTelemetryHub || tapId !== this._dspTelemetryTapId)) {
                this.disposeDspTelemetrySubscription();
            }
            return false;
        }
        if (this._dspTelemetryUnsubscribe && hub === this._dspTelemetryHub &&
            tapId === this._dspTelemetryTapId) {
            return true;
        }
        this.disposeDspTelemetrySubscription();
        try {
            const unsubscribe = hub.subscribe(tapId, TUNING_METER_FRAME_TYPE, this._boundTelemetry);
            if (typeof unsubscribe !== 'function') {
                hub.unsubscribe?.(tapId, TUNING_METER_FRAME_TYPE, this._boundTelemetry);
                return false;
            }
            this._dspTelemetryHub = hub;
            this._dspTelemetryTapId = tapId;
            this._dspTelemetryUnsubscribe = unsubscribe;
            return true;
        } catch (error) {
            return false;
        }
    }

    disposeDspTelemetrySubscription() {
        const unsubscribe = this._dspTelemetryUnsubscribe;
        this._dspTelemetryHub = null;
        this._dspTelemetryTapId = null;
        this._dspTelemetryUnsubscribe = null;
        if (!unsubscribe) return;
        try {
            unsubscribe();
        } catch (error) {
            // Ignore stale telemetry subscription cleanup failures.
        }
    }

    parseTelemetryFrame(frame) {
        const payload = frame?.payload;
        if (frame?.frameType !== TUNING_METER_FRAME_TYPE ||
            frame.formatVersion !== TUNING_METER_TELEMETRY_VERSION ||
            typeof payload?.getFloat32 !== 'function' ||
            payload.byteLength !== TUNING_METER_PAYLOAD_BYTES ||
            payload.getUint16(34, true) !== TUNING_METER_BINS) return null;
        const flags = payload.getUint16(32, true);
        const snapshot = {
            frameIndex: payload.getUint32(12, true),
            generation: payload.getUint32(16, true),
            a4Hz: payload.getFloat32(20, true),
            cents: payload.getFloat32(24, true),
            confidence: payload.getFloat32(28, true),
            valid: (flags & 1) === 1,
            distribution: new Float32Array(TUNING_METER_BINS)
        };
        if (flags > 1 || snapshot.generation === 0 || !Number.isFinite(snapshot.a4Hz) ||
            !Number.isFinite(snapshot.cents) ||
            !(snapshot.confidence >= 0 && snapshot.confidence <= 1) ||
            (snapshot.valid && !(snapshot.a4Hz > 0))) return null;
        for (let bin = 0; bin < TUNING_METER_BINS; bin++) {
            const level = payload.getFloat32(TUNING_METER_HEADER_BYTES + 4 * bin, true);
            if (!(level >= 0 && level <= 1)) return null;
            snapshot.distribution[bin] = level;
        }
        return snapshot;
    }

    handleTelemetry(frame, producer = this._dspTelemetryHub?.port ?? null) {
        if (!this.enabled || !this._sectionEnabled) return;
        const snapshot = this.parseTelemetryFrame(frame);
        if (!snapshot) return;
        // Every frame carries the whole reading, so only late frames of one stream are dropped.
        // A Visualizer source that restarts its frame counters gets a new identity on the same port.
        const stream = frame.source ?? producer;
        const current = this.snapshot;
        if (current && stream === this.stream && snapshot.generation === current.generation &&
            ((snapshot.frameIndex - current.frameIndex) | 0) <= 0) return;
        this.stream = stream;
        this.snapshot = snapshot;
    }

    createUI() {
        this.stopAnimation();
        this.observer?.disconnect();
        this.resizeGraphDisposer?.();
        this.ensureDspTelemetrySubscription();
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui';
        // Two columns on desktop, one on mobile (css/effetune.css and css/effetune-mobile.css).
        const parameters = document.createElement('div');
        parameters.className = 'analyzer-parameters';
        parameters.appendChild(this.createParameterControl(
            'Reference A4', 400, 480, 1, this.rf,
            value => this.setParameters({ rf: value }), 'Hz', 'rf'
        ));
        parameters.appendChild(this.createParameterControl(
            'Averaging Time', 2, 60, 1, this.av,
            value => this.setParameters({ av: value }), 's', 'av'
        ));
        container.appendChild(parameters);
        const graph = this.createResponsiveGraph({
            className: 'local-audio-only',
            maxWidth: 1024,
            aspectRatio: '4 / 1',
            mobileAspectRatio: '2 / 1',
            onResize: ({ canvas, dpr }) => {
                this.initializeDisplayCanvas(canvas);
                this.graphDpr = dpr;
                this.drawGraph();
            }
        });
        this.initializeDisplayCanvas(graph.canvas);
        this.resizeGraphDisposer = graph.dispose;
        this.canvas.setAttribute('aria-label', 'Distribution of the detected A4 frequency');
        container.appendChild(graph.container);
        if (typeof IntersectionObserver === 'function') {
            this.observer = new IntersectionObserver(this.handleIntersect.bind(this));
            this.observer.observe(this.canvas);
        } else {
            this.drawGraph();
        }
        this._graphReadout = window.GraphReadout?.attach({
            mount: graph.container,
            surface: this.canvas,
            read: x => this._readLevel(x),
            avoid: () => (this._readoutFrame?.label ? [this._readoutFrame.label] : []),
            crosshair: 'x'
        });
        return container;
    }

    handleIntersect(entries) {
        entries.forEach(entry => {
            this.isVisible = entry.isIntersecting;
            if (this.isVisible) {
                if (this.canRunAnimation()) this.startAnimation();
                else this.renderPowerUiOnce(() => this.drawGraph());
            } else {
                this.stopAnimation();
            }
        });
    }

    startAnimation() {
        if (this.animationFrameId !== null || !this.enabled || !this._sectionEnabled) return;
        const animate = () => {
            if (!this.isVisible) {
                this.stopAnimation();
                return;
            }
            this.drawGraph();
            this.animationFrameId = this.requestPowerAnimationFrame(animate, 'analyzer');
        };
        animate();
    }

    stopAnimation() {
        if (this.animationFrameId === null) return;
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.animationFrameId);
        this.animationFrameId = null;
    }

    // Level at a distance from Reference A4; the bins are cents above the A4 = 440 Hz semitone grid.
    levelAt(cents) {
        const distribution = this.snapshot?.distribution;
        if (!distribution) return NaN;
        const place = cents + 1200 * Math.log2(this.rf / 440);
        const lower = Math.floor(place);
        const wrap = bin => ((bin % TUNING_METER_BINS) + TUNING_METER_BINS) % TUNING_METER_BINS;
        const first = distribution[wrap(lower)];
        return first + (distribution[wrap(lower + 1)] - first) * (place - lower);
    }

    drawGraph() {
        const { canvas, ctx } = this;
        this._readoutFrame = null;
        if (!canvas || !ctx || !(canvas.width > 0 && canvas.height > 0)) {
            this._graphReadout?.refresh();
            return;
        }
        const { width, height } = canvas;
        const options = this.displayOptions;
        const theme = role => (options?.themePalette ?? window.ThemePalette)?.get(role) ?? '';
        const dpr = this.graphDpr || 1;
        const narrow = width / dpr < 500;
        const background = theme('graph-bg-deep');
        if (options?.transparent) ctx.clearRect(0, 0, width, height);
        else {
            ctx.fillStyle = background;
            ctx.fillRect(0, 0, width, height);
        }
        const centsToX = cents => (cents / (2 * TUNING_METER_HALF_RANGE_CENTS) + 0.5) * width;
        const hzToX = hz => centsToX(1200 * Math.log2(hz / this.rf));
        const levelToY = level => height * (1 - level);
        const edgeRatio = 2 ** (TUNING_METER_HALF_RANGE_CENTS / 1200);
        const hzTicks = [];
        for (let hz = Math.ceil(this.rf / edgeRatio / 5) * 5; hz < this.rf * edgeRatio; hz += 5) hzTicks.push(hz);
        // The top edge is 100 %.
        const levelTicks = [25, 50, 75];

        if (options?.showAxes !== false) {
            ctx.lineWidth = dpr;
            ctx.strokeStyle = theme('graph-grid-subtle');
            ctx.beginPath();
            for (const hz of hzTicks) {
                ctx.moveTo(hzToX(hz), 0);
                ctx.lineTo(hzToX(hz), height);
            }
            for (const level of levelTicks) {
                ctx.moveTo(0, levelToY(level / 100));
                ctx.lineTo(width, levelToY(level / 100));
            }
            ctx.stroke();
            ctx.strokeStyle = theme('graph-grid-strong');
            ctx.beginPath();
            ctx.moveTo(width / 2, 0);
            ctx.lineTo(width / 2, height);
            ctx.stroke();
        }

        const snapshot = this.snapshot;
        const drawSignal = context => {
            if (!snapshot) return;
            const style = options?.traceStyle?.(context, width, height) ?? theme('graph-trace');
            context.fillStyle = context.strokeStyle = style;
            context.lineWidth = 2 * dpr;
            context.lineJoin = 'round';
            context.beginPath();
            for (let cents = -TUNING_METER_HALF_RANGE_CENTS; cents <= TUNING_METER_HALF_RANGE_CENTS; cents++) {
                const x = centsToX(cents);
                const y = levelToY(this.levelAt(cents));
                if (cents === -TUNING_METER_HALF_RANGE_CENTS) context.moveTo(x, y);
                else context.lineTo(x, y);
            }
            context.stroke();
            context.lineTo(width, height);
            context.lineTo(0, height);
            context.closePath();
            context.globalAlpha = 0.3;
            context.fill();
            context.globalAlpha = 1;
            if (snapshot.valid) {
                const x = hzToX(snapshot.a4Hz);
                context.beginPath();
                context.moveTo(x, 0);
                context.lineTo(x, height);
                context.stroke();
            }
        };
        if (options?.drawSignal) options.drawSignal(ctx, drawSignal);
        else drawSignal(ctx);

        const text = options?.textContext ?? ctx;
        ctx.strokeStyle = background;
        ctx.lineWidth = 2 * dpr;
        ctx.lineJoin = 'round';
        const label = (value, x, y) => {
            // The outline keeps labels legible over the filled curve.
            text.strokeText(value, x, y);
            text.fillText(value, x, y);
        };
        if (options?.showAxisNumbers !== false) {
            const tickSize = (narrow ? 11 : 12) * dpr;
            const tickBottom = height - (narrow ? 26 : 30) * dpr;
            ctx.font = `${tickSize}px Arial`;
            ctx.fillStyle = theme('graph-label');
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            for (const hz of hzTicks) {
                const x = hzToX(hz);
                const half = ctx.measureText(String(hz)).width / 2;
                if (x - half >= 0 && x + half <= width) label(String(hz), x, tickBottom);
            }
            ctx.textAlign = 'right';
            ctx.textBaseline = 'middle';
            for (const level of levelTicks) label(String(level), (narrow ? 44 : 56) * dpr, levelToY(level / 100));
            ctx.font = `${(narrow ? 13 : 14) * dpr}px Arial`;
            ctx.fillStyle = theme('text-primary');
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            label('A4 Frequency (Hz)', width / 2, height - 8 * dpr);
            ctx.save();
            ctx.translate((narrow ? 16 : 20) * dpr, height / 2);
            ctx.rotate(-Math.PI / 2);
            label('Level (%)', 0, 0);
            ctx.restore();
        }

        const reading = options?.showReadout !== false
            ? this._layoutReading(ctx, width, levelToY(0.75), dpr) : null;
        this._readoutFrame = { width, levelToY, label: reading };
        if (reading) {
            ctx.fillStyle = theme('text-primary');
            ctx.textAlign = 'left';
            ctx.textBaseline = 'alphabetic';
            for (const { value, x, font } of reading.parts) {
                ctx.font = font;
                label(value, x, reading.top + reading.height);
            }
        }
        this._graphReadout?.refresh();
    }

    // Lays the numeric reading out on one line in fixed-width slots, so changing digits never move it.
    // It overlays the curve above the 75 % grid line, clear of the level numbers.
    _layoutReading(ctx, width, lowerLine, dpr) {
        const { valid, a4Hz, cents, confidence } = this.snapshot ?? {};
        const slot = (value, length) => (valid ? value : '---').padStart(length);
        const items = [
            { value: `A4 ${slot(valid && a4Hz.toFixed(1), 5)} Hz`, scale: 1 },
            { value: `${slot(valid && formatTuningMeterCents(cents), 5)} cents`, scale: 0.6 },
            { value: `Confidence ${slot(valid && String(Math.round(confidence * 100)), 3)} %`, scale: 0.6 }
        ];
        const padding = 8 * dpr;
        ctx.font = '100px monospace';
        const advance = ctx.measureText('0').width / 100;
        const gap = 1;
        const unitWidth = items.reduce((sum, { value, scale }) => sum + advance * value.length * scale, 0)
            + gap * (items.length - 1);
        const size = Math.max(0, Math.min(24 * dpr, (width - 2 * padding) / unitWidth,
            lowerLine - 2 * padding));
        let x = padding;
        const parts = items.map(({ value, scale }) => {
            const part = { value, x, font: `${size * scale}px monospace` };
            x += (advance * value.length * scale + gap) * size;
            return part;
        });
        // The reading has no descenders, so its height is the digit height: the top margin equals the left one.
        return { left: padding, top: padding, width: unitWidth * size, height: 0.7 * size, parts };
    }

    // Reads the curve at canvas pixel x.
    _readLevel(x) {
        const frame = this._readoutFrame;
        if (!frame) return null;
        const cents = (x / frame.width - 0.5) * 2 * TUNING_METER_HALF_RANGE_CENTS;
        const level = this.levelAt(cents);
        const row = {
            label: 'Level',
            color: 'var(--et-graph-trace)',
            value: window.GraphReadout.format.percent(level)
        };
        if (Number.isFinite(level)) row.y = frame.levelToY(level);
        return {
            cursor: `${(this.rf * 2 ** (cents / 1200)).toFixed(1)} Hz · ${formatTuningMeterCents(cents)} cents`,
            rows: [row]
        };
    }

    cleanup() {
        this.stopAnimation();
        this.disposeDspTelemetrySubscription();
        this.observer?.disconnect();
        this.observer = null;
        this.resizeGraphDisposer?.();
        this.resizeGraphDisposer = null;
        this.canvas = null;
        this.ctx = null;
        super.cleanup();
    }
}

window.TuningMeterPlugin = TuningMeterPlugin;
