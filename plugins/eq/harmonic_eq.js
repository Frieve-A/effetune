class HarmonicEQPlugin extends PluginBase {
    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]),
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    static gainLimit = 18;
    static flat = Object.freeze(Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`g${i}`, 0])));

    constructor() {
        super('Harmonic EQ', 'Adjusts the levels of the fundamental and existing harmonics as notes change pitch');
        Object.assign(this, HarmonicEQPlugin.flat);
        this.registerProcessor('return data;');
    }

    getParameters() {
        const params = super.getParameters();
        for (const key of Object.keys(HarmonicEQPlugin.flat)) params[key] = this[key];
        return params;
    }

    setSerializedParameters(params) {
        super.setSerializedParameters({ ...HarmonicEQPlugin.flat, ...params });
    }

    _setValidatedParameters(params) {
        super._setValidatedParameters(params);
        const limit = HarmonicEQPlugin.gainLimit;
        for (const key of Object.keys(HarmonicEQPlugin.flat)) {
            if (params[key] !== undefined) this[key] = this.parseFiniteNumber(params[key], -limit, limit, this[key]);
        }
        this.syncUIControls();
        this.updateParameters();
    }

    onMessage(message) {
        if (message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this._bypassReason = message.state === 'bypassed' ? message.reason : null;
        this._renderStatusMessage();
    }

    _executionStatusText() {
        if (!this._bypassReason) return '';
        if (this._bypassReason === 'unsupportedSampleRate') {
            return 'Harmonic EQ is bypassed at this sample rate. Use 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz.';
        }
        if (this._bypassReason === 'unsupportedChannelMode') {
            return 'Harmonic EQ is bypassed with this channel selection. Select a stereo pair or use mono output.';
        }
        return 'Harmonic EQ is unavailable. Audio passes through unchanged.';
    }

    _renderStatusMessage() {
        if (!this._status) return;
        const message = this._executionStatusText();
        this._status.textContent = message;
        this._status.hidden = !message;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui harmonic-eq-plugin-ui';
        this._status = document.createElement('div');
        this._status.className = 'plugin-execution-status';
        this._status.setAttribute('role', 'status');
        this._renderStatusMessage();
        container.appendChild(this._status);

        const gains = document.createElement('div');
        gains.className = 'harmonic-eq-gains';
        const limit = HarmonicEQPlugin.gainLimit;
        for (const start of [0, 8]) {
            const column = document.createElement('div');
            for (let i = start; i < start + 8; ++i) {
                const key = `g${i}`;
                const label = i === 0 ? 'H1 Fundamental' : `H${i + 1}`;
                column.appendChild(this.createParameterControl(label, -limit, limit, 0.1, this[key],
                    value => this.setParameters({ [key]: value }), 'dB', key));
            }
            gains.appendChild(column);
        }
        container.appendChild(gains);

        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'eq-reset-button';
        reset.textContent = 'Reset All to 0 dB';
        reset.addEventListener('click', () => this.setParameters(HarmonicEQPlugin.flat));
        container.appendChild(reset);
        return container;
    }
}

window.HarmonicEQPlugin = HarmonicEQPlugin;
