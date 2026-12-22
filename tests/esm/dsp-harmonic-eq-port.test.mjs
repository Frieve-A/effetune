import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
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
for (const file of ['plugin-base.js', 'eq/harmonic_eq.js']) {
  vm.runInContext(readFileSync(new URL(`../../plugins/${file}`, import.meta.url), 'utf8'), context, { filename: file });
}
const { HarmonicEQPlugin } = context.window;

test('Harmonic EQ maps each automated order to its control, saved field and packed gain', async () => {
  const plugin = new HarmonicEQPlugin();
  const [, gains, reset] = plugin.createUI().children;
  const rows = gains.children.flatMap(column => column.children);
  const adapter = new ParamAdapter();
  const expected = [-18, -17.5, -14, -12, -9, -6, -2, 0, 1, 2.5, 6, 7, 10, 13, 17.5, 18];
  for (const [i, value] of expected.entries()) {
    const target = adapter.resolve('HarmonicEQPlugin', 'g', i);
    const { minimum, maximum, step, default: initial } = target.descriptor;
    assert.deepEqual([minimum, maximum, step, initial], [-18, 18, 0.1, 0]);
    assert.equal(adapter.apply(plugin, target, value), true);
    assert.equal(adapter.read(plugin, target), value);
    const [label, slider, field] = rows[i].children;
    for (const control of [slider, field]) {
      assert.deepEqual([control.min, control.max, control.step].map(Number), [minimum, maximum, step]);
    }
    assert.equal(label.textContent, (i ? `H${i + 1}` : 'H1 Fundamental') + ' (dB):');
    assert.deepEqual([Number(slider.value), Number(field.value)], [value, value]);
    assert.equal(plugin.getSerializableParameters()[`g${i}`], value);
  }
  plugin.setParameters({ enabled: false, inputBus: 1, outputBus: 2, channel: '34' });
  const packed = () => Array.from(plugin.getWorkletPluginData().wasmParams);
  assert.deepEqual(packed(), expected);
  for (const serialize of [getSerializablePluginStateShort, getSerializablePluginStateLong]) {
    const state = serialize(plugin);
    await reset.dispatchEvent('click');
    assert.deepEqual(packed(), Array(16).fill(0));
    plugin.setParameters({ enabled: true, inputBus: null, outputBus: null, channel: null });
    applySerializedState(plugin, state);
    assert.deepEqual(packed(), expected);
    assert.deepEqual([plugin.enabled, plugin.inputBus, plugin.outputBus, plugin.channel], [false, 1, 2, '34']);
    assert.deepEqual(rows.map(row => Number(row.children[2].value)), expected);
  }
  plugin.setParameters({ g0: '-22', g1: 25, g15: Infinity });
  assert.deepEqual(packed(), [-18, 18, ...expected.slice(2)]);
  plugin.setSerializedParameters({ g1: 6, g15: -6 });
  assert.deepEqual(packed(), [0, 6, ...Array(13).fill(0), -6]);
});

test('Harmonic EQ requires WASM and leaves unsupported routes unprocessed', () => {
  const plugin = new HarmonicEQPlugin();
  assert.equal(HarmonicEQPlugin.executionCapabilities.requiresWasm, true);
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
});
