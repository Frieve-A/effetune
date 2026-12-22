class F0SaturationPlugin extends PluginBase {
    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]),
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    constructor() {
        super('F0 Saturation', 'Saturates estimated notes separately to reduce intermodulation in chords');
        this.dr = 2;
        this.bs = 0;
        this.mx = 50;
        this._bypassReason = null;
        this._latencyMs = undefined;
        this.registerProcessor('return data;');
    }

    getParameters() {
        return { ...super.getParameters(), dr: this.dr, bs: this.bs, mx: this.mx };
    }

    setSerializedParameters(params) {
        super.setSerializedParameters({ dr: 2, bs: 0, mx: 50, ...params });
    }

    _setValidatedParameters(params) {
        super._setValidatedParameters(params);
        if (params.dr !== undefined) this.dr = this.parseFiniteNumber(params.dr, 1, 64, this.dr);
        if (params.bs !== undefined) this.bs = this.parseFiniteNumber(params.bs, -0.3, 0.3, this.bs);
        if (params.mx !== undefined) this.mx = this.parseFiniteNumber(params.mx, 0, 100, this.mx);
        this.syncUIControls();
        this.updateParameters();
    }

    onMessage(message) {
        if (message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this._bypassReason = message.state === 'bypassed' ? message.reason || 'unknown' : null;
        const rate = message.sampleRate;
        this._latencyMs = null;
        if (message.state === 'active' && F0SaturationPlugin.executionCapabilities.supportedSampleRates.includes(rate)) {
            // The fixed delay includes analysis and each resampling stage.
            const baseRate = rate % 48000 === 0 ? 48000 : 44100;
            const factor = rate / baseRate;
            const samples = (baseRate === 48000 ? 10526 : 9925) * factor + 126 * (factor - 1);
            this._latencyMs = samples * 1000 / rate;
        }
        this._renderStatusMessage();
    }

    _executionStatusText() {
        if (!this._bypassReason) return '';
        if (this._bypassReason === 'unsupportedSampleRate') {
            return 'F0 Saturation is bypassed at this sample rate. Use 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz.';
        }
        if (this._bypassReason === 'unsupportedChannelMode') {
            return 'F0 Saturation is bypassed with this channel selection. Select a stereo pair or use mono output.';
        }
        return 'F0 Saturation is unavailable. Audio passes through unchanged.';
    }

    _renderStatusMessage() {
        if (!this._status) return;
        const manager = window.audioManager;
        const tap = manager?.dspLatencyTaps?.[this.id];
        const rate = manager?.audioContext?.sampleRate;
        // An existing plan can supply latency before the first execution status arrives.
        const ms = this._latencyMs === undefined
            ? (rate && tap?.input > tap?.output ? (tap.input - tap.output) * 1000 / rate : null)
            : this._latencyMs;
        const message = this._bypassReason ? this._executionStatusText() : `Latency: ${ms === null ? '—' : ms.toFixed(1) + ' ms'}`;
        if (this._status.textContent !== message) this._status.textContent = message;
        this._status.hidden = !message;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui f0-saturation-plugin-ui';
        container.appendChild(this.createParameterControl(
            'Drive', 1, 64, 0.1, this.dr, value => this.setParameters({ dr: value }), 'x', 'dr'));
        container.appendChild(this.createParameterControl(
            'Bias', -0.3, 0.3, 0.01, this.bs, value => this.setParameters({ bs: value }), '', 'bs'));
        container.appendChild(this.createParameterControl(
            'Mix', 0, 100, 1, this.mx, value => this.setParameters({ mx: value }), '%', 'mx'));

        const graph = this.createTransferGraph(() => {
            const { dr, bs, mx } = this;
            // Per-note saturation reference at -20 dBFS RMS.
            const power = 0.01;
            let drive = dr;
            let divisor = drive;
            if (drive > 4) {
                drive /= Math.sqrt(1 + (drive * drive - 16) * power / 25);
                divisor = drive / Math.sqrt(1 + (drive * drive - 16) * power);
            }
            const offset = Math.tanh(drive * bs);
            const mixRatio = mx / 100;
            return input => {
                const wet = (Math.tanh(drive * (input + bs)) - offset) / divisor;
                return input + (wet - input) * mixRatio;
            };
        });
        container.appendChild(graph.container);
        this.registerUIRefresh(graph.redraw);

        this._status = document.createElement('div');
        this._status.className = 'plugin-execution-status f0-saturation-status';
        this._status.setAttribute('role', 'status');
        this._status.setAttribute('aria-live', 'polite');
        container.appendChild(this._status);
        this.registerUIRefresh(() => this._renderStatusMessage());
        this._renderStatusMessage();
        return container;
    }
}

window.F0SaturationPlugin = F0SaturationPlugin;
