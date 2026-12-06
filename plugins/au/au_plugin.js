// Audio Unit catalog identity and manufacturer-based categories.

class AuPlugin extends HostedPlugin {
    static format = 'au';
    static cidPattern = /^[0-9A-F]{24}$/;

    constructor() {
        super('Audio Unit');
    }

    get helpPath() {
        return '/au.md';
    }

    static listCategory({ kind, vendor }) {
        return `${kind === 'inst' ? 'Audio Unit Instruments' : 'Audio Unit'}: ${vendor}`;
    }
}

window.AuPlugin = AuPlugin;
