const FORMATS = [
    { id: 'vst3', name: 'VST 3', type: 'Vst3Plugin' },
    { id: 'au', name: 'Audio Unit', type: 'AuPlugin' }
];

export const isPluginHostType = type => FORMATS.some(format => format.type === type);
export const isPluginHostName = name => FORMATS.some(format => format.name === name);
export const pluginHostRegistrationName = id => FORMATS.find(format => format.id === id)?.name;

export function pluginHostFormatsLabel(win = globalThis.window, plugins = []) {
    const present = FORMATS.filter(format => plugins.some(plugin => plugin?.constructor?.name === format.type));
    const formats = present.length ? present : win?.effetuneIOSPluginHost ? FORMATS.filter(format => format.id === 'au')
        : FORMATS.slice(0, win?.electronAPI?.platform === 'darwin' ? 2 : 1);
    return formats.map(format => format.name).join(' / ');
}
