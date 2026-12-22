class ModeSwapPlugin extends KeyModePlugin {
    static DEFAULTS = Object.freeze({ ms: 'Natural', cv: 'Swap', fs: 0, ts: 14 });
    static MINOR_SCALES = Object.freeze(['Natural', 'Harmonic', 'Melodic']);
    static CONVERSIONS = Object.freeze(['Swap', 'Scales']);
    static SCALES = [
        { label: 'Ionian', value: 0 },
        { label: 'Dorian', value: 10 },
        { label: 'Phrygian', value: 15 },
        { label: 'Lydian', value: 16 },
        { label: 'Mixolydian', value: 8 },
        { label: 'Aeolian', value: 14 },
        { label: 'Locrian', value: 47 },
        { label: 'Harmonic Minor', value: 6 },
        { label: 'Melodic Minor (Ascending)', value: 2 }
    ];
    // The fourth and fifth share one choice so they cannot both be six semitones above the tonic.
    static DEGREES = [
        { label: '2nd', step: 1, options: ['2', '♭2'] },
        { label: '3rd', step: 2, options: ['3', '♭3'] },
        { label: '4th / 5th', step: 16, options: ['4 / 5', '♯4 / 5', '4 / ♭5'] },
        { label: '6th', step: 4, options: ['6', '♭6'] },
        { label: '7th', step: 8, options: ['7', '♭7'] }
    ];

    static executionCapabilities = Object.freeze({
        requiresWasm: true,
        supportedSampleRates: Object.freeze([44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]),
        supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
    });

    constructor() {
        super('Mode Swap', 'Converts music between scales while keeping the same tonic',
            'im', 'Input Mode');
        Object.assign(this, ModeSwapPlugin.DEFAULTS);
    }

    _isAutomatic() {
        return this.cv === 'Swap' && super._isAutomatic();
    }

    getParameters() {
        return { ...super.getParameters(), ms: this.ms, cv: this.cv, fs: this.fs, ts: this.ts };
    }

    setParameters(params) {
        this.ms = this.isAllowedEnum(params.ms, ModeSwapPlugin.MINOR_SCALES, this.ms);
        this.cv = this.isAllowedEnum(params.cv, ModeSwapPlugin.CONVERSIONS, this.cv);
        for (const field of ['fs', 'ts']) {
            const value = params[field];
            if (Number.isInteger(value) && value >= 0 && value < 48) this[field] = value;
        }
        super.setParameters(params);
    }

    setSerializedParameters(params) {
        super.setSerializedParameters({ im: 'Auto', ky: 'C', ...ModeSwapPlugin.DEFAULTS, ...params });
    }

    _createScaleEditor(label, field) {
        const editor = document.createElement('div');
        editor.className = 'mode-swap-scale';
        const row = this.createSelectControl(label, ModeSwapPlugin.SCALES, this[field],
            value => this.setParameters({ [field]: Number(value) }));
        const select = row.lastElementChild;
        const custom = document.createElement('option');
        custom.disabled = true;
        editor.appendChild(row);

        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = 'Edit degrees';
        summary.setAttribute('aria-label', `Edit ${label} degrees`);
        details.appendChild(summary);
        editor.appendChild(details);

        const degrees = ModeSwapPlugin.DEGREES.map(({ label: degree, step, options }) => {
            const index = () => Math.floor(this[field] / step) % options.length;
            const selected = () => options[index()];
            const group = this.createRadioGroup(`${label} ${degree}`, options, selected(), value => {
                this.setParameters({ [field]: this[field] + (options.indexOf(value) - index()) * step });
            });
            details.appendChild(group);
            return { selected, radios: group.querySelectorAll('input') };
        });

        const refresh = () => {
            editor.hidden = select.disabled = this.cv !== 'Scales';
            for (const { selected, radios } of degrees) {
                for (const radio of radios) {
                    radio.disabled = editor.hidden;
                    if (!this.isHeldByUser(radio)) radio.checked = radio.value === selected();
                }
            }
            const code = this[field];
            if (this.isHeldByUser(select) && select.value !== String(code)) return;
            if (ModeSwapPlugin.SCALES.some(scale => scale.value === code)) {
                if (custom.parentNode) select.removeChild(custom);
            } else if (!custom.parentNode || custom.value !== String(code)) {
                custom.value = String(code);
                const notes = degrees.map(({ selected }) => selected().replace(' / ', ' '));
                custom.textContent = `Custom · 1 ${notes.join(' ')}`;
                if (!custom.parentNode) select.appendChild(custom);
            }
            if (select.value !== String(code)) select.value = String(code);
        };
        select.addEventListener('blur', refresh);
        this.registerUIRefresh(refresh);
        refresh();
        return editor;
    }

    createUI() {
        const container = super.createUI();
        const inputMode = container.children[0];
        const conversion = this.createRadioGroup('Conversion', ModeSwapPlugin.CONVERSIONS, this.cv,
            value => this.setParameters({ cv: value }), 'cv');
        container.insertBefore(conversion, inputMode);
        const minorScale = this.createRadioGroup('Minor Scale', ModeSwapPlugin.MINOR_SCALES, this.ms,
            value => this.setParameters({ ms: value }), 'ms');
        container.insertBefore(minorScale, this._status);
        container.insertBefore(this._createScaleEditor('From', 'fs'), this._status);
        container.insertBefore(this._createScaleEditor('To', 'ts'), this._status);
        const modeRadios = inputMode.querySelectorAll('input');
        const scaleRadios = minorScale.querySelectorAll('input');
        const refresh = () => {
            const scales = this.cv === 'Scales';
            inputMode.style.display = minorScale.style.display = scales ? 'none' : '';
            for (const radio of modeRadios) radio.disabled = scales;
            for (const radio of scaleRadios) radio.disabled = scales || this.im === 'Minor';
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
