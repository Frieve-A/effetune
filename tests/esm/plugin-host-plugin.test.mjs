import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { analyzeTemporalCapabilities } from '../../js/audio/power-topology.js';
import { IOSPluginHost } from '../../js/ios/plugin-host.js';
import { NativeAudioManager } from '../../js/native/audio-manager.js';
import { EnginePort, ENGINE_PORT_ROUTES, packed, packRecords } from '../../js/native/engine-endpoint.js';
import { HistoryManager } from '../../js/ui/pipeline/history-manager.js';
import { PluginPresetProvider } from '../../js/ui/pipeline/plugin-preset-dialog.js';
import { getSerializablePluginStateShort } from '../../js/utils/serialization-utils.js';
import { buildPipelineAnalyzerSnapshot } from '../../js/pipeline-analyzer/pipeline-snapshot.js';
import { getPipelineAnalysisRequirements } from '../../js/pipeline-analyzer/analysis-requirements.js';

const [baseSource, hostedSource, pluginSource, auSource] = await Promise.all([
    fs.readFile(new URL('../../plugins/plugin-base.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../plugins/hosted-plugin.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../plugins/vst3/vst3_plugin.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../plugins/au/au_plugin.js', import.meta.url), 'utf8')
]);

const CID = '0123456789ABCDEF0123456789ABCDEF';
const ENTRY = { cid: CID, format: 'vst3', name: 'Test EQ', vendor: 'Test Vendor', version: '1.0.0', kind: 'fx' };

class Element {
    constructor(tag) {
        this.tagName = tag.toUpperCase();
        this.children = [];
        this.dataset = {};
        this.style = {};
        this.listeners = new Map();
        this.hidden = false;
        this.disabled = false;
        this.classList = { add: name => { this.className = `${this.className ?? ''} ${name}`.trim(); } };
    }
    get lastElementChild() { return this.children.at(-1) ?? null; }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.children.push(child); return child; }
    replaceChildren() { this.children = []; }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    setAttribute(name, value) { this[name] = value; }
    fire(type) { this.listeners.get(type)?.({ target: this }); }
    find(predicate) {
        for (const child of this.children) {
            if (predicate(child)) return child;
            const found = child.find(predicate);
            if (found) return found;
        }
        return null;
    }
    all(predicate) {
        return this.children.flatMap(child => [...(predicate(child) ? [child] : []), ...child.all(predicate)]);
    }
}

const document = { createElement: tag => new Element(tag), activeElement: null, querySelector: () => null,
    documentElement: {} };
// The notice module runs in this realm and creates its elements here.
globalThis.document = document;
// The Graphite theme's variables, which the editor request carries.
const themeVariables = { '--et-color-scheme': ' dark', '--et-base': ' #171717' };
const getComputedStyle = () => ({ getPropertyValue: name => themeVariables[name] ?? '' });

function nativeWindow(overrides = {}) {
    const posted = [];
    // Copy into this realm so deepStrictEqual compares prototypes from one realm.
    const port = { postMessage: message => posted.push(structuredClone(message)), addEventListener() {}, removeEventListener() {} };
    const window = {
        electronAPI: { pluginHostV1: {}, audioEngine: { startupDriver: () => 'wasapi' } },
        workletNode: { port },
        uiManager: { updateURL() { window.urlUpdates = (window.urlUpdates || 0) + 1; } },
        ...overrides
    };
    return { window, posted, port };
}

function load(window, globals = {}) {
    globalThis.window = window;
    const context = vm.createContext({
        window, document, getComputedStyle, console, setTimeout, clearTimeout, atob, btoa, ArrayBuffer, Uint8Array, performance,
        MutationObserver: class { observe() {} disconnect() {} },
        ...globals
    });
    vm.runInContext(`${baseSource}\n${hostedSource}\n${pluginSource}\n${auSource}`, context);
    return window.Vst3Plugin;
}

function createNode(window, entry = ENTRY) {
    const Vst3 = window.Vst3Plugin;
    const plugin = new Vst3();
    plugin.id = 7;
    plugin.applyCatalogEntry(entry);
    return plugin;
}

function noticeText(ui) {
    return ui.find(el => el.className === 'room-eq-status').textContent;
}

function button(ui, text) {
    return ui.find(el => el.tagName === 'BUTTON' && el.textContent === text);
}

test('static unavailability follows the host, the startup driver and the catalog', () => {
    const cases = [
        [{ electronAPI: undefined }, null, 'webOnly', 'VST 3 plug-ins are available only in the desktop app.'],
        [{ audioManager: { isAndroid: true } }, null, 'webOnly', 'VST 3 plug-ins are available only in the desktop app.'],
        [{ electronAPI: { pluginHostV1: {}, audioEngine: { startupDriver: () => 'web' } } }, null, 'standard',
            'VST 3 plug-ins work only with a native audio driver.'],
        ...['asio', 'miniaudio'].map(driver => [
            { electronAPI: { pluginHostV1: {}, audioEngine: { startupDriver: () => driver } } }, { classes: [ENTRY] }, null, '']),
        [{}, { classes: [] }, 'missing', 'This plug-in is not installed on this computer.'],
        [{}, { classes: [ENTRY] }, null, '']
    ];
    for (const [overrides, catalog, reason, text] of cases) {
        const { window, posted } = nativeWindow(overrides);
        const Vst3 = load(window);
        window.HostedPlugin.catalog = catalog;
        const plugin = createNode(window);
        assert.equal(plugin.staticUnavailableReason(), reason);
        const ui = plugin.createUI();
        assert.equal(noticeText(ui), text);
        assert.equal(plugin.getWorkletPluginData().unavailable, reason !== null);
        // Unavailable nodes never address the engine.
        assert.equal(posted.some(message => message.type?.startsWith('pluginHost')), reason === null);
    }
});

test('list categories take the known word after the first main type, otherwise Other', () => {
    const Vst3 = load(nativeWindow().window);
    const cases = [
        ['fx', ['Fx', 'EQ'], 'VST 3: EQ'],
        ['fx', ['Fx', 'Pitch Shift', 'Mono'], 'VST 3: Pitch Shift'],
        ['fx', ['Fx', 'Instrument'], 'VST 3: Instrument'],
        ['fx', ['Fx'], 'VST 3: Other'],
        ['fx', ['Fx', 'Synth'], 'VST 3: Other'],
        ['fx', [], 'VST 3: Other'],
        ['inst', ['Instrument', 'Synth'], 'VST 3 Instruments: Synth'],
        ['inst', ['Instrument', 'Fx'], 'VST 3 Instruments: Other'],
        ['inst', ['Instrument', 'EQ'], 'VST 3 Instruments: Other']
    ];
    for (const [kind, subCategories, category] of cases) {
        assert.equal(Vst3.listCategory({ kind, subCategories }), category, subCategories.join('|'));
    }
});

test('a class whose module failed to load offers Retry through the catalog', () => {
    const retried = [];
    const { window, posted } = nativeWindow();
    window.electronAPI.pluginHostV1.retry = fid => retried.push(fid);
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [], failures: [{ fid: 'f1', format: 'vst3', file: 'a.vst3', reason: 'load', cids: [CID] }] };
    const plugin = createNode(window);
    assert.equal(plugin.staticUnavailableReason(), 'loadFailed');
    const ui = plugin.createUI();
    assert.equal(noticeText(ui), 'This plug-in could not be loaded.');
    assert.equal(button(ui, 'Retry').hidden, false);
    button(ui, 'Retry').fire('click');
    assert.deepEqual(retried, ['f1']);
    assert.equal(posted.some(message => message.type?.startsWith('pluginHost')), false);
});

test('a failed preset Import or Export tells the user, a cancelled one does not', async t => {
    const answers = [];
    const { window } = nativeWindow();
    window.electronAPI.pluginHostV1.importPreset = async () => answers.shift();
    window.electronAPI.pluginHostV1.exportPreset = async () => answers.shift();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const ui = plugin.createUI();
    t.mock.method(console, 'warn', () => {});
    answers.push({ ok: false, cancelled: true });
    await plugin._runPresetAction('exportPreset');
    assert.equal(noticeText(ui), '');
    answers.push({ ok: false, cancelled: false, reason: 'rejected' });
    await plugin._runPresetAction('exportPreset');
    assert.equal(noticeText(ui), 'This preset file could not be saved.');
    answers.push({ ok: false, cancelled: false, reason: 'rejected' });
    await plugin._runPresetAction('importPreset');
    assert.equal(noticeText(ui), 'This preset file could not be loaded.');
});

test('runtime states map to messages with Retry, latency and a timed restart notice', () => {
    const timers = [];
    let now = 0;
    const { window, posted, port } = nativeWindow();
    const Vst3 = load(window, {
        performance: { now: () => now },
        setTimeout: (callback, delay) => timers.push({ callback, delay }),
        clearTimeout() {}
    });
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const ui = plugin.createUI();
    const status = ui.find(el => el.className === 'room-eq-status');
    const latency = ui.find(el => el.className === 'room-eq-latency');
    const deliver = data => plugin._handleMessage({ data: { id: 7, branch: 0, ...data }, currentTarget: port });
    assert.equal(status.dataset.state, 'ready');
    assert.equal(latency.textContent, '0 samples / 0.0 ms · bypass');
    deliver({ type: 'pluginHostState', state: 'loading' });
    assert.equal(status.dataset.state, 'preparing');
    deliver({ type: 'pluginHostState', state: 'failed' });
    assert.equal(noticeText(ui), 'This plug-in could not be loaded.');
    assert.equal(status.dataset.state, 'error');
    assert.equal(button(ui, 'Retry').hidden, false);
    button(ui, 'Retry').fire('click');
    assert.deepEqual(posted.at(-1), { type: 'pluginHostRetry', id: 7 });
    deliver({ type: 'pluginHostState', state: 'channels' });
    assert.equal(button(ui, 'Retry').hidden, true);
    deliver({ type: 'pluginHostState', state: 'ready', latency: 480 });
    assert.equal(noticeText(ui), '');
    assert.equal(status.dataset.state, 'ready');
    assert.equal(latency.textContent, '480 samples / 10.0 ms · active');
    deliver({ type: 'pluginHostState', state: 'loading', branch: 1 });
    assert.equal(status.dataset.state, 'ready', 'the Double-Blind Test B branch does not drive the node UI');
    deliver({ type: 'pluginHostState', state: 'recovered', latency: 480 });
    assert.equal(noticeText(ui), 'The plug-in stopped unexpectedly and was reloaded.');
    assert.equal(status.dataset.state, 'warning');
    now = 3000;
    const rebuilt = plugin.createUI();
    assert.equal(noticeText(rebuilt), 'The plug-in stopped unexpectedly and was reloaded.', 'a rebuilt UI keeps the notice');
    now = 8000;
    timers.at(-1).callback();
    assert.equal(noticeText(rebuilt), '', 'the restart notice is timed');
    assert.equal(rebuilt.find(el => el.className === 'room-eq-latency').textContent, '480 samples / 10.0 ms · active');
});

test('the status stays while its state lasts, also for a recreated node and a catalog change', () => {
    const { window, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    plugin.createUI();
    plugin._handleMessage({ data: { type: 'pluginHostState', id: 7, branch: 0, state: 'channels' }, currentTarget: port });
    const message = 'This plug-in does not support the selected channels. Choose a different channel setting.';
    plugin.onPluginHostCatalogChanged();
    assert.equal(noticeText(plugin.createUI()), message);
    plugin.cleanup();
    // Undo and presets recreate the node with the same id; the engine does not report again.
    const recreated = createNode(window);
    const ui = recreated.createUI();
    assert.equal(noticeText(ui), message);
    assert.equal(ui.find(el => el.className === 'room-eq-status').dataset.state, 'error');
});

test('Import and Export keep English labels and the Load button style', () => {
    const { window } = nativeWindow({ uiManager: { t: key => `translated ${key}`, updateURL() {} } });
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const ui = createNode(window).createUI();
    for (const label of ['Import', 'Export']) assert.equal(button(ui, label).className, 'analog-meter-reset-button');
    assert.ok(button(ui, 'Editor'));
    assert.ok(button(ui, 'Retry'));
});

test('packed VST 3 records carry the class, stay hosted when off and skip when unavailable', () => {
    const { window } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window, { ...ENTRY, kind: 'inst' });
    const item = packed(plugin.getWorkletPluginData(), 48000, 2);
    assert.deepEqual({ ...item, floats: item.floats.length },
        { id: 7, type: 'Vst3Plugin', reason: null, floats: 0, bytes: null, layoutHash: 0x56535433, skip: false,
            cid: CID, kind: 'inst', midiChannelMask: 0, channelCount: 2 });
    assert.equal(packRecords([item]).records[0].cid, CID);
    assert.equal(packRecords([item]).records[0].kind, 'inst');
    plugin.enabled = false;
    assert.equal(packed(plugin.getWorkletPluginData(), 48000, 2).skip, false, 'OFF bypasses through the descriptor');
    plugin.enabled = true;
    window.HostedPlugin.catalog = { classes: [] };
    assert.equal(packed(plugin.getWorkletPluginData(), 48000, 2).skip, true);
    assert.equal(plugin.getWorkletPluginData().parameters.st, undefined, 'the body is not a parameter payload');
    for (const type of ['pluginHostSetState', 'pluginHostFetchState', 'pluginHostReset', 'pluginHostSetParam', 'pluginHostGetParams',
        'pluginHostEditor', 'pluginHostRetry']) assert.equal(ENGINE_PORT_ROUTES.get(type), 'forward');
    assert.equal(ENGINE_PORT_ROUTES.has('pluginHostWatch'), false);
});

test('packed VST 3 records select the node channels and skip an out-of-range choice', () => {
    const record = channel => packed({ id: 1, type: 'Vst3Plugin', parameters: { cid: CID, channel } }, 48000, 4);
    const span = channel => {
        const { skip, channelCount } = record(channel);
        return { skip, channelCount };
    };
    assert.deepEqual(span(null), { skip: false, channelCount: 2 });
    assert.deepEqual(span('L'), { skip: false, channelCount: 1 });
    assert.deepEqual(span('34'), { skip: false, channelCount: 2 });
    assert.deepEqual(span('A'), { skip: false, channelCount: 4 });
    assert.deepEqual(span('56'), { skip: true, channelCount: 0 });
});

test('Reset keeps the instrument identity, clears the body and requests the default state', () => {
    const { window, posted } = nativeWindow();
    const Vst3 = load(window);
    const instrument = { ...ENTRY, kind: 'inst' };
    window.HostedPlugin.catalog = { classes: [instrument] };
    const plugin = new Vst3();
    plugin.id = 7;
    const defaults = JSON.parse(JSON.stringify(plugin.getParameters()));
    plugin.applyCatalogEntry(instrument);
    plugin.setParameters({ st: btoa('ETV3state'), mco: 3 });
    const rev = plugin._stateRev;
    assert.ok(plugin.sh);
    plugin.setParameters(defaults);
    assert.equal(plugin.cid, CID);
    assert.equal(plugin.pn, 'Test EQ');
    assert.equal(plugin.kd, 'inst');
    assert.equal(plugin.st, '');
    assert.equal(plugin.sh, '');
    assert.equal(plugin.mco, 0);
    assert.equal(plugin._stateRev, rev + 1);
    assert.deepEqual(posted.filter(message => message.type === 'pluginHostReset'), [{ type: 'pluginHostReset', id: 7, rev: rev + 1 }]);
});

test('a state body is adopted only when it reflects the last revision sent', () => {
    const { window, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    plugin.setParameters({ st: btoa('old') });
    const body = new TextEncoder().encode('ETV3new').buffer;
    const deliver = applied => plugin._handleMessage({
        data: { type: 'pluginHostStateBody', id: 7, branch: 0, applied, reason: 'edit', attachment: body }, currentTarget: port
    });
    deliver(plugin._stateRev - 1);
    assert.equal(atob(plugin.st), 'old');
    const rev = plugin._stateRev;
    deliver(rev);
    assert.equal(atob(plugin.st), 'ETV3new');
    assert.equal(plugin._stateRev, rev, 'an adopted body is not sent back');
    assert.equal(window.urlUpdates > 0, true);
});

test('the node shows the editor, preset and program controls but no parameter list', () => {
    const { window, posted, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const ui = plugin.createUI();
    assert.deepEqual(posted.filter(m => m.type === 'pluginHostGetParams' || m.type === 'pluginHostWatch'),
        [{ type: 'pluginHostGetParams', id: 7 }]);
    assert.equal(button(ui, 'Editor').hidden, false);
    assert.equal(button(ui, 'Editor').disabled, true);
    const param = (pid, name, flags, extra = {}) => ({ pid, name, units: '', steps: 0, flags, def: 0, value: 0.5,
        text: `${name} text`, ...extra });
    plugin._handleMessage({ currentTarget: port, data: { type: 'pluginHostParams', id: 7, editor: true, params: [
        param(1, 'Gain', 1),
        param(6, 'Program', 32769, { steps: 2 })
    ], programs: { pid: 6, names: ['One', 'Two', 'Three'] } } });
    const labels = ui.all(el => el.tagName === 'LABEL' && el.htmlFor).map(el => el.textContent);
    assert.deepEqual(labels, ['Program:']);
    assert.equal(ui.find(el => el.tagName === 'INPUT' && el.type === 'range'), null);
    assert.equal(button(ui, 'Editor').disabled, true, 'the editor needs a running host');
    assert.equal(button(ui, 'Import').disabled, true, 'preset actions need a running host');
    assert.equal(button(ui, 'Export').disabled, true, 'preset actions need a running host');
    plugin._handleMessage({ currentTarget: port, data: { type: 'pluginHostState', id: 7, branch: 0, state: 'ready' } });
    assert.equal(button(ui, 'Editor').disabled, false);
    assert.equal(button(ui, 'Import').disabled, false);
    assert.equal(button(ui, 'Export').disabled, false);
    assert.deepEqual(posted.at(-1), { type: 'pluginHostGetParams', id: 7 }, 'a started host is asked for its editor');
    button(ui, 'Editor').fire('click');
    assert.deepEqual(posted.at(-1), { type: 'pluginHostEditor', id: 7, open: true, dark: true, background: 0x171717 });

    const program = ui.find(el => el.tagName === 'SELECT');
    assert.equal(program.value, '1');
    program.value = '2';
    program.fire('change');
    assert.deepEqual(posted.slice(-2).map(m => m.type), ['pluginHostSetParam', 'pluginHostFetchState']);
    assert.deepEqual(posted.at(-2), { type: 'pluginHostSetParam', id: 7, pid: 6, value: 1, end: true });
    assert.equal(plugin.createUI().find(el => el.tagName === 'SELECT').value, '2', 'a rebuilt UI keeps the program');
    plugin.cleanup();
    assert.equal(posted.some(m => m.type === 'pluginHostWatch'), false);
});

test('retiring a Standard AU clears its controls and pending saves only for the current generation', async t => {
    const { window } = nativeWindow({ addEventListener() {} });
    load(window);
    const entry = { ...ENTRY, format: 'au', cid: CID.slice(0, 24) };
    window.HostedPlugin.catalog = { classes: [entry] };
    const plugin = new window.AuPlugin();
    plugin.id = 7;
    t.after(() => plugin.cleanup());
    plugin.applyCatalogEntry(entry);
    window.audioManager = { pipeline: [plugin] };
    const fetch = Promise.withResolvers();
    const host = window.effetuneIOSPluginHost = new IOSPluginHost(window, {
        on() {},
        async request(command) {
            if (command === 'au.open') return { latency: 0, programs: ['Factory'] };
            if (command === 'au.state') return fetch.promise;
        }
    });
    const ui = plugin.createUI();
    const send = data => host.handleWorkletMessage(window.workletNode, { id: plugin.id, ...data });
    send({ type: 'iosAudioUnitPrepare', generation: 2, cid: entry.cid, stateRev: 0, channels: 2,
        frames: 128, sampleRate: 48000, bufferFrames: 384 });
    await new Promise(resolve => setImmediate(resolve));
    const saved = plugin.fetchStateBody();
    await new Promise(resolve => setImmediate(resolve));
    send({ type: 'iosAudioUnitRetire', generation: 1 });
    assert.equal(button(ui, 'Editor').disabled, false);
    assert.ok(ui.find(el => el.tagName === 'SELECT'));
    assert.equal(plugin._pendingFetches.size, 1);
    send({ type: 'iosAudioUnitRetire', generation: 2 });
    assert.equal(button(ui, 'Editor').disabled, true);
    assert.equal(ui.find(el => el.tagName === 'SELECT'), null);
    assert.match(ui.find(el => el.className === 'room-eq-latency').textContent, /bypass/);
    assert.equal(plugin._pendingFetches.size, 0);
    await saved;
    fetch.resolve({ state: 'AQ==' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(plugin.st, '');
});

test('a custom AU state can select the only factory program', () => {
    const { window, posted, port } = nativeWindow();
    load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const ui = plugin.createUI();
    const pid = 'au.factoryProgram';
    plugin._handleMessage({ currentTarget: port, data: { type: 'pluginHostParams', id: 7,
        params: [{ pid, value: null }], programs: { pid, names: ['Factory'] } } });
    const program = ui.find(el => el.tagName === 'SELECT');
    assert.equal(program.value, '');
    assert.deepEqual(program.children.map(option => option.textContent), ['Custom', 'Factory']);
    program.value = '0';
    program.fire('change');
    assert.deepEqual(posted.at(-2), { type: 'pluginHostSetParam', id: 7, pid, value: 0, end: true });
    assert.equal(posted.at(-1).type, 'pluginHostFetchState');
});

test('instruments add the MIDI channel mask control', () => {
    const { window } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [{ ...ENTRY, kind: 'inst' }] };
    const plugin = createNode(window, { ...ENTRY, kind: 'inst' });
    const ui = plugin.createUI();
    const channel2 = ui.find(el => el.id === '7-VST 3-mco-2');
    channel2.checked = false;
    channel2.fire('change');
    assert.equal(plugin.mco, 2);
});

function engine(pipeline) {
    const sent = [];
    const manager = {
        audioContext: { sampleRate: 48000 }, getOutputChannelCount: () => 2, preferences: {},
        pipeline, send: message => sent.push(message)
    };
    return { manager, sent };
}

test('a fresh engine port replays stored states once and after state changes', () => {
    const { window } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    plugin.setParameters({ st: btoa('ETV3body') });
    const { manager, sent } = engine([plugin]);
    const states = () => sent.filter(message => message.type === 'pluginHostSetState');

    const port = new EnginePort(manager, 0);
    assert.equal(port.configure([plugin.getWorkletPluginData()]), true);
    const configured = sent.findIndex(message => message.type === 'configurePipeline');
    assert.equal(configured >= 0, true);
    assert.equal(states().length, 1);
    assert.equal(sent.indexOf(states()[0]) > configured, true, 'the body follows the configure');
    assert.equal(states()[0].rev, plugin._stateRev);
    assert.equal(new TextDecoder().decode(states()[0].attachment), 'ETV3body');
    assert.equal(port.configure([plugin.getWorkletPluginData()]), true);
    assert.equal(states().length, 1, 'a reconfigure does not resend an unchanged state');

    plugin.setParameters({ st: btoa('ETV3next') });
    port.postMessage({ type: 'updatePlugin', plugin: plugin.getWorkletPluginData() });
    assert.equal(states().length, 2);
    assert.equal(sent.some(message => message.type === 'updateParameters'), false);

    port.receive({ type: 'pluginHostState', id: plugin.id, state: 'ready' });
    assert.ok(port.pluginHostSettled());
    port.configure([]);
    port.receive({ type: 'pluginHostState', id: plugin.id, state: 'ready' });
    port.configure([plugin.getWorkletPluginData()]);
    assert.equal(states().length, 3, 'returning to a removed node restores its latest state');
    assert.equal(new TextDecoder().decode(states()[2].attachment), 'ETV3next');
    assert.equal(port.pluginHostSettled(), false, 'the returning node must report its own readiness');

    const replacement = new EnginePort(manager, 0);
    replacement.configure([plugin.getWorkletPluginData()]);
    assert.equal(states().length, 4, 'a replacement port starts without sent revisions');
    assert.equal(new TextDecoder().decode(states()[3].attachment), 'ETV3next');
});

function historyFor(window, Vst3, plugin) {
    const pipelineA = [plugin];
    const audioManager = {
        pipelineA, pipelineB: null, currentPipeline: 'A', pipeline: pipelineA,
        getCurrentPipeline() { return this.pipelineA; }, dispatchEvent() {}, setMasterBypass() {}
    };
    const core = {
        getSerializablePluginState: node => getSerializablePluginStateShort(node),
        updatePipelineUI() {}, updateWorkletPlugins() {}, updateAllPluginDisplayState() {}
    };
    const createPlugin = () => Object.assign(new Vst3(), { id: 8 });
    const history = new HistoryManager({ audioManager, core, expandedPlugins: new Set(), pluginManager: { createPlugin } });
    window.pipelineManager = { historyManager: history };
    window.uiManager.updatePipelineToggleButton = () => {};
    history.saveState();
    return { history, audioManager };
}

function bodyMessage(plugin, bytes, extra = {}) {
    return { type: 'pluginHostStateBody', id: plugin.id, branch: 0, applied: plugin._stateRev, reason: 'edit',
        attachment: bytes.buffer, ...extra };
}

test('Undo copies carry only the body hash and restore a multi-MB body from it', () => {
    const { window, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const { history, audioManager } = historyFor(window, Vst3, plugin);
    const body = new Uint8Array(3 * 1024 * 1024).map((_, i) => i * 7);
    plugin._handleMessage({ currentTarget: port, data: bodyMessage(plugin, body) });
    assert.equal(history.history.length, 2, 'an edit in the plug-in records one Undo entry');
    const recorded = history.history[1].pipelineA[0];
    assert.equal(recorded.st, undefined);
    assert.equal(recorded.sh, plugin.sh);
    assert.equal(recorded.cid, CID);

    history.undo();
    assert.equal(audioManager.pipelineA[0].st, '');
    history.redo();
    const restored = audioManager.pipelineA[0];
    assert.notEqual(restored, plugin);
    assert.equal(restored.st, plugin.st);
    assert.equal(Buffer.compare(Buffer.from(restored.getStateBytes()), Buffer.from(body)), 0);
    assert.equal(restored._stateRev > 0, true, 'the restored body is sent to the engine');
});

test('a program change records one Undo entry; Reset and plain fetches record none', () => {
    const { window, posted, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const ui = plugin.createUI();
    const { history } = historyFor(window, Vst3, plugin);
    const deliver = data => plugin._handleMessage({ currentTarget: port, data });
    deliver({ type: 'pluginHostParams', id: 7, editor: false, params: [], programs: { pid: 6, names: ['One', 'Two'] } });
    const program = ui.find(el => el.tagName === 'SELECT');
    program.value = '1';
    program.fire('change');
    const { requestId } = posted.at(-1);
    deliver(bodyMessage(plugin, new TextEncoder().encode('program'), { reason: 'fetch', requestId }));
    assert.equal(history.history.length, 2);
    deliver(bodyMessage(plugin, new TextEncoder().encode('drift'), { reason: 'fetch', requestId: requestId + 1 }));
    assert.equal(atob(plugin.st), 'drift');
    assert.equal(history.history.length, 2, 'a fetch before saving is not an edit');

    plugin.setParameters(JSON.parse(JSON.stringify(plugin.defaultParameters ?? { st: '' })));
    history.saveState();
    assert.equal(history.history.length, 3, 'Reset records its own entry');
    deliver(bodyMessage(plugin, new TextEncoder().encode('default'), { reason: 'reset' }));
    assert.equal(atob(plugin.st), 'default');
    assert.equal(history.history.length, 3, 'the default body that follows Reset adds no entry');
});

test('an edited body notifies snapshot listeners once; a plain fetch does not', () => {
    const { window, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    let notified = 0;
    plugin.addWasmAssetSnapshotChangeListener(() => notified++);
    const deliver = data => plugin._handleMessage({ currentTarget: port, data });
    deliver(bodyMessage(plugin, new TextEncoder().encode('edited')));
    assert.equal(notified, 1);
    deliver(bodyMessage(plugin, new TextEncoder().encode('edited')));
    assert.equal(notified, 1, 'an unchanged body does not notify');
    deliver(bodyMessage(plugin, new TextEncoder().encode('fetched'), { reason: 'fetch', requestId: 99 }));
    assert.equal(notified, 1, 'a plain fetch does not notify');
});

test('a fetch waits for its own answer, gives up after a timeout and skips idle nodes', async () => {
    const { window, posted, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    assert.equal(Vst3.refreshStateBodies([{ name: 'Gain' }]), null);
    await plugin.fetchStateBody(10);
    assert.equal(posted.some(message => message.type === 'pluginHostFetchState'), false, 'a node that is not running is not asked');

    plugin._handleMessage({ currentTarget: port, data: { type: 'pluginHostState', id: 7, branch: 0, state: 'ready' } });
    let settled = false;
    const fetching = Vst3.refreshStateBodies([plugin]).then(() => { settled = true; });
    const { requestId } = posted.at(-1);
    plugin._handleMessage({ currentTarget: port,
        data: bodyMessage(plugin, new TextEncoder().encode('late'), { reason: 'fetch', requestId: requestId - 1 }) });
    await Promise.resolve();
    assert.equal(settled, false, 'another request does not settle the wait');
    plugin._handleMessage({ currentTarget: port,
        data: bodyMessage(plugin, new TextEncoder().encode('fresh'), { reason: 'fetch', requestId }) });
    await fetching;
    assert.equal(atob(plugin.st), 'fresh');

    await plugin.fetchStateBody(10);
    assert.equal(atob(plugin.st), 'fresh', 'a timed-out fetch keeps the last body');
});

test('user presets are kept per class and carry a freshly fetched body', async () => {
    const { window, posted, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    plugin.setParameters({ st: btoa('stale') });
    plugin._handleMessage({ currentTarget: port, data: { type: 'pluginHostState', id: 7, branch: 0, state: 'ready' } });
    const keys = [];
    let saved = null;
    const store = {
        async getForPlugin(key) { keys.push(key); return {}; },
        async save(key, name, params) { saved = { key, name, params }; return true; }
    };
    const provider = new PluginPresetProvider({ audioManager: { pipeline: [plugin] } }, plugin, store);
    await provider.listUserPresetNames();
    assert.deepEqual(keys, [`VST 3:${CID}`]);
    const saving = provider.saveUserPreset('Warm');
    await Promise.resolve();
    const { requestId } = posted.at(-1);
    plugin._handleMessage({ currentTarget: port,
        data: bodyMessage(plugin, new TextEncoder().encode('current'), { reason: 'fetch', requestId }) });
    assert.equal(await saving, true);
    assert.equal(saved.key, `VST 3:${CID}`);
    assert.equal(atob(saved.params.st), 'current');
    assert.equal(saved.params.cid, CID);
});
test('an Undo copy whose body left the store keeps the current body instead of the default', t => {
    const { window, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const { history, audioManager } = historyFor(window, Vst3, plugin);
    plugin._handleMessage({ currentTarget: port, data: bodyMessage(plugin, new TextEncoder().encode('first')) });
    plugin._handleMessage({ currentTarget: port, data: bodyMessage(plugin, new TextEncoder().encode('second')) });
    const filler = createNode(window);
    for (let i = 0; i < 200; i++) filler.setParameters({ st: btoa(`filler ${i}`) });
    const warn = t.mock.method(console, 'warn', () => {});
    history.undo();
    const restored = audioManager.pipelineA[0];
    assert.equal(atob(restored.st), 'second', 'the body of the node being replaced is kept');
    assert.equal(restored.cid, CID);
    assert.equal(warn.mock.callCount(), 1);
    history.undo();
    assert.equal(audioManager.pipelineA[0].st, '', 'the entry before any body really had none');
});

test('Undo reopens an open editor once on the new host but not one the user closed', () => {
    const { window, posted, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const ui = plugin.createUI();
    const { history, audioManager } = historyFor(window, Vst3, plugin);
    const deliver = (node, data) => node._handleMessage({ currentTarget: port, data: { branch: 0, id: node.id, ...data } });
    const opens = id => posted.filter(m => m.type === 'pluginHostEditor' && m.id === id && m.open).length;
    deliver(plugin, { type: 'pluginHostState', state: 'ready' });
    button(ui, 'Editor').fire('click');
    deliver(plugin, bodyMessage(plugin, new TextEncoder().encode('edited')));
    assert.equal(history.history.length, 2);

    history.undo();
    const restored = audioManager.pipelineA[0];
    assert.notEqual(restored, plugin);
    assert.equal(opens(8), 0, 'the editor waits for the new host');
    deliver(restored, { type: 'pluginHostState', state: 'ready' });
    assert.equal(opens(8), 1);
    deliver(restored, { type: 'pluginHostState', state: 'recovered' });
    assert.equal(opens(8), 1, 'the editor is reopened only once');

    deliver(restored, { type: 'pluginHostEditorClosed' });
    history.redo();
    deliver(audioManager.pipelineA[0], { type: 'pluginHostState', state: 'ready' });
    assert.equal(opens(8), 1, 'an editor the user closed stays closed');
});

test('a Double Blind Test closes an open editor and reopens it afterwards, but not a closed one', () => {
    const { window, posted, port } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const plugin = createNode(window);
    const ui = plugin.createUI();
    const deliver = data => plugin._handleMessage({ currentTarget: port, data: { branch: 0, id: plugin.id, ...data } });
    const editor = () => posted.filter(m => m.type === 'pluginHostEditor').map(m => m.open);
    deliver({ type: 'pluginHostState', state: 'ready' });
    button(ui, 'Editor').fire('click');
    plugin.setBlindTestHidden(true);
    plugin.setBlindTestHidden(false);
    assert.deepEqual(editor(), [true, false, true]);

    deliver({ type: 'pluginHostEditorClosed' });
    plugin.setBlindTestHidden(true);
    plugin.setBlindTestHidden(false);
    assert.deepEqual(editor(), [true, false, true], 'a closed editor stays closed');
});

test('a VST 3 node resets on resume after a skipped span', () => {
    const { window } = nativeWindow();
    load(window);
    const plugin = createNode(window);
    assert.equal(analyzeTemporalCapabilities([plugin]).capabilities[0].capability, 'reset-on-resume');
});

test('blind testing starts only once the VST 3 nodes of both pipelines have loaded', async () => {
    const { window } = nativeWindow();
    const Vst3 = load(window);
    window.HostedPlugin.catalog = { classes: [ENTRY] };
    const data = createNode(window).getWorkletPluginData();
    const configured = [];
    const manager = Object.assign(Object.create(NativeAudioManager.prototype), {
        engineEvents: new EventTarget(), engineLifetime: new AbortController(), endpoints: [], ready: [],
        parallelRequest: 0, dspCapabilities: {}, audioContext: { sampleRate: 48000 }, preferences: {},
        pipelineA: [], pipelineB: [], getOutputChannelCount: () => 2,
        makeEndpoint(branch) {
            manager.endpoints[branch] = { port: new EnginePort(manager, branch) };
            return manager.endpoints[branch];
        },
        request: async () => ({}),
        send(message) {
            if (message.type !== 'configurePipeline') return;
            configured.push(message.branch);
            queueMicrotask(() => manager.receive({ type: 'pipelineApplied', branch: message.branch, revision: message.revision }));
        },
        _createParallelBranchSnapshot: () => ({ pipelineA: { pluginData: [data], plugins: [] },
            pipelineB: { pluginData: [data], plugins: [] } }),
        _createParallelDspBarrier: () => ({}), _settleParallelDspBarrier() {}, _postNetworkOutputSendPaused() {},
        _waitForParallelBranchAssets: async () => true, _isParallelBranchSnapshotCurrent: () => true,
        _alignParallelPipelineLatency: async () => true, _syncWasmAssetMembership() {},
        _prepareWasmAssetMapsForTarget: async () => ({ assetMaps: new Map() }), _replayPipelineWasmAssets: () => new Set()
    });
    Object.defineProperty(manager, 'workletNode', { value: manager.makeEndpoint(0) });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const state = (branch, value) => manager.receive({ type: 'pluginHostState', id: data.id, branch, state: value, latency: 0, tail: 0 });

    let started = null;
    manager.enableParallelPipelines('A').then(result => { started = result; });
    await flush();
    assert.deepEqual(configured.sort(), [0, 1]);
    state(0, 'loading');
    state(1, 'loading');
    await flush();
    assert.equal(started, null, 'loading nodes hold both branches');
    state(0, 'ready');
    await flush();
    assert.equal(started, null, 'the B host is still loading');
    state(1, 'ready');
    await flush();
    assert.equal(started, true);
    assert.equal(manager._parallelActive, true);
});

test('file processing asks first only with the standard driver and an enabled VST 3 node', () => {
    const asked = [];
    const { window } = nativeWindow({
        electronAPI: { pluginHostV1: {}, audioEngine: { startupDriver: () => 'web' } },
        confirm: message => { asked.push(message); return false; }
    });
    const Vst3 = load(window);
    const plugin = createNode(window);
    const other = { enabled: true };
    assert.equal(Vst3.confirmFileProcessing([other]), true);
    plugin.enabled = false;
    assert.equal(Vst3.confirmFileProcessing([other, plugin]), true);
    plugin.enabled = true;
    assert.equal(Vst3.confirmFileProcessing([other, plugin]), false, 'Cancel stops the processing');
    assert.deepEqual(asked, ['VST 3 plug-ins are skipped when processing files with this audio driver.']);
    window.HostedPlugin._startupDriver = 'wasapi';
    assert.equal(Vst3.confirmFileProcessing([plugin]), true, 'native drivers process VST 3 nodes');
    assert.equal(asked.length, 1);
});
test('pipeline analysis passes a VST 3 node through without asking under the standard driver', async () => {
    const { window } = nativeWindow({
        electronAPI: { pluginHostV1: {}, audioEngine: { startupDriver: () => 'web' } },
        confirm: () => assert.fail('analysis never asks')
    });
    load(window);
    const plugin = createNode(window);
    const audioManager = {
        currentPipeline: 'A',
        masterBypass: false,
        contextManager: { audioContext: { sampleRate: 48000, destination: { channelCount: 2 } } },
        getCurrentPipeline: () => [plugin],
        getEnabledDspTypes: () => [],
        dspModuleInfo: null
    };
    const workletSync = {
        preparePluginData: entry => ({ ...entry.getWorkletPluginData(), type: 'Vst3Plugin', enabled: entry.enabled })
    };
    const result = await buildPipelineAnalyzerSnapshot({
        audioManager,
        workletSync,
        configuration: { inputChannel: 0, slots: [{ enabled: true, channel: 0, measurementId: null, pointId: null }] },
        resolveRequirements: getPipelineAnalysisRequirements,
        isCurrent: () => true
    });
    assert.deepEqual(result.snapshot.processors.map(entry => [entry.pluginType, entry.processor]), [['Vst3Plugin', 'return data;']]);
});
