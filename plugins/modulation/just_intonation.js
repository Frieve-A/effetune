const JUST_INTONATION_KEYS = Object.freeze([
    'C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'
]);
const JUST_INTONATION_MODES = Object.freeze(['Major', 'Minor']);
const JUST_INTONATION_BYPASS_REASONS = Object.freeze({
    unsupportedSampleRate: 'This sample rate is not supported.',
    unsupportedChannelMode: 'This channel setting is not supported.',
    wasmUnavailable: 'High-quality audio processing is unavailable.',
    rolloutDisabled: 'High-quality audio processing is disabled.',
    runtimeFallback: 'Audio processing was interrupted.',
    engineStopped: 'Audio processing has stopped.'
});

class JustIntonationPlugin extends PluginBase {
    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([48000, 96000]),
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    constructor() {
        super('Just Intonation', 'Adjusts the pitch of notes toward just intonation for the selected key and mode');
        this.ky = 'C';
        this.md = 'Major';
        this.temporalCapability = 'reset-on-resume';
        this.executionState = { state: 'pending', reason: null };
        this._statusElement = null;
        this.registerProcessor('return data;');
    }

    getTemporalCapability() {
        return 'reset-on-resume';
    }

    getParameters() {
        return { type: this.constructor.name, ky: this.ky, md: this.md, enabled: this.enabled };
    }

    setParameters(params) {
        this.ky = this.isAllowedEnum(params.ky, JUST_INTONATION_KEYS, this.ky);
        this.md = this.isAllowedEnum(params.md, JUST_INTONATION_MODES, this.md);
        if (params.enabled !== undefined) this.enabled = params.enabled !== false;
        this.syncUIControls();
        this.updateParameters();
    }

    onMessage(message) {
        if (message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this.executionState = { state: message.state, reason: message.reason || null };
        this._renderStatusMessage();
    }

    _renderStatusMessage() {
        if (!this._statusElement) return;
        const { state, reason } = this.executionState;
        const explanation = state === 'bypassed' && Object.hasOwn(JUST_INTONATION_BYPASS_REASONS, reason)
            ? JUST_INTONATION_BYPASS_REASONS[reason] : '';
        this._statusElement.textContent = explanation
            ? `${explanation} ${this.name} is bypassed. Audio remains unchanged.` : '';
        this._statusElement.hidden = !explanation;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'just-intonation-plugin-ui plugin-parameter-ui';
        container.appendChild(this.createRadioGroup('Key', JUST_INTONATION_KEYS, this.ky,
            value => this.setParameters({ ky: value }), 'ky'));
        container.appendChild(this.createRadioGroup('Mode', JUST_INTONATION_MODES, this.md,
            value => this.setParameters({ md: value }), 'md'));

        const status = document.createElement('div');
        status.className = 'plugin-execution-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        this._statusElement = status;
        this._renderStatusMessage();
        container.appendChild(status);
        return container;
    }
}

window.JustIntonationPlugin = JustIntonationPlugin;
