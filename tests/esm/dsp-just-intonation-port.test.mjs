import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { DSP_AUTOMATION_CATALOG, DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import {
  getPluginExecutionCapabilities,
  getPluginExecutionChannelMode,
  getPluginExecutionUnsupportedReason
} from '../../js/audio/plugin-execution-capabilities.js';

const type = 'JustIntonationPlugin';
const pluginContext = vm.createContext({
  window: { dspParamPackers: DSP_PARAM_PACKERS },
  document: {},
  Float32Array,
  MutationObserver: class { observe() {} }
});
for (const file of ['plugin-base.js', 'key-mode-plugin.js', 'modulation/just_intonation.js']) {
  const source = readFileSync(new URL(`../../plugins/${file}`, import.meta.url), 'utf8');
  vm.runInContext(source, pluginContext, { filename: file });
}

test('Just Intonation passes the generated Key and Mode parameters to WASM', () => {
  const plugin = new pluginContext.window.JustIntonationPlugin();
  const [key, mode] = DSP_AUTOMATION_CATALOG[type];
  assert.equal(mode.default, 'Auto');
  assert.deepEqual(Array.from(DSP_PARAM_PACKERS.get(type).pack({})), [0, 2]);
  assert.deepEqual({ ...plugin.getParameters() }, { type, ky: key.default, md: mode.default, enabled: true });
  for (const [keyIndex, ky] of key.values.entries()) {
    for (const [modeIndex, md] of mode.values.entries()) {
      plugin.setParameters({ ky, md });
      const payload = plugin.getWorkletPluginData();
      assert.equal(payload.wasmParamsHash, DSP_PARAM_PACKERS.get(type).hash);
      assert.deepEqual(Array.from(payload.wasmParams), [keyIndex, modeIndex]);
    }
  }

  const restored = new pluginContext.window.JustIntonationPlugin();
  restored.setSerializedParameters(plugin.getSerializableParameters());
  assert.deepEqual({ ...restored.getParameters() }, { type, ky: 'B', md: 'Auto', enabled: true });
  plugin.setParameters({ md: 'Minor' });
  plugin.setParameters({ ky: 'Db', md: 'minor', enabled: false });
  assert.deepEqual({ ...plugin.getParameters() }, { type, ky: 'B', md: 'Minor', enabled: false });
});

test('Just Intonation requires WASM and bypasses unsupported host configurations', () => {
  const plugin = new pluginContext.window.JustIntonationPlugin();
  const capabilities = getPluginExecutionCapabilities(plugin);
  assert.equal(capabilities.requiresWasm, true);
  assert.deepEqual(Array.from(capabilities.supportedSampleRates), [48000, 96000]);
  assert.equal(plugin.getTemporalCapability(), 'reset-on-resume');
  const data = Float32Array.of(-0.5, 0.75);
  assert.equal(plugin.executeProcessor({}, data, {}, 0), data);

  for (const [sampleRate, route, outputCount, reason] of [
    [48000, null, 1, null],
    [96000, '34', 4, null],
    [44100, null, 2, 'unsupportedSampleRate'],
    [96000, 'L', 2, 'unsupportedChannelMode'],
    [96000, 'A', 2, 'unsupportedChannelMode']
  ]) {
    const channelMode = getPluginExecutionChannelMode(route, outputCount);
    assert.equal(getPluginExecutionUnsupportedReason(plugin, { sampleRate, channelMode }), reason);
  }
});
