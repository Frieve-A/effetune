import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { audioManagerLiveMidiMethods, isMidiTarget } from '../../js/audio/audio-manager-live-midi.js';
import { midiPlaybackMethods } from '../../js/ui/audio-player/midi-playback.js';

// A VST 3 instrument is a live MIDI and SMF target whose readiness follows the engine's
// runtime state; it has no asset (plan 2.2, 2.3, H-17, ruling 16).
const [baseSource, hostedSource, pluginSource, auSource] = await Promise.all([
    fs.readFile(new URL('../../plugins/plugin-base.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../plugins/hosted-plugin.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../plugins/vst3/vst3_plugin.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../../plugins/au/au_plugin.js', import.meta.url), 'utf8')
]);
const CID = 'EFFE7E03000000000000000000000001';
const ENTRY = { cid: CID, format: 'vst3', name: 'Test Instrument', vendor: 'Test Vendor', version: '1.0.0', kind: 'inst' };

// The real Vst3Plugin on a native engine port, and an audio manager with the live MIDI methods.
function harness(entry = ENTRY) {
    const posted = [];
    const port = { postMessage: message => posted.push(structuredClone(message)), addEventListener() {}, removeEventListener() {} };
    const node = { port };
    const window = { electronAPI: { pluginHostV1: {}, audioEngine: { startupDriver: () => 'wasapi' } }, workletNode: node };
    globalThis.window = window;
    vm.runInContext(`${baseSource}\n${hostedSource}\n${pluginSource}\n${auSource}`, vm.createContext({
        window, document: { createElement: () => ({}), querySelector: () => null }, console, setTimeout, clearTimeout,
        atob, btoa, ArrayBuffer, Uint8Array, performance, MutationObserver: class { observe() {} disconnect() {} }
    }));
    window.HostedPlugin.catalog = { classes: [entry] };
    const Plugin = entry.format === 'au' ? window.AuPlugin : window.Vst3Plugin;
    const plugin = new Plugin();
    plugin.id = 7;
    plugin.applyCatalogEntry(entry);
    plugin._setupMessageHandler();
    const manager = Object.assign(Object.create(audioManagerLiveMidiMethods), {
        _getActiveDspWorklets: () => [node],
        _isActiveDspWorklet: candidate => candidate === node,
        _wasmAssetMembershipByNode: new Map([[node, new Map([[plugin.id, plugin]])]])
    });
    window.audioManager = manager;
    const player = Object.assign(Object.create(midiPlaybackMethods), { audioManager: manager });
    const state = value => plugin._handleMessage({ data: { type: 'pluginHostState', id: 7, branch: 0, state: value }, currentTarget: port });
    const sent = type => posted.filter(message => message.type === type);
    return { plugin, manager, player, state, sent };
}

test('a VST 3 instrument is a MIDI target and an effect is not', () => {
    const { plugin, manager, player } = harness();
    assert.equal(isMidiTarget(plugin), true);
    assert.deepEqual(manager._liveMidiTargets().map(({ id, token, ready }) => ({ id, token, ready })),
        [{ id: 7, token: 0, ready: false }]);
    assert.deepEqual([...player.getMidiInstrumentTargets()].map(target => target.plugin), [plugin]);
    const effect = harness({ ...ENTRY, kind: 'fx' });
    assert.equal(isMidiTarget(effect.plugin), false);
    assert.deepEqual(effect.manager._liveMidiTargets(), []);
    assert.deepEqual([...effect.player.getMidiInstrumentTargets()], []);
});

test('live MIDI and SMF readiness follow the runtime state', () => {
    const { manager, player, state, sent } = harness();
    manager.setLiveMidiInputSource('Virtual MIDI');
    assert.equal(sent('midiInputConfigure').length, 1);
    assert.equal(sent('midiInputState').length, 0, 'a host that is not running takes no channel state');
    assert.equal(player.hasHealthyMidiInstruments(), false);
    state('ready');
    assert.equal(manager._liveMidiTargets()[0].ready, true);
    assert.equal(player.hasHealthyMidiInstruments(), true);
    assert.deepEqual(sent('midiInputState').map(({ pluginId, token }) => ({ pluginId, token })), [{ pluginId: 7, token: 0 }],
        'a started instrument takes the channel state');
    state('loading');
    assert.equal(manager._liveMidiTargets()[0].ready, false);
    assert.equal(player.hasHealthyMidiInstruments(), false);
    state('recovered');
    assert.equal(sent('midiInputState').length, 2, 'a restarted instrument takes the channel state again');
    assert.equal(player.hasHealthyMidiInstruments(), true);
});


test('an Audio Unit instrument uses the same live and score MIDI routing as VST 3', () => {
    const { plugin, manager, player, state } = harness({ ...ENTRY, format: 'au', cid: '61756D754574496E45745473' });
    state('ready');
    assert.equal(isMidiTarget(plugin), true);
    assert.deepEqual(manager._liveMidiTargets().map(({ id, ready }) => ({ id, ready })), [{ id: 7, ready: true }]);
    assert.deepEqual([...player.getMidiInstrumentTargets()].map(target => target.plugin), [plugin]);
});
