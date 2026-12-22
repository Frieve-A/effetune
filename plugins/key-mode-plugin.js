// Shared controls and live input-key display for effects with automatic key detection.
class KeyModePlugin extends PluginBase {
    static KEYS = Object.freeze(['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']);
    static MODES = Object.freeze(['Auto', 'Major', 'Minor']);

    constructor(name, description, modeField, modeLabel, modeOptions = KeyModePlugin.MODES) {
        super(name, description);
        this._modeField = modeField;
        this._modeLabel = modeLabel;
        this._modeOptions = modeOptions;
        this[modeField] = modeOptions[0];
        this.ky = 'C';
        this.executionState = { state: 'pending', reason: null };
        this._latencyMs = null;
        this._detectedKey = null;
        this.registerProcessor('return data;');
    }

    getParameters() {
        const field = this._modeField;
        return { type: this.constructor.name, [field]: this[field], ky: this.ky, enabled: this.enabled };
    }

    _isAutomatic() {
        return this[this._modeField] === 'Auto';
    }

    _isKeySelectable() {
        return !this._isAutomatic();
    }

    setParameters(params) {
        const field = this._modeField;
        this[field] = this.isAllowedEnum(params[field], this._modeOptions, this[field]);
        this.ky = this.isAllowedEnum(params.ky, KeyModePlugin.KEYS, this.ky);
        if (params.enabled !== undefined) this.enabled = params.enabled !== false;
        this.syncUIControls();
        this.updateParameters();
    }

    onMessage(message) {
        if (message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this.executionState = { state: message.state, reason: message.reason || null };
        if (message.state !== 'active') {
            this._latencyMs = null;
            this._detectedKey = null;
        }
        this._subscribeKeyStatus();
        this._renderStatusMessage();
    }

    _subscribeKeyStatus() {
        const hub = window.dspTelemetryHub;
        if (!this._status || !this.audioHostActive || !hub || !Number.isInteger(this.id)) return;
        if (this._hub === hub && this._tapId === this.id) return;
        this._unsubscribe?.();
        this._hub = hub;
        this._tapId = this.id;
        // TAP_KEY_STATUS v1 contains host Hz, delay in samples and the input key.
        this._unsubscribe = hub.subscribe(this.id, 36, ({ formatVersion, payload }) => {
            if (formatVersion !== 1 || payload.byteLength !== 12 || this.executionState.state === 'bypassed') return;
            const rate = payload.getUint32(0, true);
            if (!rate) return;
            const latency = payload.getUint32(4, true) * 1000 / rate;
            const key = payload.getUint32(8, true);
            const detected = this.enabled && this._isAutomatic() && key < 24 ? key : null;
            if (latency === this._latencyMs && detected === this._detectedKey) return;
            this._latencyMs = latency;
            this._detectedKey = detected;
            this._renderStatusMessage();
        });
    }

    _renderStatusMessage() {
        if (!this._status) return;
        const { state, reason } = this.executionState;
        // The pipeline can already have a latency plan when the UI opens during silence.
        const manager = window.audioManager;
        const tap = manager?.dspLatencyTaps?.[this.id];
        const rate = manager?.audioContext?.sampleRate;
        const ms = this._latencyMs ?? (rate && tap?.input > tap?.output ? (tap.input - tap.output) * 1000 / rate : null);
        const latency = ms === null ? '—' : `${ms.toFixed(1)} ms`;
        let text = `Latency: ${latency}`;
        if (state === 'bypassed') {
            text = this._executionStatusText(reason);
        } else if (this._isAutomatic()) {
            const key = this._detectedKey;
            const name = key === null ? '—' : `${KeyModePlugin.KEYS[key % 12]} ${key < 12 ? 'Major' : 'Minor'}`;
            text += ` · Key: ${name}`;
        }
        this._status.hidden = !text;
        if (this._status.textContent !== text) this._status.textContent = text;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui';
        const field = this._modeField;
        const createModeControl = this._modeOptions.length > 3 ? this.createSelectControl : this.createRadioGroup;
        container.appendChild(createModeControl.call(this, this._modeLabel, this._modeOptions, this[field],
            value => this.setParameters({ [field]: value }), field));
        const key = this.createRadioGroup('Key', KeyModePlugin.KEYS, this.ky,
            value => this.setParameters({ ky: value }), 'ky');
        container.appendChild(key);
        this._status = document.createElement('div');
        this._status.className = 'plugin-execution-status key-mode-status';
        this._status.setAttribute('role', 'status');
        this._status.setAttribute('aria-live', 'polite');
        container.appendChild(this._status);

        const keyRadios = key.querySelectorAll('input');
        const refresh = () => {
            const automatic = this._isAutomatic();
            for (const radio of keyRadios) radio.disabled = !this._isKeySelectable();
            if (!automatic || !this.enabled) this._detectedKey = null;
            this._renderStatusMessage();
        };
        this.registerUIRefresh(refresh);
        this._subscribeKeyStatus();
        refresh();
        return container;
    }

    cleanup() {
        this._unsubscribe?.();
        this._hub = null;
        this._status = null;
        super.cleanup();
    }
}

window.KeyModePlugin = KeyModePlugin;
