class PitchCorrectionPlugin extends KeyModePlugin {
    static SCALES = Object.freeze([
        'Chromatic', 'Auto', 'Ionian', 'Dorian', 'Phrygian', 'Lydian', 'Mixolydian', 'Aeolian',
        'Locrian', 'Harmonic Minor', 'Melodic Minor (Ascending)'
    ]);

    static DEFAULTS = Object.freeze({ am: 100, sp: 250, sc: 'Chromatic', ky: 'C', rf: 440, mv: 8, mw: 2 });

    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]),
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    static getSystemPresetGroups() {
        return [{ label: '', presets: [
            { id: 'natural', label: 'Natural', params: { am: 100, sp: 250, sc: 'Chromatic' } },
            { id: 'fast-tune', label: 'Fast Tune', params: { am: 100, sp: 5, sc: 'Chromatic' } },
            { id: 'hard-tune', label: 'Hard Tune', params: { am: 100, sp: 0, sc: 'Auto' } }
        ] }];
    }

    constructor() {
        super('Pitch Correction', 'Corrects the pitch of individual notes in music', 'sc', 'Scale', PitchCorrectionPlugin.SCALES);
        Object.assign(this, PitchCorrectionPlugin.DEFAULTS);
    }

    _isKeySelectable() {
        return this.sc !== 'Chromatic' && super._isKeySelectable();
    }

    getParameters() {
        return { ...super.getParameters(), am: this.am, sp: this.sp, rf: this.rf, mv: this.mv, mw: this.mw };
    }

    setParameters(params) {
        this.am = this.parseFiniteNumber(params.am, 0, 100, this.am);
        this.sp = this.parseFiniteNumber(params.sp, 0, 500, this.sp);
        this.rf = this.parseFiniteNumber(params.rf, 400, 480, this.rf);
        this.mv = Math.round(this.parseFiniteNumber(params.mv, 1, 32, this.mv));
        this.mw = Math.round(this.parseFiniteNumber(params.mw, 0, 7, this.mw));
        super.setParameters(params);
    }

    setSerializedParameters(params) {
        super.setSerializedParameters({ ...PitchCorrectionPlugin.DEFAULTS, ...params });
    }

    createUI() {
        const container = super.createUI();
        const scale = container.children[0];
        container.insertBefore(this.createParameterControl('Amount', 0, 100, 1, this.am,
            value => this.setParameters({ am: value }), '%', 'am'), scale);
        container.insertBefore(this.createParameterControl('Speed', 0, 500, 1, this.sp,
            value => this.setParameters({ sp: value }), 'ms', 'sp'), scale);
        container.insertBefore(this.createParameterControl('Reference', 400, 480, 0.1, this.rf,
            value => this.setParameters({ rf: value }), 'Hz', 'rf'), this._status);
        container.insertBefore(this.createParameterControl('Max Voices', 1, 32, 1, this.mv,
            value => this.setParameters({ mv: value }), '', 'mv'), this._status);
        container.insertBefore(this.createParameterControl('Max Warps', 0, 7, 1, this.mw,
            value => this.setParameters({ mw: value }), '', 'mw'), this._status);
        return container;
    }

    _executionStatusText(reason) {
        switch (reason) {
            case 'unsupportedSampleRate':
                return 'Pitch Correction is bypassed at this sample rate. Use 44.1, 48, 88.2, 96, 176.4, 192, 352.8, or 384 kHz.';
            case 'unsupportedChannelMode':
                return 'Pitch Correction is bypassed with this channel selection. Select a stereo pair or use mono output.';
            default:
                return 'Pitch Correction is unavailable. Audio passes through unchanged.';
        }
    }
}

window.PitchCorrectionPlugin = PitchCorrectionPlugin;
