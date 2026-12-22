import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { instantiateDspBinding } from '../../js/audio/dsp-engine-binding.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { SHIPPED_ENABLED_TYPES } from '../../js/audio/dsp-rollout.js';
import { getPluginFormatUnsupportedReason } from '../../js/audio/plugin-execution-capabilities.js';
import { ParamAdapter } from '../../js/midi/param-adapter.js';
import { bindNumberInput } from '../../js/ui/range-fill.js';
import {
  applySerializedState, getSerializablePluginStateLong, getSerializablePluginStateShort
} from '../../js/utils/serialization-utils.js';
import { createFakeDocument } from '../helpers/fake-dom.mjs';

const context = vm.createContext({
  window: { dspParamPackers: DSP_PARAM_PACKERS },
  bindEffeTuneNumberInput: bindNumberInput,
  document: createFakeDocument(), Float32Array,
  MutationObserver: class { observe() {} }
});
const createElement = context.document.createElement.bind(context.document);
context.document.createElement = tag => {
  const element = createElement(tag);
  if (tag === 'canvas') {
    const noop = () => {};
    element.getContext = () => ({
      clearRect: noop, beginPath: noop, moveTo: noop, lineTo: noop, stroke: noop,
      fillText: noop, save: noop, translate: noop, rotate: noop, restore: noop
    });
  }
  return element;
};
for (const file of ['plugin-base.js', 'saturation/f0_saturation.js']) {
  vm.runInContext(readFileSync(new URL(`../../plugins/${file}`, import.meta.url), 'utf8'), context, { filename: file });
}
const { F0SaturationPlugin } = context.window;

test('F0 Saturation controls, packed parameters, automation and saved state agree', () => {
  const plugin = new F0SaturationPlugin();
  const [driveRow, biasRow, mixRow] = plugin.createUI().children;
  const adapter = new ParamAdapter();
  const packed = () => Array.from(plugin.getWorkletPluginData().wasmParams);
  assert.deepEqual(packed(), [2, 0, 50]);
  for (const control of driveRow.children.slice(1)) {
    assert.equal(Number(control.min), 1);
    assert.equal(Number(control.max), 64);
    assert.equal(Number(control.step), 0.1);
  }
  for (const control of biasRow.children.slice(1)) {
    assert.equal(Number(control.min), -0.3);
    assert.equal(Number(control.max), 0.3);
    assert.equal(Number(control.step), 0.01);
  }
  for (const [row, key, label, value] of [
    [driveRow, 'dr', 'Drive (x):', 64],
    [biasRow, 'bs', 'Bias:', -0.25],
    [mixRow, 'mx', 'Mix (%):', 75]
  ]) {
    assert.equal(adapter.apply(plugin, adapter.resolve('F0SaturationPlugin', key), value), true);
    assert.equal(row.children[0].textContent, label);
    assert.deepEqual(row.children.slice(1).map(field => Number(field.value)), [value, value]);
    assert.equal(plugin.getSerializableParameters()[key], value);
  }
  assert.deepEqual(packed(), [64, -0.25, 75]);
  plugin.setParameters({ enabled: false, inputBus: 1, outputBus: 2, channel: '34' });
  for (const serialize of [getSerializablePluginStateShort, getSerializablePluginStateLong]) {
    const state = serialize(plugin);
    plugin.setParameters({ dr: 1, bs: 0, mx: 0, enabled: true, inputBus: 0, outputBus: 0, channel: null });
    applySerializedState(plugin, state);
    assert.deepEqual(packed(), [64, -0.25, 75]);
    assert.deepEqual([plugin.enabled, plugin.inputBus, plugin.outputBus, plugin.channel], [false, 1, 2, '34']);
    assert.equal(Number(driveRow.children[2].value), 64);
    assert.equal(Number(biasRow.children[2].value), -0.25);
    assert.equal(Number(mixRow.children[2].value), 75);
  }
  assert.equal(adapter.apply(plugin, adapter.resolve('F0SaturationPlugin', 'dr'), 3.5), true);
  plugin.setParameters({ dr: Infinity, bs: NaN, mx: 150 });
  assert.deepEqual(packed(), [3.5, -0.25, 100]);
  plugin.setParameters({ dr: 100, bs: 1 });
  assert.deepEqual(packed(), [64, Math.fround(0.3), 100]);
  plugin.setParameters({ bs: -1 });
  assert.deepEqual(packed(), [64, Math.fround(-0.3), 100]);
  plugin.setSerializedParameters({ dr: -1 });
  assert.deepEqual(packed(), [1, 0, 50]);
});

test('F0 Saturation is shipped as WASM-only and reports unsupported processing', () => {
  const plugin = new F0SaturationPlugin();
  const [, , , , status] = plugin.createUI().children;
  assert.ok(SHIPPED_ENABLED_TYPES.includes('F0SaturationPlugin'));
  assert.equal(F0SaturationPlugin.executionCapabilities.requiresWasm, true);
  const dry = Float32Array.of(0.5, -0.25);
  assert.equal(plugin.executeProcessor({}, dry, {}, 0), dry);
  for (const sampleRate of [44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000]) {
    assert.equal(getPluginFormatUnsupportedReason(plugin, { sampleRate, channelCount: 1 }), null);
    assert.equal(getPluginFormatUnsupportedReason(plugin, { sampleRate, channelCount: 4 }, '34'), null);
  }
  assert.equal(getPluginFormatUnsupportedReason(plugin, { sampleRate: 32000, channelCount: 2 }), 'unsupportedSampleRate');
  for (const route of ['A', 'R']) {
    assert.equal(getPluginFormatUnsupportedReason(plugin, { sampleRate: 48000, channelCount: 2 }, route),
      'unsupportedChannelMode');
  }
  const event = { type: 'dspExecutionState', pluginId: plugin.id,
    pluginType: 'F0SaturationPlugin', validated: true };
  assert.equal(status.hidden, false);
  assert.equal(status.textContent, 'Latency: —');
  plugin.onMessage({ ...event, state: 'bypassed', reason: 'unsupportedSampleRate' });
  assert.equal(status.hidden, false);
  assert.match(status.textContent, /sample rate/);
  plugin.onMessage({ ...event, state: 'bypassed', reason: 'unsupportedChannelMode' });
  assert.match(status.textContent, /stereo pair/);
  plugin.onMessage({ ...event, state: 'active', sampleRate: 48000 });
  assert.equal(status.textContent, 'Latency: 219.3 ms');
});

test('F0 Saturation displays the actual WASM latency at each supported rate', async () => {
  const plugin = new F0SaturationPlugin();
  const [, , , , status] = plugin.createUI().children;
  const event = { type: 'dspExecutionState', pluginId: plugin.id,
    pluginType: 'F0SaturationPlugin', validated: true };
  const binding = await instantiateDspBinding(readFileSync(new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url)));
  try {
    binding.createEngine();
    for (const sampleRate of F0SaturationPlugin.executionCapabilities.supportedSampleRates) {
      assert.equal(binding.prepare(sampleRate, 2, 128, 4096), 0);
      const instance = binding.createInstance('F0SaturationPlugin');
      assert.ok(instance);
      const ms = binding.instanceLatency(instance) * 1000 / sampleRate;
      assert.ok(ms > 0);
      plugin.onMessage({ ...event, state: 'active', sampleRate });
      assert.equal(status.textContent, `Latency: ${ms.toFixed(1)} ms`);
      plugin.setParameters({ mx: 0 });
      assert.equal(status.textContent, `Latency: ${ms.toFixed(1)} ms`);
      binding.destroyInstance(instance);
    }
    plugin.onMessage({ ...event, state: 'pending' });
    assert.equal(status.textContent, 'Latency: —');
    plugin.onMessage({ ...event, validated: false, state: 'active', sampleRate: 48000 });
    assert.equal(status.textContent, 'Latency: —');
    plugin.onMessage({ ...event, state: 'active', sampleRate: 96000 });
    assert.equal(plugin.createUI().children[4].textContent, 'Latency: 220.6 ms');
  } finally {
    binding.close();
  }
});

test('F0 Saturation reads an existing latency plan before execution status arrives', () => {
  const plugin = new F0SaturationPlugin();
  plugin.id = 7;
  context.window.audioManager = { audioContext: { sampleRate: 48000 },
    dspLatencyTaps: { 7: { input: 12526, output: 2000 } } };
  try {
    const [, , , , status] = plugin.createUI().children;
    assert.equal(status.textContent, 'Latency: 219.3 ms');
    const event = { type: 'dspExecutionState', pluginId: 7, pluginType: 'F0SaturationPlugin', validated: true };
    plugin.onMessage({ ...event, state: 'pending' });
    assert.equal(status.textContent, 'Latency: —');
    plugin.onMessage({ ...event, state: 'active', sampleRate: 44100 });
    assert.equal(status.textContent, 'Latency: 225.1 ms');
  } finally {
    delete context.window.audioManager;
  }
});
