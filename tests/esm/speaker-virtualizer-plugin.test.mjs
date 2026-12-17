import assert from 'node:assert/strict';
import test from 'node:test';
import { HRIR_DATA } from '../../js/speaker-virtualizer/hrir-data.generated.js';
import { fdFor, SPEAKER_VIRTUALIZER_SAMPLE_RATES } from '../../js/speaker-virtualizer/config.js';
import { designSpeakerVirtualizer, findHrirOnset } from '../../js/speaker-virtualizer/design-core.js';
import { createSpeakerVirtualizerDesigner } from '../../js/speaker-virtualizer/designer.js';
import { describeEffect } from '../../js/remote/effect-describe.js';
import { createPipelineModels } from '../../extension/model.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import * as assets from '../../js/ir-library/ir-asset-payload.js';
import { estimateIrKernelCommitFootprint } from '../../js/ir-library/ir-plugin-contract.js';
import { loadFirPlugin, trueStereoAssetChannels } from '../helpers/fir-plugin-test-utils.mjs';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';

function loadPlugin(globals = {}) {
  return loadFirPlugin('spatial/speaker_virtualizer', 'SpeakerVirtualizerPlugin', {
    setTimeout: () => 1, clearTimeout() {}, ...globals
  });
}

function runtime(design = config => designSpeakerVirtualizer(config, HRIR_DATA), close = () => {}) {
  return {
    ...assets, estimateIrKernelCommitFootprint,
    createSpeakerVirtualizerDesigner: () => ({ design, close })
  };
}

test('presets round-trip bundled head and design controls while delay stays derived', async t => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  const restored = new Plugin();
  t.after(() => { plugin.cleanup(); restored.cleanup(); });
  assert.deepEqual([...Plugin.executionCapabilities.supportedSampleRates], [...SPEAKER_VIRTUALIZER_SAMPLE_RATES]);
  assert.deepEqual([...Plugin.executionCapabilities.supportedChannelModes], ['stereo-pair']);
  assert.equal(Plugin.executionCapabilities.requiresWasm, true);
  assert.equal(plugin.getTemporalCapability(), 'reset-on-resume');
  const input = new Float32Array([0, 1]);
  assert.equal(plugin.process({}, input), input);
  const settings = { hd: 's18', sa: 60, hs: 112, tc: 39, rm: 75, rd: 340, st: 61, og: -1.2, lt: '512' };
  plugin.setSerializedParameters({ ...settings, fd: 77 });
  restored.setSerializedParameters(plugin.getSerializableParameters());
  const result = restored.getParameters();
  for (const [key, value] of Object.entries(settings)) assert.equal(result[key], value, key);
  assert.equal(restored.fd, fdFor(48000));
  const newRate = restored.getParameters({ sampleRate: 96000, commitSampleRate: true });
  assert.equal(newRate.fd, fdFor(96000));
  assert.equal(restored._runtimeParameters().fd, newRate.fd);
  restored.setParameters({ hd: 'ku100', sa: 20, fd: -1 });
  assert.equal(restored.fd, newRate.fd);
  assert.equal(restored._runtimeParameters().fd, newRate.fd);
});

test('design keys redesign, latency restages, and runtime controls keep the active IR', async t => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  const initial = plugin._designGeneration;
  assert.equal(initial, 1, 'default insertion schedules a design');
  plugin._getRuntime = async () => runtime();
  assert.equal(await plugin._designAndStage(initial), true);
  const first = plugin.getWasmAssets().get(0);
  plugin.setParameters({ st: 45, og: -6 });
  assert.equal(plugin._designGeneration, initial);
  assert.equal(plugin.getWasmAssets().get(0), first);
  plugin.setParameters({ lt: '256' });
  await flushMicrotasks();
  const second = plugin.getWasmAssets().get(0);
  assert.equal(plugin._designGeneration, initial);
  assert.equal(second.headBlock, 256);
  assert.deepEqual(second.payload, first.payload);
  for (const [index, settings] of [{ hd: 'kemar' }, { sa: 40 }, { hs: 90 }, { tc: 75 }, { rm: 50 }, { rd: 300 }].entries()) {
    plugin.setParameters(settings);
    assert.equal(plugin._designGeneration, initial + index + 1);
  }
});

test('a superseded worker result cannot overwrite a newer slot or survive cleanup', async () => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  let closes = 0;
  let clears = 0;
  const requests = [];
  const design = config => {
    const result = Promise.withResolvers();
    requests.push({ config, ...result });
    return result.promise;
  };
  plugin._getRuntime = async () => runtime(design, () => { closes += 1; });
  const clearAsset = plugin.clearWasmAsset.bind(plugin);
  plugin.clearWasmAsset = slot => { assert.equal(slot, 0); clears += 1; return clearAsset(slot); };
  const older = plugin._designAndStage(plugin._designGeneration);
  await flushMicrotasks();
  plugin.setParameters({ sa: 50 });
  const newer = plugin._designAndStage(plugin._designGeneration);
  await flushMicrotasks();
  const result = request => designSpeakerVirtualizer(request.config, HRIR_DATA);
  requests[1].resolve(result(requests[1]));
  assert.equal(await newer, true);
  const active = plugin.getWasmAssets().get(0);
  requests[0].resolve(result(requests[0]));
  assert.equal(await older, false);
  assert.equal(plugin.getWasmAssets().get(0), active);
  plugin.cleanup();
  assert.equal(closes, 1);
  assert.equal(clears, 1);
});

function workletFixture() {
  const deliveries = [];
  const listeners = new Set();
  const port = {
    addEventListener(_event, listener) { listeners.add(listener); },
    removeEventListener(_event, listener) { listeners.delete(listener); },
    postMessage(message) { if (message.type === 'setPluginAsset') deliveries.push(message); }
  };
  const workletNode = { port };
  return {
    workletNode,
    replyToLatest(plugin, message) {
      const { slot, operationRevision, replayEpoch } = deliveries.at(-1);
      const data = { pluginId: plugin.id, slot, operationRevision, replayEpoch, ...message };
      for (const listener of listeners) listener({ currentTarget: port, data });
    }
  };
}

test('tracked asset replay shows English status in a Japanese app and ignores superseded outcomes', async t => {
  const { workletNode, replyToLatest } = workletFixture();
  const warnings = [];
  const uiManager = { t: () => '仮想スピーカーの状態', updateURL() {} };
  const Plugin = await loadPlugin({
    window: { workletNode, uiManager }, console: { warn: (...args) => warnings.push(args) }
  });
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin.id = 42;
  plugin.createUI();
  assert.equal(plugin._statusElement.textContent, 'Preparing the virtual speakers…');
  plugin._getRuntime = async () => runtime();
  const reply = message => replyToLatest(plugin, message);
  const active = { type: 'assetState', state: 3 };
  const rejected = { type: 'assetLoadRejected', reason: 'capacity', replayFailure: true };

  assert.equal(await plugin._designAndStage(plugin._designGeneration), true);
  reply(active);
  assert.equal(plugin._statusElement.dataset.state, 'ready');
  assert.equal(plugin._statusElement.textContent, 'The virtual speakers are ready.');
  assert.equal(plugin._detailsElement.textContent, '288 samples / 6.0 ms');

  plugin.replayWasmAssetsTo(workletNode, { trackState: true });
  assert.equal(plugin._statusElement.dataset.state, 'preparing');
  assert.equal(plugin._detailsElement.textContent, '');
  reply({ type: 'assetState', state: 2 });
  assert.equal(plugin._statusElement.dataset.state, 'preparing');
  reply(active);
  assert.equal(plugin._statusElement.dataset.state, 'ready');
  assert.match(plugin._detailsElement.textContent, /288 samples/);

  plugin.replayWasmAssetsTo(workletNode, { trackState: true });
  reply(rejected);
  assert.equal(plugin.getWasmAssets().size, 0);
  assert.equal(plugin._statusElement.dataset.state, 'error');
  assert.equal(plugin._statusElement.textContent,
    'The virtual speakers could not be activated. Try less Room Decay or a higher Latency.');
  assert.equal(plugin._detailsElement.textContent, '');
  assert.equal(warnings.length, 1);

  plugin.setParameters({ sa: 40 });
  assert.equal(await plugin._designAndStage(plugin._designGeneration), true);
  reply(active);
  plugin.replayWasmAssetsTo(workletNode, { trackState: true });
  plugin.setParameters({ sa: 50 });
  reply(active);
  assert.equal(plugin._statusElement.dataset.state, 'preparing');
  assert.equal(plugin._detailsElement.textContent, '');

  plugin.replayWasmAssetsTo(workletNode, { trackState: true });
  reply(rejected);
  assert.equal(plugin._statusElement.dataset.state, 'preparing');
  assert.equal(warnings.length, 1);
  assert.equal(await plugin._designAndStage(plugin._designGeneration), true);
  reply(active);
  assert.equal(plugin._statusElement.dataset.state, 'ready');
});

test('an extension-prepared filter is restaged at a new latency without redesigning', async t => {
  const { workletNode, replyToLatest } = workletFixture();
  const window = { workletNode, dspParamPackers: DSP_PARAM_PACKERS };
  let runInitialDesign;
  const Plugin = await loadPlugin({
    window,
    setTimeout(callback, delay) {
      if (delay === 0) runInitialDesign ??= callback;
      return 1;
    }
  });
  const designs = [];
  const manager = {
    nextPluginId: 1,
    pluginClasses: { 'Speaker Virtualizer': Plugin },
    isPluginAvailable: name => name === 'Speaker Virtualizer',
    createPlugin() {
      const plugin = new Plugin();
      plugin._getRuntime = async () => runtime(config => {
        designs.push(config);
        return designSpeakerVirtualizer(config, HRIR_DATA);
      });
      return plugin;
    }
  };
  const [plugin] = await withGlobals({ window }, () => createPipelineModels(
    [{ nm: 'Speaker Virtualizer', id: 1 }], manager, 96000
  ));
  t.after(() => plugin.cleanup());
  plugin.audioHostActive = true;
  plugin._setupMessageHandler();
  plugin.createUI();
  plugin.replayWasmAssetsTo(workletNode, { trackState: true });
  replyToLatest(plugin, { type: 'assetState', state: 3 });
  const initial = plugin.getWasmAssets().get(0);
  assert.equal(initial.headBlock, 128);
  assert.equal(plugin._statusElement.dataset.state, 'ready');
  runInitialDesign();
  await flushMicrotasks();
  assert.equal(plugin.getWasmAssets().get(0), initial);

  // Exporting at another rate must not replace the registered playback filter.
  await plugin.createOfflineDspState({ sampleRate: 44100 });
  plugin.setSerializedParameters({ lt: '512' });
  assert.equal(plugin._statusElement.dataset.state, 'preparing');
  assert.equal(plugin._detailsElement.textContent, '');
  await flushMicrotasks();
  const restaged = plugin.getWasmAssets().get(0);
  assert.equal(restaged.headBlock, 512);
  assert.ok(restaged.operationRevision > initial.operationRevision);
  assert.deepEqual(restaged.payload, initial.payload);
  assert.deepEqual(designs.map(config => config.sampleRate), [96000, 44100]);
  replyToLatest(plugin, { type: 'assetState', state: 3 });
  assert.equal(plugin._statusElement.dataset.state, 'ready');
  assert.match(plugin._detailsElement.textContent, /832 samples/);

  plugin.setSerializedParameters({ sa: 40 });
  plugin.setSerializedParameters({ lt: '1024' });
  await flushMicrotasks();
  assert.equal(plugin.getWasmAssets().get(0), restaged, 'a superseded filter was not restaged');
  assert.equal(await plugin._designAndStage(plugin._designGeneration), true);
  assert.equal(plugin.getWasmAssets().get(0).headBlock, 1024);
  assert.equal(designs.at(-1).sa, 40);
});

test('the built-in offline asset uses the file rate, with stable content signatures', async t => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  let closes = 0;
  plugin._getRuntime = async () => runtime(undefined, () => { closes += 1; });
  assert.equal(plugin.isOfflineDspAssetRequired(), true);
  const offlineDspAssetRequirement = await plugin.resolveOfflineDspAssetRequirement();
  assert.equal(offlineDspAssetRequirement.required, true);
  const sameRate = await plugin.createOfflineDspState({ sampleRate: 48000, offlineDspAssetRequirement });
  assert.equal(sameRate.parameters.fd, plugin._runtimeParameters().fd);

  const options = { sampleRate: 44100, offlineDspAssetRequirement };
  const offline = await plugin.createOfflineDspState(options);
  const repeat = await plugin.createOfflineDspState(options);
  const asset = offline.assets.get(0);
  assert.equal(offline.parameters.fd, fdFor(44100));
  const channels = trueStereoAssetChannels(asset.payload);
  assert.equal(Math.round(findHrirOnset(channels[0])), offline.parameters.fd);
  assert.equal(Math.round(findHrirOnset(channels[3])), offline.parameters.fd);
  assert.equal(plugin.getParameters().fd, fdFor(48000));
  assert.equal(asset.externalAssetSignature, repeat.assets.get(0).externalAssetSignature);
  assert.notEqual(asset.externalAssetSignature, sameRate.assets.get(0).externalAssetSignature);
  assert.deepEqual(asset.payload, repeat.assets.get(0).payload);
  assert.equal(closes, 3);
  plugin.setParameters({ hd: 'kemar' });
  await assert.rejects(plugin.createOfflineDspState(options), {
    userMessageKey: 'speakerVirtualizer.error.design'
  });
});

test('the controls describe all settings and English bypass reasons override ready status', async t => {
  const Plugin = await loadPlugin({ window: { uiManager: { t: () => 'バイパス中' } } });
  const effect = describeEffect({ createPlugin: () => new Plugin() }, 'Speaker Virtualizer');
  assert.equal(effect.uiError, undefined);
  assert.deepEqual(effect.params.filter(param => !param.source), []);
  assert.equal(effect.params.find(param => param.key === 'fd').format, 'internal');
  assert.deepEqual(effect.params.find(param => param.key === 'sa').options.map(option => option.value), [...HRIR_DATA.angles]);
  assert.equal(effect.params.find(param => param.key === 'hd').options.length, HRIR_DATA.heads.length);

  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin.createUI();
  assert.equal(plugin._roomDecayControl.disabled, true);
  plugin.setParameters({ rm: 25 });
  assert.equal(plugin._roomDecayControl.disabled, false);
  plugin._setStatus('The virtual speakers are ready.', 'ready');
  const validated = { type: 'dspExecutionState', pluginId: plugin.id, pluginType: Plugin.name, validated: true };
  const reasons = {
    unsupportedSampleRate: /sample rate/i,
    unsupportedChannelMode: /stereo channel pair/i,
    wasmUnavailable: /WebAssembly/i,
    rolloutDisabled: /DSP processing is disabled/i,
    runtimeFallback: /audio processing was interrupted/i,
    engineStopped: /audio processing has stopped/i,
    unknown: /Speaker Virtualizer is bypassed\.$/
  };
  for (const [reason, message] of Object.entries(reasons)) {
    plugin.onMessage({ ...validated, state: 'bypassed', reason });
    assert.match(plugin._statusElement.textContent, message);
    assert.equal(plugin._statusElement.dataset.state, 'error');
  }
  plugin.onMessage({ ...validated, state: 'active' });
  assert.equal(plugin._statusElement.dataset.state, 'ready');
});

test('the worker client rejects older requests and terminates on cleanup', async () => {
  const messages = [];
  let terminated = 0;
  const worker = {
    postMessage(message) { messages.push(message); },
    terminate() { terminated += 1; }
  };
  const designer = createSpeakerVirtualizerDesigner({ workerFactory: () => worker });
  const first = designer.design({ sa: 20 });
  const rejection = assert.rejects(first, { code: 'design-superseded' });
  const second = designer.design({ sa: 50 });
  await rejection;
  worker.onmessage({ data: { type: 'result', requestId: messages[0].requestId, payload: 'old' } });
  worker.onmessage({ data: { type: 'result', requestId: messages[1].requestId, payload: 'new' } });
  assert.equal((await second).payload, 'new');
  const unfinished = designer.design({ sa: 40 });
  const closed = assert.rejects(unfinished, { code: 'designer-closed' });
  designer.close();
  await closed;
  assert.equal(terminated, 1);
});
