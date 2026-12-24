import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { bindNumberInput } from '../../js/ui/range-fill.js';
import {
  getPluginExecutionChannelMode,
  getPluginExecutionUnsupportedReason
} from '../../js/audio/plugin-execution-capabilities.js';
import { createFakeDocument, FakeElement } from '../helpers/fake-dom.mjs';

const type = 'PitchCorrectionPlugin';
const document = createFakeDocument();
document.createElement = tag => {
  const element = new FakeElement(tag, document);
  element.querySelectorAll = selector => element.children.flatMap(child => [
    ...(child.tagName.toLowerCase() === selector ? [child] : []), ...child.querySelectorAll(selector)
  ]);
  element.insertBefore = (child, reference) => {
    const index = element.children.indexOf(reference);
    assert.notEqual(index, -1);
    child.parentNode = element;
    element.children.splice(index, 0, child);
    return child;
  };
  return element;
};
const context = vm.createContext({
  window: { dspParamPackers: DSP_PARAM_PACKERS },
  bindEffeTuneNumberInput: bindNumberInput,
  document,
  Float32Array,
  MutationObserver: class { observe() {} disconnect() {} }
});
for (const file of ['plugin-base.js', 'key-mode-plugin.js', 'modulation/pitch_correction.js']) {
  const source = readFileSync(new URL(`../../plugins/${file}`, import.meta.url), 'utf8');
  vm.runInContext(source, context, { filename: file });
}

test('Pitch Correction presets progress from natural to fast and hard while retaining tuning', () => {
  const Plugin = context.window.PitchCorrectionPlugin;
  const presets = Plugin.getSystemPresetGroups()[0].presets;
  assert.deepEqual(Array.from(presets, ({ id, label, params }) => ({ id, label, params: { ...params } })), [
    { id: 'natural', label: 'Natural', params: { am: 100, sp: 250, sc: 'Chromatic' } },
    { id: 'fast-tune', label: 'Fast Tune', params: { am: 100, sp: 5, sc: 'Chromatic' } },
    { id: 'hard-tune', label: 'Hard Tune', params: { am: 100, sp: 0, sc: 'Auto' } }
  ]);
  const plugin = new Plugin();
  plugin.setParameters({ ky: 'D', rf: 442, mv: 16, mw: 4 });
  for (const preset of presets) {
    plugin.setParameters(preset.params);
    assert.equal(plugin.getParameters().ky, 'D');
    assert.equal(plugin.getParameters().rf, 442);
    assert.equal(plugin.getParameters().mv, 16);
    assert.equal(plugin.getParameters().mw, 4);
  }
});

test('Pitch Correction packs its controls and disables Key for Chromatic and Auto', async () => {
  const plugin = new context.window.PitchCorrectionPlugin();
  const packer = DSP_PARAM_PACKERS.get(type);
  const ui = plugin.createUI();
  assert.deepEqual({ ...plugin.getParameters() }, { type, am: 100, sp: 250, sc: 'Chromatic', ky: 'C', rf: 440, mv: 8, mw: 2, enabled: true });
  assert.deepEqual(ui.children.slice(0, 7).map(row => row.children[0].textContent),
    ['Amount (%):', 'Speed (ms):', 'Scale:', 'Key:', 'Reference (Hz):', 'Max Voices:', 'Max Warps:']);
  const reference = ui.children[4].querySelectorAll('input');
  assert.deepEqual(reference.map(input => Number(input.step)), [0.1, 0.1]);
  const [slider, number] = reference;
  slider.value = '441.9';
  slider.dispatchEvent('input');
  assert.equal(Number(number.value), 441.9);
  number.value = '442.1';
  number.dispatchEvent('input');
  assert.equal(Number(slider.value), 442.1);
  plugin.setSerializedParameters({ rf: plugin.getParameters().rf });
  assert.equal(plugin.getParameters().rf, 442.1);
  assert.equal(plugin.getWorkletPluginData().wasmParams[4], Math.fround(442.1));
  const scale = ui.children[2].lastElementChild;
  const keys = ui.children[3].querySelectorAll('input');
  assert.equal(keys.length, 12);
  assert.equal(keys.every(key => key.disabled), true);
  assert.deepEqual(scale.children.map(option => option.value), [
    'Chromatic', 'Auto', 'Ionian', 'Dorian', 'Phrygian', 'Lydian', 'Mixolydian', 'Aeolian',
    'Locrian', 'Harmonic Minor', 'Melodic Minor (Ascending)'
  ]);
  for (const [index, option] of scale.children.entries()) {
    plugin.setParameters({ am: 75, sp: 3, sc: option.value, ky: 'F#', rf: 442 });
    const payload = plugin.getWorkletPluginData();
    assert.equal(payload.wasmParamsHash, packer.hash);
    assert.deepEqual(Array.from(payload.wasmParams), [75, 3, index, 6, 442, 8, 2]);
    assert.equal(keys.every(key => key.disabled === (index < 2)), true);
    assert.equal(keys[6].checked, true);
    assert.equal(scale.value, option.value);
  }
  plugin.setParameters({ am: -1, sp: 501, rf: 100, mv: 0, mw: 9, sc: 'invalid', ky: '' });
  assert.deepEqual({ ...plugin.getParameters() }, { type, am: 0, sp: 500, sc: 'Melodic Minor (Ascending)', ky: 'F#', rf: 400, mv: 1, mw: 7, enabled: true });
  plugin.setParameters({ mv: 40, mw: 0 });
  assert.deepEqual(Array.from(plugin.getWorkletPluginData().wasmParams).slice(-2), [32, 0]);
  plugin.setSerializedParameters({ am: 90, ky: 'A' });
  assert.deepEqual({ ...plugin.getParameters() }, { type, am: 90, sp: 250, sc: 'Chromatic', ky: 'A', rf: 440, mv: 8, mw: 2, enabled: true });
});

test('Pitch Correction reports Auto key and latency, and supports mono or stereo-pair routing', () => {
  let receive;
  context.window.dspTelemetryHub = { subscribe(id, frameType, handler) {
    assert.deepEqual([id, frameType], [7, 36]);
    receive = handler;
    return () => { receive = null; };
  } };
  const plugin = new context.window.PitchCorrectionPlugin();
  plugin.id = 7;
  const ui = plugin.createUI();
  const status = ui.lastElementChild;
  assert.equal(status.textContent, 'Latency: —');
  plugin.setParameters({ sc: 'Auto' });
  receive({ formatVersion: 1, payload: new DataView(Uint32Array.of(48000, 11264, 21).buffer) });
  assert.equal(status.textContent, 'Latency: 234.7 ms · Key: A Minor');
  plugin.setParameters({ sc: 'Chromatic' });
  assert.equal(status.textContent, 'Latency: 234.7 ms');
  for (const [sampleRate, route, channels, reason] of [
    [44100, null, 1, null], [48000, '34', 4, null], [384000, null, 2, null],
    [32000, null, 2, 'unsupportedSampleRate'], [48000, 'L', 2, 'unsupportedChannelMode'],
    [48000, 'A', 2, 'unsupportedChannelMode']
  ]) {
    const channelMode = getPluginExecutionChannelMode(route, channels);
    assert.equal(getPluginExecutionUnsupportedReason(plugin, { sampleRate, channelMode }), reason);
  }
  plugin.onMessage({ type: 'dspExecutionState', pluginId: 7, pluginType: type,
    validated: true, state: 'bypassed', reason: 'unsupportedChannelMode' });
  assert.match(status.textContent, /stereo pair or use mono output/);
  plugin.cleanup();
  assert.equal(receive, null);
  delete context.window.dspTelemetryHub;
});
