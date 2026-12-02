// VST 3 catalog identity and SDK subcategory names.

// Subcategory words of the SDK's PlugType constants that name a plug-in list category.
const VST3_LIST_TYPES = {
    fx: new Set(['Analyzer', 'Bass', 'Channel Strip', 'Delay', 'Distortion', 'Drums', 'Dynamics', 'EQ', 'Filter',
        'Generator', 'Guitar', 'Instrument', 'Mastering', 'Microphone', 'Modulation', 'Network', 'Pitch Shift',
        'Restoration', 'Reverb', 'Spatial', 'Surround', 'Tools', 'Vocals']),
    inst: new Set(['Drum', 'External', 'Piano', 'Sampler', 'Synth'])
};

class Vst3Plugin extends HostedPlugin {
    static format = 'vst3';
    static cidPattern = /^[0-9A-F]{32}$/;

    constructor() {
        super('VST 3');
    }

    get helpPath() {
        return '/vst3.md';
    }

    // Plug-in list category of a catalog class: the known word after its first main type.
    static listCategory({ kind, subCategories = [] }) {
        const index = subCategories.findIndex(token => token === 'Fx' || token === 'Instrument');
        const type = index < 0 ? undefined : subCategories[index + 1];
        const group = kind === 'inst' ? 'inst' : 'fx';
        return `${group === 'inst' ? 'VST 3 Instruments' : 'VST 3'}: ${VST3_LIST_TYPES[group].has(type) ? type : 'Other'}`;
    }
}

window.Vst3Plugin = Vst3Plugin;
