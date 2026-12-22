import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { HRIR_DATA } from '../../js/speaker-virtualizer/hrir-data.generated.js';
import { MULTICHANNEL_HRIR_DATA } from '../../js/speaker-virtualizer/hrir-multichannel-data.generated.js';
import { fdFor, SPEAKER_VIRTUALIZER_SAMPLE_RATES } from '../../js/speaker-virtualizer/config.js';
import { SPEAKER_VIRTUALIZER_LAYOUTS } from '../../js/speaker-virtualizer/layouts.js';
import { designSpeakerVirtualizer, findHrirOnset } from '../../js/speaker-virtualizer/design-core.js';
import { createSpeakerVirtualizerDesigner } from '../../js/speaker-virtualizer/designer.js';
import { describeEffect } from '../../js/remote/effect-describe.js';
import { applyParamsToPlugin } from '../../js/remote/pipeline-apply.js';
import { applySerializedState, getSerializablePluginStateShort } from '../../js/utils/serialization-utils.js';
import { createPipelineModels, validatePreset } from '../../extension/model.js';
import { getPluginExecutionUnsupportedReason, getPluginFormatUnsupportedReason } from '../../js/audio/plugin-execution-capabilities.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { instantiateDsp } from '../../js/audio/dsp-wasm-loader.js';
import { OfflineProcessor } from '../../js/audio/offline-processor.js';
import { AndroidAudioManager } from '../../js/android/audio-manager.js';
import { collectEngineJob } from '../../js/native/offline-engine.js';
import { buildPipelineProcessingSnapshot } from '../../js/pipeline-analyzer/pipeline-snapshot.js';
import * as assets from '../../js/ir-library/ir-asset-payload.js';
import { estimateIrKernelCommitFootprint } from '../../js/ir-library/ir-plugin-contract.js';
import { loadFirPlugin, trueStereoAssetChannels } from '../helpers/fir-plugin-test-utils.mjs';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';

function loadPlugin(globals = {}) {
  return loadFirPlugin('spatial/speaker_virtualizer', 'SpeakerVirtualizerPlugin', {
    setTimeout: () => 1, clearTimeout() {}, ...globals
  });
}

function runtime(design = config => designSpeakerVirtualizer(config, HRIR_DATA, MULTICHANNEL_HRIR_DATA), close = () => {}) {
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
  assert.deepEqual([...Plugin.executionCapabilities.supportedChannelModes], ['stereo-pair', 'all']);
  assert.deepEqual([...plugin.executionCapabilities.supportedChannelModes], ['stereo-pair']);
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

test('layouts enforce routing and minimum output width, preserve preset angles, and disable irrelevant controls', async t => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin.createUI();
  assert.ok(Object.values(plugin._layoutControls).every(control => control.disabled));
  plugin.setParameters({ channel: '34' });
  assert.equal(plugin.channel, '34');
  plugin._setLayoutFromUI('5.1');
  assert.equal(plugin.channel, 'A');
  assert.equal(plugin.su, 110);
  assert.equal(plugin._layoutControls.su.disabled, false);
  assert.equal(plugin._layoutControls.lg.disabled, false);
  assert.equal(plugin._layoutControls.ra.disabled, true);
  assert.equal(plugin._layoutControls.ha.disabled, true);
  assert.match(plugin._statusElement.textContent, /Output Channels to at least 6/);
  assert.equal(getPluginFormatUnsupportedReason(plugin, { sampleRate: 48000, channelCount: 2 }), 'unsupportedChannelMode');
  assert.equal(getPluginFormatUnsupportedReason(plugin, { sampleRate: 48000, channelCount: 6 }), null);
  assert.equal(getPluginExecutionUnsupportedReason(plugin.getWorkletPluginData().executionCapabilities,
    { sampleRate: 48000, channelMode: 'all', channelCount: 2 }), 'unsupportedChannelMode');
  plugin.getParameters({ outputChannelCount: 6, commitSampleRate: true });
  assert.doesNotMatch(plugin._statusElement.textContent, /bypassed/);
  plugin.setParameters({ su: 120 });
  plugin._setLayoutFromUI('5.1.2');
  assert.equal(plugin.su, 120, 'same layout family retains an explicitly chosen angle');
  plugin._setLayoutFromUI('7.1.2');
  assert.equal(plugin.su, 90);
  assert.equal(plugin._layoutControls.ra.disabled, false);
  assert.equal(plugin._layoutControls.ha.disabled, false);
  plugin.setSerializedParameters({ ly: '5.1.4', su: 100, ra: 150, ha: 60, lg: 10, ch: '34' });
  assert.equal(plugin.su, 100);
  const saved = plugin.getSerializableParameters();
  assert.equal(saved.ly, '5.1.4');
  assert.equal(saved.su, 100);
  assert.equal(saved.ra, 150);
  assert.equal(saved.ha, 60);
  assert.equal(saved.lg, 10);
  assert.equal(saved.ch, 'A');
  for (const derived of ['lc', 'li', 'lm', 'cm', 'lf']) assert.equal(Object.hasOwn(saved, derived), false);
  plugin.setSerializedParameters({ hd: 'kemar', sa: 40, ch: '34' });
  assert.equal(plugin.ly, '2.0', 'older preset applied to an existing instance selects stereo');
  assert.equal(plugin.channel, '34');
  assert.equal(plugin.su, 110);
  assert.equal(plugin.lg, 0);
  plugin.setSerializedParameters({ ly: '2.0', ch: '56' });
  assert.equal(plugin.channel, '56');
  assert.ok(Object.values(plugin._layoutControls).every(control => control.disabled));
});

test('remote channel edits and deletion cannot override a multichannel layout', async t => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin.setParameters({ ly: '5.1' });
  for (const [parameters, unset] of [[{ ch: '34' }, []], [{}, ['ch']], [{ ch: 'L', st: 45 }, []]]) {
    applyParamsToPlugin(plugin, parameters, unset);
    assert.equal(plugin.channel, 'A');
    assert.equal(getSerializablePluginStateShort(plugin).ch, 'A');
    assert.equal(plugin.getWorkletPluginData().channel, 'A');
    assert.equal(plugin.getWorkletPluginData().parameters.channel, 'A');
    assert.equal(getPluginFormatUnsupportedReason(plugin, { sampleRate: 48000, channelCount: 6 }), null);
  }
  // A long-format state writes its channel before applying its layout parameters.
  applySerializedState(plugin, { name: 'Speaker Virtualizer', enabled: true, channel: '34', parameters: { ly: '2.0' } });
  assert.equal(plugin.channel, '34');
  assert.equal(getSerializablePluginStateShort(plugin).ch, '34');
  applyParamsToPlugin(plugin, { ch: '56' });
  assert.equal(plugin.getWorkletPluginData().channel, '56');
  applyParamsToPlugin(plugin, {}, ['ch']);
  assert.equal(plugin.channel, null);
  assert.equal(Object.hasOwn(getSerializablePluginStateShort(plugin), 'ch'), false);
});

test('the multichannel live and offline descriptors carry identical routing and a single packed filter', async t => {
  const Plugin = await loadPlugin();
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin._getRuntime = async () => runtime();
  plugin.setParameters({ ly: '9.1.6', rm: 100, rd: 500, lg: 10 });
  plugin.getParameters({ sampleRate: 192000, outputChannelCount: 16, commitSampleRate: true });
  assert.equal(await plugin._designAndStage(plugin._designGeneration), true);
  const live = plugin.getWasmAssets().get(0);
  assert.equal(live.processingChannels, 16);
  assert.ok(live.footprintBytes < 32 * 1024 * 1024);
  assert.equal(plugin.getWasmAssets().size, 1);
  const parameters = plugin.getParameters();
  assert.equal(parameters.lc, 16);
  assert.equal(parameters.li, 3);
  assert.equal(parameters.cm, 4);
  assert.equal(parameters.lg, 10);
  assert.ok(parameters.lf > 0);
  const offline = await plugin.createOfflineDspState({ sampleRate: 192000 });
  assert.deepEqual(offline.assets.get(0).payload, live.payload);
  assert.equal(offline.parameters.lf, parameters.lf);
  assert.equal(offline.parameters.lm, parameters.lm);
  assert.equal(offline.parameters.lc, parameters.lc);
});

test('Android restores derived gain and delay from the matching native asset in an inactive slot', async t => {
  for (const sampleRate of [48000, 96000]) {
    await t.test(`${sampleRate} Hz retained 5.1 slot`, async () => {
      const design = designSpeakerVirtualizer({ ly: '5.1', sampleRate }, HRIR_DATA, MULTICHANNEL_HRIR_DATA);
      const signature = JSON.stringify([1, design.config, '128']);
      const key = 'SpeakerVirtualizerPlugin:7:0';
      const definition = { id: 'retained', externalAssetSignature: signature };
      const window = { electronAPI: {}, dspParamPackers: DSP_PARAM_PACKERS };
      const Plugin = await loadPlugin({ window, Map });
      const requests = [];
      const designs = [];
      let native = { revision: 1, sampleRate, channelCount: 6, slot: 'A', pipelines: {
        A: [], B: [{ id: 7, name: 'Speaker Virtualizer', type: 'SpeakerVirtualizerPlugin', enabled: true,
          parameters: { ly: '5.1', channel: 'A', lf: 9.9, fd: 999 } }]
      }, otherAssetDefinitions: { [key]: definition }, assetDefinitions: {}, assetRefs: {} };
      const bridge = {
        on() {},
        async request(command, payload) {
          requests.push({ command, payload });
          if (command === 'pipeline.slot') {
            native = { ...native, revision: native.revision + 1, slot: payload.slot,
              assetRefs: { [key]: { id: definition.id } }, assetDefinitions: { [key]: definition }, otherAssetDefinitions: {} };
          } else if (command === 'pipeline.set') {
            native = { ...native, revision: native.revision + 1, pipelines: { ...native.pipelines, B: payload.plugins } };
          }
          return native;
        }
      };
      await withGlobals({ window }, async () => {
        const manager = new AndroidAudioManager(null, { bridge });
        window.audioManager = manager;
        const pluginManager = { pluginClasses: { 'Speaker Virtualizer': Plugin }, nextPluginId: 1,
          createPlugin() {
            const plugin = new Plugin();
            plugin._getRuntime = async () => runtime(config => {
              designs.push(config);
              return designSpeakerVirtualizer(config, HRIR_DATA, MULTICHANNEL_HRIR_DATA);
            });
            return plugin;
          } };
        manager.acceptSnapshot(native);
        try {
          await manager.hydratePipeline(pluginManager);
          const plugin = manager.pipelineB[0];
          assert.equal(plugin.audioHostActive, false);
          assert.equal(plugin.getParameters().lf, design.lfeGain);
          assert.equal(plugin.getParameters().fd, fdFor(sampleRate));
          assert.equal(plugin.getWasmAssets().get(0).externalAssetSignature, signature);
          assert.equal(designs.length, 1);
          assert.equal(manager.inactiveAssets.resident.get('7:0'), plugin.getWasmAssets().get(0));
          await manager.setCurrentPipeline('B');
          assert.equal(manager.pipeline[0], plugin);
          assert.equal(plugin.audioHostActive, true);
          assert.equal(manager.nativeAssets.resident.get('7:0'), plugin.getWasmAssets().get(0));
          plugin.setParameters({ st: 50, og: -3 });
          await manager.pendingMutation;
          const write = requests.filter(request => request.command === 'pipeline.set').at(-1);
          assert.equal(write.payload.plugins[0].parameters.lf, design.lfeGain);
          assert.equal(write.payload.plugins[0].parameters.fd, fdFor(sampleRate));
          assert.equal(write.payload.plugins[0].parameters.st, 50);
          assert.equal(write.payload.plugins[0].parameters.og, -3);
          assert.equal(designs.length, 1);
          assert.equal(requests.some(request => request.command.startsWith('pipeline.asset.')), false);
        } finally {
          manager.nativeAssets.dispose();
          manager.inactiveAssets?.dispose();
          for (const plugin of manager.pipelineB || []) plugin.cleanup();
        }
      });
    });
  }
});

test('native asset hydration cannot install a mismatched or superseded design', async t => {
  const window = { audioManager: { getNativeSampleRate: () => 48000 } };
  const Plugin = await loadPlugin({ window });
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin.audioHostActive = false;
  plugin.setParameters({ ly: '5.1' });
  const design = designSpeakerVirtualizer({ ly: '5.1' }, HRIR_DATA, MULTICHANNEL_HRIR_DATA);
  const definition = { externalAssetSignature: JSON.stringify([1, design.config, '128']) };
  const pending = Promise.withResolvers();
  let designs = 0;
  plugin._getRuntime = async () => runtime(() => { designs++; return pending.promise; });
  const options = { isCurrent: () => true, nativeHydration: { branch: 0 } };
  assert.equal(await plugin.hydrateExternalAsset({ externalAssetSignature: JSON.stringify([1, { ...design.config, sampleRate: 96000 }, '128']) }, options), false);
  assert.equal(await plugin.hydrateExternalAsset({ externalAssetSignature: JSON.stringify([1, { ...design.config, sa: 50 }, '128']) }, options), false);
  assert.equal(designs, 0);
  const hydration = plugin.hydrateExternalAsset(definition, options);
  await flushMicrotasks();
  assert.equal(designs, 1);
  plugin.setParameters({ su: 120 });
  pending.resolve(design);
  assert.equal(await hydration, false);
  assert.equal(plugin.getWasmAssets().size, 0);
  assert.equal(plugin.getParameters().lf, 0);
});

test('ordinary, native-hosted and iOS offline jobs use the file-rate multichannel filter and parameters', async t => {
  const type = 'SpeakerVirtualizerPlugin';
  const window = { audioContext: { sampleRate: 48000 }, dspParamPackers: DSP_PARAM_PACKERS };
  const Plugin = await loadPlugin({ window, Map });
  const plugin = new Plugin();
  t.after(() => plugin.cleanup());
  plugin.id = 1;
  plugin.audioHostActive = false;
  plugin.setParameters({ ly: '5.1', rm: 0, lg: 10 });
  const pipeline = [plugin];
  plugin._getRuntime = async () => runtime();
  const bytes = Uint8Array.from(await readFile(new URL('../../plugins/dsp/effetune-dsp.simd.wasm', import.meta.url))).buffer;
  const moduleInfo = { bytes, simd: true, paramPackers: DSP_PARAM_PACKERS,
    meta: JSON.parse(await readFile(new URL('../../plugins/dsp/effetune-dsp.meta.json', import.meta.url), 'utf8')) };
  const audioManager = {
    _buildBlindPluginData: () => [plugin.getWorkletPluginData()],
    getOfflineDspModuleInfo: () => moduleInfo,
    getEnabledDspTypes: () => [type],
    waitForEffectiveActiveWasmAssets: () => assert.fail('Export must design its own filter at the file rate')
  };
  const workletSync = { preparePluginData: p => p.getWorkletPluginData() };
  const processor = new OfflineProcessor({}, {}, { getModuleInfo: () => moduleInfo, warning() {} });
  const nativeJob = format => collectEngineJob(pipeline, pipeline, audioManager, { format });
  const iosJob = async format => (await buildPipelineProcessingSnapshot({
    audioManager, workletSync, pipeline, format, prepareOriginalAssets: true
  })).snapshot;
  const sampleRate = 96000;
  const outputChannelCount = 8;
  const format = { sampleRate, channelCount: outputChannelCount };
  const impulses = process => {
    const input = new Float32Array(outputChannelCount * 128);
    input[2 * 128] = 0.5; // Center
    input[3 * 128] = 0.25; // LFE
    input[7 * 128] = 0.75; // Channel outside the layout
    const output = Array.from({ length: outputChannelCount }, () => new Float32Array(4096));
    for (let offset = 0; offset < output[0].length; offset += 128) {
      const block = process(input, offset);
      assert.ok(block);
      output.forEach((channel, i) => channel.set(block.subarray(i * 128, (i + 1) * 128), offset));
      input.fill(0);
    }
    return output;
  };
  const renderJob = async job => {
    const engine = await instantiateDsp(bytes);
    try {
      assert.ok(engine.createEngine());
      assert.equal(engine.prepare(sampleRate, outputChannelCount, 128, 0), 0);
      const id = engine.createInstance(type);
      const { wasmParams, wasmParamsHash } = job.plugins[0];
      assert.equal(job.plugins[0].parameters.fd, fdFor(sampleRate));
      assert.ok(job.plugins[0].parameters.lf > 0);
      assert.equal(engine.instanceSetParams(id, wasmParams, wasmParamsHash), 0);
      const asset = job.assets[0];
      assert.equal(engine.instanceSetAsset(id, 0, asset.payload, asset, asset.formatTag), 0);
      const block = engine.getArenaViews().scratch.allChannels.subarray(0, outputChannelCount * 128);
      const pointer = engine.pointerForArenaView(block);
      const process = offset => assert.equal(engine.instanceProcess(id, pointer, outputChannelCount, 128, offset / sampleRate), 0);
      for (let i = 0; i < 128 && (engine.instanceAssetState(id, 0) & 255) === 2; i++) {
        block.fill(0);
        process(i * 128);
      }
      assert.equal(engine.instanceAssetState(id, 0) & 255, 3);
      assert.equal(engine.resetInstance(id), 0);
      return impulses((input, offset) => { block.set(input); process(offset); return block; });
    } finally { engine.close(); }
  };
  await withGlobals({ window }, async () => {
    const session = await processor.createOfflineDspSession(pipeline, sampleRate, outputChannelCount);
    assert.ok(session);
    let ordinary;
    try {
      ordinary = impulses((inputBlock, offset) => processor.tryProcessOfflineDspPipeline({
        session, pipeline, inputBlock, sampleRate, outputChannelCount, blockSize: 128, offset
      }));
    } finally { processor.destroyOfflineDspSession(session); }
    const ios = await iosJob(format);
    assert.equal(ios.assetSupportSamples, assets.speakerVirtualizerAssetFrames(ios.assets[0].payload));
    for (const job of [await nativeJob(format), ios]) {
      const output = await renderJob(job);
      for (const [channel, samples] of output.entries()) {
        assert.ok(samples.every((value, i) => Math.abs(value - ordinary[channel][i]) < 0.0002));
      }
    }
    assert.ok(ordinary[0].some(value => Math.abs(value) > 0.01));
    assert.ok(ordinary[1].some(value => Math.abs(value) > 0.01));
    assert.ok(ordinary.slice(2, 6).every(channel => channel.every(value => value === 0)));
    assert.equal(ordinary[7][0], 0.75);
    assert.equal(plugin.getParameters().fd, fdFor(48000));
    assert.equal(plugin.getWasmAssets().size, 0);

    const narrow = { sampleRate, channelCount: 2 };
    assert.equal(await processor.createOfflineDspSession(pipeline, sampleRate, 2), null);
    const dry = Float32Array.from({ length: 256 }, (_, i) => i / 256);
    assert.deepEqual(processor.processOfflineHybridBlock({ session: null, pipeline, inputBlock: dry,
      sampleRate, outputChannelCount: 2, blockSize: 128, offset: 0, pluginContexts: new Map(),
      createContext: () => assert.fail('Insufficient-width effect must remain bypassed') }), dry);
    assert.deepEqual((await nativeJob(narrow)).assets, []);
    const bypassed = await iosJob(narrow);
    assert.deepEqual(bypassed.assets, []);
    assert.deepEqual(bypassed.expectedWasmBypassPluginIds, [plugin.id]);
  });
});

test('the stereo extension rejects multichannel preset imports', async () => {
  const Plugin = await loadPlugin();
  const manager = { isPluginAvailable: () => true, pluginClasses: { 'Speaker Virtualizer': Plugin } };
  const window = { dspParamPackers: DSP_PARAM_PACKERS };
  await withGlobals({ window }, () => {
    assert.throws(() => validatePreset([{ nm: 'Speaker Virtualizer', ly: '5.1', ch: 'A' }], manager), /extension supports stereo/);
    assert.doesNotThrow(() => validatePreset([{ nm: 'Speaker Virtualizer', ly: '2.0' }], manager));
  });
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
  assert.deepEqual(Array.from(effect.params.find(param => param.key === 'ly').options, option => option.value), Object.keys(SPEAKER_VIRTUALIZER_LAYOUTS));
  for (const [key, values] of [['su', [90, 100, 110, 120]], ['ra', [120, 135, 150]], ['ha', [30, 45, 60]]]) {
    assert.deepEqual(Array.from(effect.params.find(param => param.key === key).options, option => option.value), values);
  }
  const lfe = effect.params.find(param => param.key === 'lg');
  assert.deepEqual([lfe.min, lfe.max, lfe.step, lfe.unit], [-24, 24, 0.1, 'dB']);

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
