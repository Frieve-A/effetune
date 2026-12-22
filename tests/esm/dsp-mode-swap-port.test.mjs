import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { DSP_AUTOMATION_CATALOG, DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import {
  getPluginExecutionChannelMode,
  getPluginExecutionUnsupportedReason
} from '../../js/audio/plugin-execution-capabilities.js';
import { PluginPresetProvider } from '../../js/ui/pipeline/plugin-preset-dialog.js';
import { createFakeDocument, FakeElement } from '../helpers/fake-dom.mjs';

const type = 'ModeSwapPlugin';
const scaleDefaults = { cv: 'Swap', fs: 0, ts: 14 };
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
  document,
  Float32Array,
  MutationObserver: class { observe() {} disconnect() {} }
});
for (const file of ['plugin-base.js', 'key-mode-plugin.js', 'modulation/mode_swap.js', 'modulation/just_intonation.js']) {
  const source = readFileSync(new URL(`../../plugins/${file}`, import.meta.url), 'utf8');
  vm.runInContext(source, context, { filename: file });
}

test('Mode Swap packs its enums and disables controls when they do not affect output', async () => {
  const plugin = new context.window.ModeSwapPlugin();
  const [inputMode, key, minorScale] = DSP_AUTOMATION_CATALOG[type];
  const packer = DSP_PARAM_PACKERS.get(type);
  const ui = plugin.createUI();
  const [, modeRadios, keyRadios, scaleRadios] = ui.children.map(row => row.querySelectorAll('input'));
  assert.deepEqual({ ...plugin.getParameters() }, { type, im: 'Auto', ky: 'C', ms: 'Natural', ...scaleDefaults, enabled: true });
  assert.deepEqual(modeRadios.map(radio => radio.value), ['Auto', 'Major', 'Minor']);
  assert.equal(keyRadios.length, 12);
  assert.deepEqual(scaleRadios.map(radio => radio.value), ['Natural', 'Harmonic', 'Melodic']);
  assert.notEqual(packer.hash, 0x3c22b172);
  for (const [modeIndex, im] of inputMode.values.entries()) {
    for (const [keyIndex, ky] of key.values.entries()) {
      for (const [scaleIndex, ms] of minorScale.values.entries()) {
        plugin.setParameters({ im, ky, ms });
        const payload = plugin.getWorkletPluginData();
        assert.equal(payload.wasmParamsHash, packer.hash);
        assert.deepEqual(Array.from(payload.wasmParams), [modeIndex, keyIndex, scaleIndex, 0, 0, 14]);
        assert.equal(modeRadios[modeIndex].checked, true);
        assert.equal(keyRadios[keyIndex].checked, true);
        assert.equal(scaleRadios[scaleIndex].checked, true);
        assert.equal(keyRadios.every(radio => radio.disabled === (im === 'Auto')), true);
        assert.equal(scaleRadios.every(radio => radio.disabled === (im === 'Minor')), true);
      }
    }
  }
  plugin.setParameters({ im: 'minor', ky: 'Db', ms: 'harmonic', enabled: false });
  assert.deepEqual({ ...plugin.getParameters() }, { type, im: 'Minor', ky: 'B', ms: 'Melodic', ...scaleDefaults, enabled: false });
  plugin.setParameters({ im: 'Major' });
  assert.equal(scaleRadios[2].checked, true);
  assert.equal(scaleRadios.every(radio => !radio.disabled), true);
  scaleRadios[1].checked = true;
  await scaleRadios[1].dispatchEvent('change');
  assert.equal(plugin.getParameters().ms, 'Harmonic');
  assert.equal(scaleRadios[2].checked, false);
});

test('Scales edits and restores every degree without changing the inactive Swap settings', async () => {
  const plugin = new context.window.ModeSwapPlugin();
  const [conversion, mode, key, minor, from, to] = plugin.createUI().children;
  const [fromSelect] = from.querySelectorAll('select');
  const [toSelect] = to.querySelectorAll('select');
  assert.ok(from.hidden && to.hidden && fromSelect.disabled && toSelect.disabled);
  const choose = async radio => {
    radio.checked = true;
    await radio.dispatchEvent('change');
  };
  plugin.setParameters({ im: 'Minor', ky: 'G', ms: 'Harmonic' });
  await choose(conversion.querySelectorAll('input')[1]);
  assert.ok(!from.hidden && !to.hidden && !fromSelect.disabled && !toSelect.disabled);
  assert.ok(mode.querySelectorAll('input').every(radio => radio.disabled));
  assert.ok(minor.querySelectorAll('input').every(radio => radio.disabled));
  assert.ok(key.querySelectorAll('input').every(radio => !radio.disabled));
  assert.deepEqual(fromSelect.children.slice(0, 9).map(option => [option.textContent, Number(option.value)]), [
    ['Ionian', 0], ['Dorian', 10], ['Phrygian', 15], ['Lydian', 16], ['Mixolydian', 8],
    ['Aeolian', 14], ['Locrian', 47], ['Harmonic Minor', 6], ['Melodic Minor (Ascending)', 2]
  ]);
  toSelect.value = '6';
  await toSelect.dispatchEvent('change');
  const editor = from.lastElementChild;
  editor.open = true;
  const groups = editor.children.slice(1).map(group => group.querySelectorAll('input'));
  for (let code = 0; code < 48; ++code) {
    plugin.setParameters({ fs: code });
    assert.equal(fromSelect.value, String(code));
    const positions = [code & 1, (code >> 1) & 1, code >> 4, (code >> 2) & 1, (code >> 3) & 1];
    for (const [i, radios] of groups.entries()) {
      assert.deepEqual(radios.map(radio => radio.checked), radios.map((_, j) => j === positions[i]));
    }
    assert.deepEqual(Array.from(plugin.getWorkletPluginData().wasmParams), [2, 7, 1, 1, code, 6]);
  }
  await choose(groups[2][1]);
  assert.equal(plugin.fs, 31);
  assert.equal(fromSelect.lastElementChild.textContent, 'Custom · 1 ♭2 ♭3 ♯4 5 ♭6 ♭7');
  await choose(groups[2][0]);
  assert.equal(fromSelect.value, '15');
  assert.equal(fromSelect.children.length, 9);
  assert.equal(editor.open, true);
  plugin.setParameters({ cv: 'Custom', fs: 48, ts: 0.1 });
  plugin.setParameters({ fs: -1, ts: '4' });
  assert.deepEqual(Array.from(plugin.getWorkletPluginData().wasmParams), [2, 7, 1, 1, 15, 6]);
  await choose(conversion.querySelectorAll('input')[0]);
  assert.ok(from.hidden && to.hidden && from.querySelectorAll('input').every(radio => radio.disabled));
  assert.deepEqual(Array.from(plugin.getWorkletPluginData().wasmParams), [2, 7, 1, 0, 15, 6]);
});

test('Mode Swap applies old and new individual presets to the current effect', async () => {
  const plugin = new context.window.ModeSwapPlugin();
  const ui = plugin.createUI();
  const scaleRadios = ui.children[3].querySelectorAll('input');
  const presets = { Legacy: { im: 'Major', ky: 'C' } };
  let packed;
  const provider = new PluginPresetProvider({
    updateWorkletPlugin(effect) {
      packed = Array.from(effect.getWorkletPluginData().wasmParams);
    }
  }, plugin, {
    async getForPlugin() { return presets; },
    async save(_key, name, parameters) {
      presets[name] = parameters;
      return true;
    }
  });

  const current = { im: 'Major', ky: 'F#', ms: 'Melodic', cv: 'Scales', fs: 10, ts: 6 };
  plugin.setParameters(current);
  assert.equal(await provider.saveUserPreset('Current'), true);
  assert.deepEqual(presets.Current, current);

  assert.equal(await provider.applyUserPreset('Legacy'), true);
  assert.deepEqual({ ...plugin.getParameters() }, { type, im: 'Major', ky: 'C', ms: 'Natural', ...scaleDefaults, enabled: true });
  assert.deepEqual(scaleRadios.map(radio => radio.checked), [true, false, false]);
  assert.deepEqual(packed, [1, 0, 0, 0, 0, 14]);
  assert.equal(ui.children[4].hidden, true);

  assert.equal(await provider.applyUserPreset('Current'), true);
  assert.deepEqual({ ...plugin.getParameters() }, { type, ...current, enabled: true });
  assert.deepEqual(scaleRadios.map(radio => radio.checked), [false, false, true]);
  assert.deepEqual(packed, [1, 6, 2, 1, 10, 6]);
  assert.deepEqual(ui.querySelectorAll('select').map(select => select.value), ['10', '6']);
});

test('Mode Swap accepts supported routes and gives actionable compatibility notices', () => {
  const plugin = new context.window.ModeSwapPlugin();
  assert.equal(plugin.getTemporalCapability(), 'reset-on-resume');
  assert.equal(plugin.constructor.executionCapabilities.requiresWasm, true);
  assert.deepEqual(Array.from(plugin.constructor.executionCapabilities.supportedSampleRates),
    [44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]);
  const data = Float32Array.of(-0.5, 0.75);
  assert.equal(plugin.executeProcessor({}, data, {}, 0), data);
  for (const [sampleRate, route, channels, reason] of [
    [44100, null, 1, null],
    [48000, '34', 4, null],
    [96000, null, 2, null],
    [384000, null, 2, null],
    [32000, null, 2, 'unsupportedSampleRate'],
    [48000, 'L', 2, 'unsupportedChannelMode'],
    [48000, 'A', 2, 'unsupportedChannelMode']
  ]) {
    const channelMode = getPluginExecutionChannelMode(route, channels);
    assert.equal(getPluginExecutionUnsupportedReason(plugin, { sampleRate, channelMode }), reason);
  }
  const ui = plugin.createUI();
  assert.deepEqual(ui.children.slice(0, 4).map(row => row.children[0].textContent),
    ['Conversion:', 'Input Mode:', 'Key:', 'Minor Scale:']);
  const status = ui.lastElementChild;
  assert.equal(status.getAttribute('role'), 'status');
  const send = (state, reason) => plugin.onMessage({ type: 'dspExecutionState', pluginId: plugin.id,
    pluginType: type, validated: true, state, reason });
  assert.equal(status.textContent, 'Latency: — · Key: —');
  send('bypassed', 'unsupportedSampleRate');
  assert.match(status.textContent, /96, 176\.4, 192, 352\.8, or 384 kHz/);
  send('bypassed', 'unsupportedChannelMode');
  assert.match(status.textContent, /stereo pair or use mono output/);
  send('active');
  assert.equal(status.textContent, 'Latency: — · Key: —');
});

test('Auto shows the detected input key alongside latency and manual modes clear it', () => {
  for (const [Plugin, field, samples, ms] of [
    [context.window.ModeSwapPlugin, 'im', 11264, '234.7'],
    [context.window.JustIntonationPlugin, 'md', 5963, '124.2']
  ]) {
    let receive;
    context.window.dspTelemetryHub = { subscribe(id, type, handler) {
      assert.deepEqual([id, type], [7, 36]);
      receive = handler;
      return () => { receive = null; };
    } };
    const plugin = new Plugin();
    plugin.id = 7;
    const ui = plugin.createUI();
    const status = ui.lastElementChild;
    const latency = `Latency: ${ms} ms`;
    const send = key => receive({ formatVersion: 1, payload: new DataView(Uint32Array.of(48000, samples, key).buffer) });
    const keyRadios = ui.children[field === 'im' ? 2 : 1].querySelectorAll('input');
    assert.equal(keyRadios.every(input => input.disabled), true);
    send(255);
    assert.equal(status.textContent, latency + ' · Key: —');
    send(0);
    assert.equal(status.textContent, latency + ' · Key: C Major');
    send(18);
    assert.equal(status.textContent, latency + ' · Key: F# Minor');
    assert.equal(plugin.getParameters().ky, 'C');
    if (field === 'im') {
      plugin.setParameters({ cv: 'Scales' });
      assert.ok(keyRadios.every(input => !input.disabled));
      send(12);
      assert.equal(status.textContent, latency);
      plugin.setParameters({ cv: 'Swap' });
      assert.equal(status.textContent, latency + ' · Key: —');
    }
    plugin.setParameters({ [field]: 'Major' });
    send(18);
    assert.equal(status.textContent, latency);
    plugin.setParameters({ [field]: 'Auto' });
    assert.equal(status.textContent, latency + ' · Key: —');
    plugin.cleanup();
    assert.equal(receive, null);
    delete context.window.dspTelemetryHub;
  }
});
