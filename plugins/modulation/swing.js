const SWING_DIVISIONS = Object.freeze([4, 8, 16]);
const SWING_SYSTEM_PRESETS = Object.freeze([
    Object.freeze({ id: 'light-swing', label: 'Light Swing', params: Object.freeze({ am4: 5, am8: 0, am16: 0 }) }),
    Object.freeze({ id: 'double-time', label: 'Double Time', params: Object.freeze({ am4: 0, am8: 9, am16: 0 }) }),
    Object.freeze({ id: 'fine-swing', label: 'Fine Swing', params: Object.freeze({ am4: 0, am8: 0, am16: 6 }) }),
    Object.freeze({ id: 'compound-swing', label: 'Compound Swing', params: Object.freeze({ am4: 7, am8: 4, am16: 2 }) }),
    Object.freeze({ id: 'push-and-pull', label: 'Push and Pull', params: Object.freeze({ am4: 8, am8: -6, am16: 0 }) })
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
        super('Swing', 'Moves offbeats earlier or later while preserving pitch');
        this.am4 = 12.5;
        this.am8 = 0;
        this.am16 = 0;
        this.temporalCapability = 'reset-on-resume';
        this._bypassReason = null;
        this.registerProcessor('return data;');
    }

    getParameters() {
        return { type: this.constructor.name, am4: this.am4, am8: this.am8, am16: this.am16, enabled: this.enabled };
    }

    getOfflineTailSeconds() {
        // Maximum shift (187.5 ms) plus two half-windows (up to 2880 / 44100 s),
        // rounded up. MIDI export adds the fixed pipeline latency separately.
        return 0.260;
    }

    setParameters(params) {
        for (const division of SWING_DIVISIONS) {
            const key = 'am' + division;
            if (params[key] !== undefined) this[key] = this.parseFiniteNumber(params[key], -12.5, 12.5, this[key]);
        }
        if (params.enabled !== undefined) this.enabled = params.enabled !== false;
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
        return this._bypassReason === 'unsupportedSampleRate'
            ? 'Swing is bypassed at this sample rate. Try 48 kHz.'
            : 'Swing is unavailable. Audio passes through unchanged.';
    }

    _renderStatusMessage() {
        if (!this._status) return;
        const message = this._executionStatusText();
        this._status.textContent = message;
        this._status.hidden = !message;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'swing-plugin-ui plugin-parameter-ui';
        for (const division of SWING_DIVISIONS) {
            const key = 'am' + division;
            container.appendChild(this.createParameterControl(
                '1/' + division, -12.5, 12.5, 0.5, this[key],
                value => this.setParameters({ [key]: value }), '%', key));
        }
        this._status = document.createElement('div');
        this._status.className = 'plugin-execution-status';
        this._status.setAttribute('role', 'status');
        this._renderStatusMessage();
        container.appendChild(this._status);
        return container;
    }
}

window.SwingPlugin = SwingPlugin;
