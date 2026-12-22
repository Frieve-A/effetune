const SWING_DIVISIONS = Object.freeze([4, 8, 16]);
const SWING_SYSTEM_PRESETS = Object.freeze([
    Object.freeze({ id: 'light-swing', label: 'Light Swing', params: Object.freeze({ ph: 0, am4: 5, am8: 0, am16: 0 }) }),
    Object.freeze({ id: 'double-time', label: 'Double Time', params: Object.freeze({ ph: 0, am4: 0, am8: 9, am16: 0 }) }),
    Object.freeze({ id: 'fine-swing', label: 'Fine Swing', params: Object.freeze({ ph: 0, am4: 0, am8: 0, am16: 6 }) }),
    Object.freeze({ id: 'compound-swing', label: 'Compound Swing', params: Object.freeze({ ph: 0, am4: 7, am8: 4, am16: 2 }) }),
    Object.freeze({ id: 'push-and-pull', label: 'Push and Pull', params: Object.freeze({ ph: 0, am4: 8, am8: -6, am16: 0 }) })
]);

class SwingPlugin extends PluginBase {
    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([44100, 48000, 88200, 96000, 176400, 192000])
    });

    static getSystemPresetGroups() {
        return [{ label: '', presets: SWING_SYSTEM_PRESETS.map(preset => ({ ...preset })) }];
    }

    constructor() {
        super('Swing', 'Adjusts swing strength and timing without changing pitch');
        this.ph = 0;
        this.am4 = 12.5;
        this.am8 = 0;
        this.am16 = 0;
        this.temporalCapability = 'reset-on-resume';
        this._bypassReason = null;
        this._latencyMs = null;
        this.registerProcessor('return data;');
    }

    getParameters() {
        return { type: this.constructor.name, ph: this.ph, am4: this.am4, am8: this.am8, am16: this.am16, enabled: this.enabled };
    }

    getOfflineTailSeconds() {
        // Maximum shift (187.5 ms) plus two half-windows (up to 2880 / 44100 s),
        // rounded up. MIDI export adds the fixed pipeline latency separately.
        return 0.260;
    }

    setParameters(params) {
        if (params.ph !== undefined) this.ph = this.parseFiniteNumber(params.ph, -50, 50, this.ph);
        for (const division of SWING_DIVISIONS) {
            const key = 'am' + division;
            if (params[key] !== undefined) this[key] = this.parseFiniteNumber(params[key], -12.5, 12.5, this[key]);
        }
        if (params.enabled !== undefined) {
            this.enabled = params.enabled !== false;
            this._refreshAnimationState();
        }
        this.syncUIControls();
        this.updateParameters();
    }

    onMessage(message) {
        if (message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this._bypassReason = message.state === 'bypassed' ? message.reason : null;
        if (message.state !== 'active') {
            this._latencyMs = null;
            this._renderCorrection(0);
        }
        this._refreshAnimationState();
        this._renderStatusMessage();
    }

    startAnimation() {
        const hub = window.dspTelemetryHub;
        if (!this._meter || !hub || !Number.isInteger(this.id)) return;
        if (this._hub === hub && this._tapId === this.id) return;
        this.stopAnimation();
        this._hub = hub;
        this._tapId = this.id;
        // TAP_SWING v1: sample rate, latency in samples and signed percent of a beat.
        this._unsubscribe = hub.subscribe(this.id, 37, ({ formatVersion, payload }) => {
            if (this._bypassReason || formatVersion !== 1 || payload.byteLength !== 12) return;
            const rate = payload.getUint32(0, true);
            const percent = payload.getFloat32(8, true);
            if (!rate || !Number.isFinite(percent)) return;
            this._renderCorrection(percent);
            const ms = payload.getUint32(4, true) * 1000 / rate;
            if (ms !== this._latencyMs) {
                this._latencyMs = ms;
                this._renderStatusMessage();
            }
        });
    }

    stopAnimation() {
        this._unsubscribe?.();
        this._unsubscribe = this._hub = null;
        this._renderCorrection(0);
    }

    _renderCorrection(percent) {
        if (!this._meter) return;
        const value = percent.toFixed(2);
        if (this._meter.getAttribute('aria-valuenow') === value) return;
        this._meter.setAttribute('aria-valuenow', value);
        this._meter.style.setProperty('--swing-shift', `${percent * 2}%`);
        const rounded = Number(value);
        this._reading.dataset.sign = rounded < 0 ? '−' : rounded > 0 ? '+' : '';
        this._reading.textContent = Math.abs(rounded).toFixed(2);
    }

    _executionStatusText() {
        if (!this._bypassReason) return '';
        return this._bypassReason === 'unsupportedSampleRate'
            ? 'Swing is bypassed at this sample rate. Try 48 kHz.'
            : 'Swing is unavailable. Audio passes through unchanged.';
    }

    _renderStatusMessage() {
        if (!this._status) return;
        const manager = window.audioManager;
        const tap = manager?.dspLatencyTaps?.[this.id];
        const rate = manager?.audioContext?.sampleRate;
        const ms = this._latencyMs ?? (rate && tap?.input > tap?.output ? (tap.input - tap.output) * 1000 / rate : null);
        this._status.textContent = this._executionStatusText() || `Latency: ${ms === null ? '—' : ms.toFixed(1) + ' ms'}`;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'swing-plugin-ui plugin-parameter-ui';
        this._meter = document.createElement('div');
        this._meter.className = 'swing-meter local-audio-only';
        this._meter.setAttribute('role', 'meter');
        this._meter.setAttribute('aria-label', 'Timing shift (% of beat)');
        this._meter.setAttribute('aria-valuemin', '-25');
        this._meter.setAttribute('aria-valuemax', '25');
        for (let shift = -20; shift <= 20; shift += 5) {
            const tick = document.createElement('span');
            tick.style.left = `${50 + shift * 2}%`;
            tick.textContent = shift > 0 ? '+' + shift : String(shift);
            this._meter.appendChild(tick);
        }
        this._reading = document.createElement('div');
        this._reading.className = 'swing-reading';
        this._meter.appendChild(this._reading);
        this._renderCorrection(0);
        container.appendChild(this._meter);
        container.appendChild(this.createParameterControl(
            'Phase', -50, 50, 0.5, this.ph, value => this.setParameters({ ph: value }), '%', 'ph'));
        for (const division of SWING_DIVISIONS) {
            const key = 'am' + division;
            container.appendChild(this.createParameterControl(
                '1/' + division, -12.5, 12.5, 0.5, this[key],
                value => this.setParameters({ [key]: value }), '%', key));
        }
        this._status = document.createElement('div');
        this._status.className = 'plugin-execution-status swing-status';
        this._status.setAttribute('role', 'status');
        this._renderStatusMessage();
        container.appendChild(this._status);
        this._refreshAnimationState();
        return container;
    }

    cleanup() {
        this.stopAnimation();
        this._meter = this._reading = this._status = null;
        super.cleanup();
    }
}

window.SwingPlugin = SwingPlugin;
