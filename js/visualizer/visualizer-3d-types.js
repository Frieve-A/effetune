// Declarations of the 3D item types: plain data shared by the model, sources, renderer, and editor.
// A choice value is displayed through the locale key `visualizer.option3d.<value>`.

export const SHAPES_3D = ['bars', 'lines', 'surface', 'ribbons'];
export const LAYOUTS_3D = ['flat', 'valley', 'ring', 'tunnel', 'sphere'];

export const VIEW_BUTTONS = [
    { id: 'front', label: 'visualizer.view3d.front', view: { yaw: 0, elevation: 0, distance: 100 } },
    { id: 'angled', label: 'visualizer.view3d.angled', view: { yaw: -30, elevation: 28, distance: 100 } },
    { id: 'low', label: 'visualizer.view3d.low', view: { yaw: 0, elevation: 10, distance: 70 } },
    { id: 'top', label: 'visualizer.view3d.top', view: { yaw: 0, elevation: 90, distance: 100 } }
];

export const LAYOUT_VIEWS = {
    flat: { yaw: 0, elevation: 34, distance: 100 },
    valley: { yaw: 0, elevation: 36, distance: 100 },
    ring: { yaw: 0, elevation: 38, distance: 100 },
    tunnel: { yaw: 0, elevation: 0, distance: 100 },
    sphere: { yaw: 0, elevation: 22, distance: 100 },
    helix: { yaw: 0, elevation: 22, distance: 100 }
};

// A stored range value times `scale` is the number shown with `unit`; `scale` defaults to 1.
export const VIEW_PARAMS = [
    { key: 'yaw', kind: 'range', min: -180, max: 180, step: 1, unit: '°', default: 0,
        label: 'visualizer.param.yaw', group: 'view' },
    { key: 'elevation', kind: 'range', min: 0, max: 90, step: 1, unit: '°', default: 28,
        label: 'visualizer.param.elevation', group: 'view' },
    { key: 'distance', kind: 'range', min: 30, max: 200, step: 1, unit: '%', default: 100,
        label: 'visualizer.param.distance', group: 'view' },
    { key: 'motion', kind: 'choice', values: ['still', 'sway', 'rotate'], default: 'sway',
        label: 'visualizer.param.motion', group: 'view' },
    { key: 'motionSpeed', kind: 'range', min: 25, max: 400, step: 5, unit: '%', default: 100,
        label: 'visualizer.param.motionSpeed', group: 'view', when: params => params.motion !== 'still' },
    { key: 'bloom', kind: 'range', min: 0, max: 200, step: 5, unit: '%', default: 100, label: 'visualizer.param.bloom' },
    { key: 'floor', kind: 'choice', values: ['off', 'grid', 'mirror'], default: 'grid', label: 'visualizer.param.floor' },
    { key: 'showAxisNumbers', kind: 'switch', default: true, label: 'visualizer.param.showAxisNumbers' }
];

const PREFER_MIDI = { key: 'preferMidi', kind: 'switch', default: true, label: 'visualizer.param.preferMidi' };
const GAIN = { key: 'gainDb', kind: 'range', min: -24, max: 24, step: 1, unit: 'dB', default: 0, label: 'visualizer.param.gainDb' };
const SHAPE = { key: 'shape', kind: 'choice', values: SHAPES_3D, label: 'visualizer.param.shape3d' };
const LAYOUT = { key: 'layout', kind: 'choice', values: LAYOUTS_3D, label: 'visualizer.param.layout3d' };
const TIME_SPAN = { key: 'ts', kind: 'range', min: 0, max: 10, step: .1, unit: 's', label: 'visualizer.param.depthTime' };
const HEIGHT = { key: 'height', kind: 'range', min: 0, max: 200, step: 5, unit: '%', default: 100, label: 'visualizer.param.height' };
const KEYBOARD = { key: 'kb', kind: 'switch', default: true, label: 'visualizer.param.kb',
    when: params => params.layout === 'flat' || params.layout === 'valley' };

const INDIGO = '#4a4df0'; // theme-allow: Editable scene palette default.
const BLUE = '#6fb1ff'; // theme-allow: Editable scene palette default.
const TEAL = '#4fd8e6'; // theme-allow: Editable scene palette default.
const GREEN = '#5be0a0'; // theme-allow: Editable scene palette default.
const AMBER = '#ffc163'; // theme-allow: Editable scene palette default.
const RED = '#ff4d5e'; // theme-allow: Editable scene palette default.
const ROSE = '#ff8fb1'; // theme-allow: Editable scene palette default.
const VIOLET = '#b793ff'; // theme-allow: Editable scene palette default.
const evenStops = (...colors) => colors.map((color, index) => ({ pos: index / (colors.length - 1), color }));

export const TYPES_3D = {
    'spectrum-3d': {
        base: 'spectrum',
        analysis: { sc: 'log-hq' },
        wrap: 'mirror',
        views: {},
        palettes: ['gradient', 'solid', 'note-colors', 'heatmap'],
        directions: ['frequency', 'intensity'],
        palette: { mode: 'gradient', color: BLUE, stops: evenStops(VIOLET, BLUE, TEAL, GREEN), direction: 'frequency' },
        ranges: [],
        params: [
            GAIN,
            { key: 'mf', kind: 'range', min: 1000, max: 40000, step: 1000, unit: 'kHz', scale: .001, default: 20000,
                label: 'visualizer.param.mf' },
            { key: 'cf', kind: 'range', min: 0, max: 5, step: .05, unit: 's', default: .3, label: 'visualizer.param.cf' },
            { key: 'bc', kind: 'range', min: 8, max: 128, step: 1, default: 64, label: 'visualizer.param.bc',
                when: params => params.shape === 'bars' || params.shape === 'ribbons' },
            { ...SHAPE, default: 'lines' },
            { ...LAYOUT, default: 'flat' },
            { ...TIME_SPAN, default: 4 },
            HEIGHT,
            KEYBOARD
        ],
        defaults: { floor: 'grid' }
    },
    'notes-3d': {
        base: 'notes',
        analysis: {},
        wrap: 'gap',
        views: { flat: { yaw: 0, elevation: 30, distance: 96 }, valley: { yaw: 0, elevation: 30, distance: 96 } },
        palettes: ['note-colors', 'channel-colors', 'gradient', 'solid'],
        directions: ['frequency', 'intensity'],
        palette: { mode: 'note-colors', color: AMBER, stops: evenStops(AMBER, ROSE, VIOLET, BLUE), direction: 'frequency' },
        ranges: [['mn', 'mx']],
        params: [
            PREFER_MIDI,
            { key: 'mn', kind: 'range', min: 21, max: 108, step: 1, default: 28, label: 'visualizer.param.mn' },
            { key: 'mx', kind: 'range', min: 21, max: 108, step: 1, default: 91, label: 'visualizer.param.mx' },
            { ...SHAPE, default: 'ribbons' },
            { ...LAYOUT, default: 'valley' },
            { ...TIME_SPAN, default: 5 },
            { ...HEIGHT, default: 60 },
            KEYBOARD
        ],
        defaults: { floor: 'grid' }
    },
    'oscilloscope-3d': {
        base: 'oscilloscope',
        analysis: {},
        wrap: 'mirror',
        views: { flat: { yaw: -12, elevation: 28, distance: 100 } },
        palettes: ['gradient', 'solid'],
        directions: ['linear', 'intensity'],
        palette: { mode: 'gradient', color: TEAL, stops: evenStops(TEAL, BLUE, VIOLET), direction: 'linear' },
        ranges: [],
        params: [
            { key: 'dt', kind: 'range', min: .001, max: 10, step: .001, unit: 'ms', scale: 1000, default: .02,
                label: 'visualizer.param.dt' },
            { key: 'dl', kind: 'range', min: -96, max: 0, step: 1, unit: 'dB', default: -6, label: 'visualizer.param.dl' },
            { ...SHAPE, values: ['bars', 'lines', 'surface'], default: 'lines' },
            { ...LAYOUT, default: 'flat' },
            { ...TIME_SPAN, default: 2.5 },
            { ...HEIGHT, default: 80 }
        ],
        defaults: { floor: 'mirror' }
    },
    'stereo-3d': {
        base: 'stereo',
        analysis: {},
        wrap: 'cyclic',
        views: { sphere: { yaw: 0, elevation: 30, distance: 100 } },
        palettes: ['gradient', 'solid'],
        directions: ['linear', 'intensity'],
        palette: { mode: 'gradient', color: VIOLET, stops: evenStops(INDIGO, VIOLET, ROSE, AMBER), direction: 'intensity' },
        ranges: [],
        params: [
            GAIN,
            { ...SHAPE, default: 'surface' },
            { ...LAYOUT, default: 'sphere' },
            { ...TIME_SPAN, default: 2 },
            HEIGHT
        ],
        defaults: { floor: 'grid' }
    },
    'chroma-3d': {
        base: 'chroma',
        analysis: {},
        views: { flat: { yaw: 0, elevation: 60, distance: 100 } },
        palettes: ['note-colors', 'gradient', 'solid', 'heatmap'],
        directions: ['frequency', 'intensity'],
        palette: { mode: 'note-colors', color: ROSE, stops: evenStops(ROSE, AMBER, GREEN, TEAL, BLUE, VIOLET), direction: 'frequency' },
        ranges: [['lo', 'hi']],
        params: [
            { key: 'lo', kind: 'range', min: 1, max: 8, step: 1, default: 1, label: 'visualizer.param.lo' },
            { key: 'hi', kind: 'range', min: 1, max: 9, step: 1, default: 7, label: 'visualizer.param.hi' },
            { ...SHAPE, values: ['bars', 'lines', 'surface'], default: 'bars' },
            { ...LAYOUT, values: ['flat', 'helix'], default: 'helix' },
            HEIGHT
        ],
        defaults: { motion: 'rotate', floor: 'grid' }
    },
    'rhythm-analyzer-3d': {
        base: 'rhythm-analyzer',
        analysis: {},
        wrap: 'cyclic',
        views: {
            flat: { yaw: 0, elevation: 26, distance: 100 },
            valley: { yaw: 0, elevation: 26, distance: 100 }
        },
        palettes: ['gradient', 'solid'],
        directions: ['linear', 'intensity'],
        palette: { mode: 'gradient', color: RED, stops: evenStops(RED, AMBER, GREEN, BLUE), direction: 'linear' },
        ranges: [],
        params: [
            PREFER_MIDI,
            { key: 'dm', kind: 'choice', values: ['band', 'drums'], default: 'band', label: 'visualizer.param.dm' },
            { ...LAYOUT, values: ['flat', 'valley', 'ring', 'tunnel'], default: 'flat' },
            { ...TIME_SPAN, default: 5 },
            HEIGHT
        ],
        defaults: { floor: 'mirror' }
    },
    'tonnetz-3d': {
        base: 'notes',
        analysis: {},
        views: {},
        palettes: ['note-colors', 'gradient', 'solid'],
        directions: ['frequency', 'intensity'],
        palette: { mode: 'note-colors', color: GREEN, stops: evenStops(VIOLET, ROSE, AMBER), direction: 'frequency' },
        ranges: [],
        params: [PREFER_MIDI, HEIGHT],
        defaults: { yaw: -20, elevation: 42, distance: 100, floor: 'off' }
    }
};

export const baseType = type => TYPES_3D[type]?.base ?? type;

export const naturalView = (type, layout) => ({ ...LAYOUT_VIEWS[layout], ...TYPES_3D[type].views[layout] });

export function paramsOf(type) {
    const { params, defaults } = TYPES_3D[type];
    const layout = params.find(({ key }) => key === 'layout')?.default;
    const common = { ...naturalView(type, layout), ...defaults };
    return [...params, ...VIEW_PARAMS.map(param => ({ ...param, default: common[param.key] ?? param.default }))];
}
