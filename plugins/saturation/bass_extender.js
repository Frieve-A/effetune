const BASS_EXTENDER_SAMPLE_RATES = Object.freeze([
    44100, 48000, 88200, 96000, 176400, 192000
]);
const BASS_EXTENDER_PROCESSOR = `
    if (!parameters.enabled) return data;
    const { channelCount, blockSize, sampleRate } = parameters;
    if ((channelCount !== 1 && channelCount !== 2) ||
        (${BASS_EXTENDER_SAMPLE_RATES.map(rate => `sampleRate !== ${rate}`).join(' && ')})) return data;

    function bandpass(frequency, q) {
        const omega = 2 * Math.PI * frequency / sampleRate;
        const alpha = Math.sin(omega) / (2 * q);
        const inverse = 1 / (1 + alpha);
        return { b0: alpha * inverse, a1: -2 * Math.cos(omega) * inverse,
            a2: (1 - alpha) * inverse, z1: 0, z2: 0 };
    }

    function filter(sample, state) {
        const result = state.b0 * sample + state.z1;
        state.z1 = state.z2 - state.a1 * result;
        state.z2 = -state.b0 * sample - state.a2 * result;
        return result;
    }

    function smoothing(value) {
        return { current: value, target: value, step: 0, remaining: 0 };
    }

    function setTarget(state, target, rampFrames) {
        if (state.target === target) return;
        state.target = target;
        state.step = (target - state.current) / rampFrames;
        state.remaining = rampFrames;
    }

    function next(state) {
        if (state.remaining !== 0) {
            state.current = --state.remaining === 0 ? state.target : state.current + state.step;
        }
        return state.current;
    }

    const amount = Math.fround(parameters.am) * 0.01;
    const gain = 10 ** (Math.fround(parameters.og) / 20);
    let state = context.bassExtender;
    if (!state || state.sampleRate !== sampleRate || state.channelCount !== channelCount) {
        const edges = [60, 81.072, 109.545, 148.017, 200];
        const bands = [];
        for (let index = 0; index < edges.length - 1; index++) {
            const lower = edges[index];
            const upper = edges[index + 1];
            const center = Math.sqrt(lower * upper);
            bands.push({
                analysisFirst: bandpass(center, 2), analysisSecond: bandpass(center, 2),
                synthesisFirst: bandpass(center * 0.5, 1), synthesisSecond: bandpass(center * 0.5, 1),
                minimumPeriod: Math.floor(sampleRate / (upper * 1.08)),
                maximumPeriod: Math.ceil(sampleRate / (lower / 1.08)),
                envelope: 0, fade: 0, sign: 1, elapsed: 0, armed: false, haveCrossing: false, qualified: false
            });
        }
        state = context.bassExtender = {
            sampleRate, channelCount, bands, rampFrames: Math.floor(sampleRate * 0.01),
            attack: 1 - Math.exp(-1000 / (3 * sampleRate)),
            release: 1 - Math.exp(-1000 / (35 * sampleRate)),
            fade: 1 - Math.exp(-1000 / (12 * sampleRate)),
            amount: smoothing(amount), gain: smoothing(gain)
        };
    }
    setTarget(state.amount, amount, state.rampFrames);
    setTarget(state.gain, gain, state.rampFrames);

    const { bands, attack, release, fade } = state;
    const stereo = channelCount === 2;
    for (let frame = 0; frame < blockSize; frame++) {
        const left = data[frame];
        const right = stereo ? data[blockSize + frame] : left;
        const input = stereo ? (left + right) * 0.5 : left;
        let wet = 0;
        for (let index = 0; index < bands.length; index++) {
            const band = bands[index];
            const sample = filter(filter(input, band.analysisFirst), band.analysisSecond);
            const magnitude = sample < 0 ? -sample : sample;
            const coefficient = magnitude > band.envelope ? attack : release;
            band.envelope += coefficient * (magnitude - band.envelope);
            const threshold = band.envelope * 0.05 + 1e-7;
            if (band.elapsed <= band.maximumPeriod) band.elapsed++;
            if (band.envelope < 1e-5) {
                band.qualified = false;
                band.haveCrossing = false;
                band.armed = false;
            } else {
                if (band.elapsed > band.maximumPeriod) band.qualified = false;
                if (sample < -threshold) band.armed = true;
                if (band.armed && sample > threshold) {
                    band.qualified = band.haveCrossing && band.elapsed >= band.minimumPeriod &&
                        band.elapsed <= band.maximumPeriod;
                    if (band.qualified) band.sign = -band.sign;
                    band.haveCrossing = true;
                    band.elapsed = 0;
                    band.armed = false;
                }
            }
            band.fade += fade * ((band.qualified ? 1 : 0) - band.fade);
            const divided = sample * band.sign * band.fade;
            wet += filter(filter(divided, band.synthesisFirst), band.synthesisSecond);
        }
        wet *= next(state.amount);
        const output = next(state.gain);
        data[frame] = (left + wet) * output;
        if (stereo) data[blockSize + frame] = (right + wet) * output;
    }
    return data;
`;
const BASS_EXTENDER_BYPASS_REASONS = Object.freeze({
    unsupportedSampleRate: 'This sample rate is not supported.',
    unsupportedChannelMode: 'This channel setting is not supported.',
    engineStopped: 'Audio processing has stopped.'
});
const BASS_EXTENDER_WASM_BYPASS_REASONS = Object.freeze({
    wasmUnavailable: 'WASM audio processing is unavailable.',
    rolloutDisabled: 'DSP processing is disabled.',
    runtimeFallback: 'Audio processing was interrupted.'
});

class BassExtenderPlugin extends PluginBase {
    static executionCapabilities = Object.freeze({
        supportedSampleRates: BASS_EXTENDER_SAMPLE_RATES,
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    constructor() {
        super('Bass Extender',
            'Adds generated low bass to recordings with thin low-frequency content');
        this.am = 25;
        this.og = 0;
        this.temporalCapability = 'reset-on-resume';
        this.executionState = { state: 'pending', reason: null };
        this._statusElement = null;
        this.registerProcessor(BASS_EXTENDER_PROCESSOR);
    }

    getTemporalCapability() {
        return 'reset-on-resume';
    }

    getParameters() {
        return {
            type: this.constructor.name,
            am: this.am,
            og: this.og,
            enabled: this.enabled
        };
    }

    setParameters(params) {
        if (params.am !== undefined) {
            this.am = Math.round(this.parseFiniteNumber(params.am, 0, 100, this.am));
        }
        if (params.og !== undefined) {
            this.og = Math.round(this.parseFiniteNumber(params.og, -24, 0, this.og) * 10) / 10;
        }
        if (params.enabled !== undefined) this.enabled = params.enabled !== false;
        this.updateParameters();
    }

    onMessage(message) {
        if (message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this.executionState = { state: message.state, reason: message.reason || null };
        this._renderStatusMessage();
    }

    _executionStatusText() {
        if (this.executionState.state !== 'bypassed') return '';
        const manager = window.audioManager;
        const wasmOnlyBuild = typeof __EFFECTUNE_WASM_ONLY__ !== 'undefined' && __EFFECTUNE_WASM_ONLY__;
        const nativeHost = manager?.isAndroid || manager?.isElectronNative || manager?.isIOSCoreAudio;
        const code = this.executionState.reason;
        const reason = BASS_EXTENDER_BYPASS_REASONS[code] ??
            (wasmOnlyBuild || nativeHost ? BASS_EXTENDER_WASM_BYPASS_REASONS[code] : null);
        return reason ? `${reason} ${this.name} is bypassed. Audio remains unchanged.` : '';
    }

    _renderStatusMessage() {
        if (!this._statusElement) return;
        const message = this._executionStatusText();
        this._statusElement.textContent = message;
        this._statusElement.hidden = !message;
    }

    _createStatusElement() {
        const status = document.createElement('div');
        status.className = 'plugin-execution-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        this._statusElement = status;
        this._renderStatusMessage();
        return status;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'bass-extender-plugin-ui plugin-parameter-ui';
        container.appendChild(this.createParameterControl(
            'Amount', 0, 100, 1, this.am,
            value => this.setParameters({ am: value }), '%', 'am'));
        container.appendChild(this.createParameterControl(
            'Output', -24, 0, 0.1, this.og,
            value => this.setParameters({ og: value }), 'dB', 'og'));
        container.appendChild(this._createStatusElement());
        return container;
    }
}

window.BassExtenderPlugin = BassExtenderPlugin;
