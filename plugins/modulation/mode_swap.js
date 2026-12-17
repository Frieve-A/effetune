class ModeSwapPlugin extends KeyModePlugin {
    static MINOR_SCALES = Object.freeze(['Natural', 'Harmonic', 'Melodic']);

    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]),
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    constructor() {
        super('Mode Swap', 'Switches music between major and minor while keeping the same tonic',
            'im', 'Input Mode');
        this.ms = ModeSwapPlugin.MINOR_SCALES[0];
    }

    getParameters() {
        return { ...super.getParameters(), ms: this.ms };
    }

    setParameters(params) {
        this.ms = this.isAllowedEnum(params.ms, ModeSwapPlugin.MINOR_SCALES, this.ms);
        super.setParameters(params);
    }

    setSerializedParameters({ ms = ModeSwapPlugin.MINOR_SCALES[0], ...params }) {
        super.setSerializedParameters({ ...params, ms });
    }

    createUI() {
        const container = super.createUI();
        const minorScale = this.createRadioGroup('Minor Scale', ModeSwapPlugin.MINOR_SCALES, this.ms,
            value => this.setParameters({ ms: value }), 'ms');
        container.insertBefore(minorScale, this._status);
        const scaleRadios = minorScale.querySelectorAll('input');
        const refresh = () => {
            const disabled = this.im === 'Minor';
            for (const radio of scaleRadios) radio.disabled = disabled;
        };
        this.registerUIRefresh(refresh);
        refresh();
        return container;
    }

    _executionStatusText(reason) {
        switch (reason) {
            case 'unsupportedSampleRate':
                return 'Mode Swap is bypassed at this sample rate. Use 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz.';
            case 'unsupportedChannelMode':
                return 'Mode Swap is bypassed with this channel selection. Select a stereo pair or use mono output.';
            default:
                return 'Mode Swap is unavailable. Audio passes through unchanged.';
        }
    }
}

window.ModeSwapPlugin = ModeSwapPlugin;
