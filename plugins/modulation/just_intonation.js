const JUST_INTONATION_BYPASS_REASONS = Object.freeze({
    unsupportedSampleRate: 'This sample rate is not supported.',
    unsupportedChannelMode: 'This channel setting is not supported.',
    wasmUnavailable: 'High-quality audio processing is unavailable.',
    rolloutDisabled: 'High-quality audio processing is disabled.',
    runtimeFallback: 'Audio processing was interrupted.',
    engineStopped: 'Audio processing has stopped.'
});

class JustIntonationPlugin extends KeyModePlugin {
    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([48000, 96000]),
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    constructor() {
        super('Just Intonation', 'Adjusts the pitch of notes toward just intonation for the detected or selected key',
            'md', 'Mode');
    }

    _executionStatusText(reason) {
        const explanation = Object.hasOwn(JUST_INTONATION_BYPASS_REASONS, reason)
            ? JUST_INTONATION_BYPASS_REASONS[reason] : 'Audio processing is unavailable.';
        return `${explanation} ${this.name} is bypassed. Audio remains unchanged.`;
    }

    createUI() {
        const container = super.createUI();
        container.className += ' just-intonation-plugin-ui';
        return container;
    }
}

window.JustIntonationPlugin = JustIntonationPlugin;
