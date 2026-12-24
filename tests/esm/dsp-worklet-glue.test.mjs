import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { decodeDspPipelineDescriptor } from '../../js/audio/dsp-pipeline-descriptor.js';
import { PowerPolicyController } from '../../js/audio/power-policy-controller.js';
import { SHIPPED_ENABLED_TYPES } from '../../js/audio/dsp-rollout.js';
import { findUpstreamAnalysisSource, instantiateDspBinding } from '../../js/audio/dsp-engine-binding.js';
import { createReferenceSession } from '../../tools/dsp-parity/node-host.mjs';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { parseTelemetryPacket, TelemetryFrameType } from '../../js/audio/telemetry-hub.js';
import { analyzeTemporalCapabilities } from '../../js/audio/power-topology.js';
import { AudioContextManager } from '../../js/ui/audio-player/audio-context-manager.js';
import { decodeTelemetryPacket } from '../../dsp/bindings/js/src/telemetry.js';
import { parseSfz } from '../../js/sfz/parser.js';
import { packSfzAsset } from '../../js/sfz/asset.js';
import { materializeAcceptanceAsset } from '../helpers/sfz-native-acceptance.mjs';
import { MidiFrameScheduler } from '../../js/midi/smf-scheduler.js';
import { compileSfzScript } from '../../js/sfz/script-compiler.js';
import { midiPlaybackMethods } from '../../js/ui/audio-player/midi-playback.js';
import { audioManagerSfzRuntimeMethods } from '../../js/audio/audio-manager-sfz-runtime.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const processorPath = path.join(repoRoot, 'plugins', 'audio-processor.js');
const DENORMAL_NOISE_AMPLITUDE = 1e-19;

test('actual Player owner pauses a pending script, resumes a new generation and drains its callback after EOF', async t => {
  const parsed = await parseSfz({ selectedPath: 'wait.sfz', readText: async () =>
    '<region> sample=tone.wav key=60 amp_veltrack=0 ampeg_release=0.001', onDiagnostic: null });
  const asset = packSfzAsset(parsed.regions, new Map([['tone.wav', { sampleRate: 48000,
    channels: [new Float32Array(48000).fill(.25)] }]]), { script: compileSfzScript(`on note
      ignore_event($EVENT_ID)
      wait(200ms)
      play_note(60, 127, -1, 100ms)
    end on`) });
  const packer = DSP_PARAM_PACKERS.get('SoundFontPlayerPlugin');
  for (const variant of ['', '.simd']) await t.test(variant || 'baseline', async () => {
    const binding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot,
      `plugins/dsp/effetune-dsp${variant}.wasm`)));
    const h = await createWorkletHarness({ binding }), p = h.processor;
    const listeners = new Set(), context = { currentTime: 0, sampleRate: 48000 };
    const node = { context, port: { addEventListener(_type, listener) { listeners.add(listener); },
      removeEventListener(_type, listener) { listeners.delete(listener); }, start() {},
      postMessage(message) { p.handlePortMessage(message); } } };
    class SoundFontPlayerPlugin { constructor() { this.id = 7; this.sf = 'bank'; } getParameters() { return { mco: 0 }; } }
    const plugin = new SoundFontPlayerPlugin();
    const manager = Object.assign({}, audioManagerSfzRuntimeMethods, { workletNode: node, audioContext: context,
      _audioGraphGeneration: 0, _getActiveDspWorklets: () => [node], _isActiveDspWorklet: target => target === node,
      _wasmAssetMembershipByNode: new Map([[node, new Map([[7, plugin]])]]) });
    const state = { isPlaying: true, playbackMode: 'midi', playbackSpeed: 1 };
    let ended = 0;
    const owner = Object.assign({}, midiPlaybackMethods, { audioManager: manager, audioPlayer: { audioContext: context },
      midiTimeline: { duration: .1, events: [{ seconds: 0, status: 0x90, data1: 60, data2: 127 },
        { seconds: .005, status: 0x80, data1: 60, data2: 0 }] }, midiHasInstruments: true,
      playerVolume: 100, getCurrentState: () => state, updateState(patch) { Object.assign(state, patch); },
      clearBufferMonitoring() {}, maintainSilentSource() {}, handleTrackEnded() { ended++; void this.stopMidi(); } });
    const input = [new Float32Array(128), new Float32Array(128)], output = [new Float32Array(128), new Float32Array(128)];
    let frame = 0;
    const deliver = () => {
      while (h.posts.length) {
        const { message } = h.posts.shift(); manager._handleSfzRuntimeMessage(node, message);
        for (const listener of listeners) listener({ data: message });
      }
    };
    const render = (messages = true) => {
      h.setContextFrame(frame); context.currentTime = frame / 48000;
      p.process([input], [output], {}); frame += 128; context.currentTime = frame / 48000;
      if (messages) deliver();
      return output[0].some(value => Math.abs(value) > 1e-5);
    };
    try {
      const parameters = { enabled: true, sf: 'bank', mco: 0, pl: 64, og: 0 };
      await h.send({ type: 'updatePlugins', plugins: [pluginConfig({ type: 'SoundFontPlayerPlugin', parameters,
        wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash })], masterBypass: false });
      await h.send({ type: 'dspEnableTypes', types: ['SoundFontPlayerPlugin'] });
      const preparedAsset = await materializeAcceptanceAsset(binding, asset);
      await h.send({ type: 'dspModule', module: {} });
      await h.send({ type: 'setPluginAsset', pluginId: 7, slot: 0, ...preparedAsset });
      for (let block = 0; block < 4; block++) render();
      owner.postMidiTransport(true, 0);
      for (let block = 0; block < 14; block++) render();
      p.updateMidiPendingDemand(); assert.equal(p.midiPendingDemand, true);
      const paused = owner.pauseMidi();
      for (let block = 0; block < 24; block++) render(false);
      const frozen = binding.instanceMidiClock(p.wasmInstances.get(7).id);
      for (let block = 0; block < 80; block++) assert.equal(render(false), false);
      assert.equal(binding.instanceMidiClock(p.wasmInstances.get(7).id).frame, frozen.frame);
      deliver(); await paused;
      assert.equal(state.isPaused, true); assert.equal(owner.midiCheckpointAvailable, true);
      assert.ok(owner.midiCheckpointPosition < .1, 'delayed main delivery keeps the worklet frozen song position');
      const checkpointGeneration = owner.midiGeneration;
      const ready = owner.prepareMidiTransport(owner.midiPosition);
      for (let block = 0; owner.midiPreparation && block < 8; block++) {
        await Promise.resolve();
        render();
      }
      assert.equal(owner.midiPreparation, null);
      assert.equal(await ready, true); owner.startPreparedMidiTransport();
      assert.ok(owner.midiGeneration > checkpointGeneration);
      let audible = false;
      for (let block = 0; block < 100; block++) {
        if (render()) {
          if (!audible) {
            const clock = binding.instanceMidiClock(p.wasmInstances.get(7).id).frame;
            assert.ok(clock >= 9600 && clock <= 9856, 'the original 200ms deadline survives pause instead of restarting the wait');
          }
          audible = true; assert.equal(ended, 1, 'wait callback must remain alive after natural EOF');
        }
      }
      assert.equal(audible, true); assert.equal(ended, 1);
      owner.midiNaturalTail = false;
      owner.postMidiTransport(true, 0);
      for (let block = 0; block < 14; block++) render();
      assert.ok(binding.instanceMidiState(p.wasmInstances.get(7).id) & 2, 'the next song has a fresh pending callback');
      await owner.stopMidi();
      for (let block = 0; block < 120; block++) assert.equal(render(), false, 'explicit Stop cancels the callback before its deadline');
      assert.equal(binding.instanceMidiState(p.wasmInstances.get(7).id) & 23, 0, 'explicit Stop cancels future script work');
    } finally { owner.midiCheckpointRequest?.finish(false); owner.midiPreparation?.finish(false); p.disableDspEngine(); }
  });
});

test('actual SFZ Note checkpoint preserves pending init deadlines and completed globals through ordinary power reset', async t => {
  const parsed = await parseSfz({ selectedPath: 'pending.sfz', readText: async () =>
    '<region> sample=tone.wav key=60 amp_veltrack=0 ampeg_release=0.001', onDiagnostic: null });
  const script = compileSfzScript(`on init
    declare $started := 1
    wait(20ms)
    if ($started = 1)
      play_note(60, 127, -1, 10ms)
      $started := 2
    end if
  end on`);
  const asset = packSfzAsset(parsed.regions, new Map([['tone.wav', { sampleRate: 48000,
    channels: [new Float32Array(48000).fill(.25)] }]]), { script });
  const packer = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
  for (const variant of ['', '.simd']) await t.test(variant || 'baseline', async () => {
    const binding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot,
      `plugins/dsp/effetune-dsp${variant}.wasm`)));
    const h = await createWorkletHarness({ binding }), p = h.processor;
    const input = [new Float32Array(128), new Float32Array(128)];
    const output = [new Float32Array(128), new Float32Array(128)];
    let frame = 0;
    const render = () => {
      h.setContextFrame(frame); p.process([input], [output], {}); frame += 128;
      return output[0].some(value => Math.abs(value) > 1e-5);
    };
    try {
      const parameters = { enabled: true, sf: 'bank', og: 0, pl: 64 };
      await h.send({ type: 'updatePlugins', plugins: [pluginConfig({ type: 'SFZNotePlayerPlugin',
        parameters, wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash })], masterBypass: false });
      await h.send({ type: 'dspEnableTypes', types: ['SFZNotePlayerPlugin'] });
      const preparedAsset = await materializeAcceptanceAsset(binding, asset, { playerKind: 'SFZNotePlayerPlugin' });
      await h.send({ type: 'dspModule', module: {} });
      await h.send({ type: 'setPluginAsset', pluginId: 7, slot: 0, ...preparedAsset });
      for (let block = 0; block < 4; block++) assert.equal(render(), false, 'bank preparation must not run init');
      const preparedMemory = binding.memory.buffer;
      await h.send({ type: 'sfzStartRuntime', pluginId: 7, token: 0, requestId: 1 });
      assert.equal(h.posts.findLast(post => post.message.type === 'sfzRuntimeStarted').message.ok, true);
      assert.equal(binding.memory.buffer === preparedMemory, true, 'starting a prepared Note VM cannot grow realtime memory');
      for (let block = 0; block < 4; block++) assert.equal(render(), false);
      p.updateMidiPendingDemand();
      assert.equal(p.sfzPendingDemand, true, 'the real native timer blocks power demotion without MIDI playing');
      await h.send({ type: 'sfzCaptureCheckpoints', requestId: 2, reason: 'graph' });
      const checkpoint = h.posts.findLast(post => post.message.type === 'sfzCheckpoints').message;
      assert.equal(checkpoint.ok, true); assert.ok(checkpoint.checkpoints[0].nativeState & 2);
      assert.equal(binding.memoryGrowthViolation, false, 'only the explicit control-stage allocation may grow memory');
      const migratedBinding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot,
        `plugins/dsp/effetune-dsp${variant}.wasm`)));
      const migrated = await createWorkletHarness({ binding: migratedBinding, sampleRate: 96000 });
      try {
        await migrated.send({ type: 'updatePlugins', plugins: [pluginConfig({ type: 'SFZNotePlayerPlugin',
          parameters, wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash })], masterBypass: false });
        await migrated.send({ type: 'dspEnableTypes', types: ['SFZNotePlayerPlugin'] });
        const migratedAsset = await materializeAcceptanceAsset(migratedBinding, asset,
          { playerKind: 'SFZNotePlayerPlugin', sampleRate: 96000 });
        await migrated.send({ type: 'dspModule', module: {} });
        await migrated.send({ type: 'setPluginAsset', pluginId: 7, slot: 0, ...migratedAsset });
        const migratedId = migrated.processor.wasmInstances.get(7).id;
        for (let block = 0; (migratedBinding.instanceAssetState(migratedId, 0) & 255) !== 3 && block < 32; block++) {
          migrated.setContextFrame(block * 128); migrated.processor.process([input], [output], {});
        }
        assert.equal(migratedBinding.instanceAssetState(migratedId, 0) & 255, 3);
        await migrated.send({ type: 'sfzStartRuntime', pluginId: 7, token: 0, requestId: 4, deferStart: true,
          checkpoint: { ...checkpoint.checkpoints[0], plannedMigration: true, sameContext: false } });
        const started = migrated.posts.findLast(post => post.message.type === 'sfzRuntimeStarted').message;
        assert.equal(started.ok, true);
        assert.equal(started.checkpoints[0].sampleRate, 96000);
        assert.equal(started.checkpoints[0].clockFrame, checkpoint.checkpoints[0].clockFrame * 2);
        const initialClock = migratedBinding.instanceMidiClock(migratedId).frame;
        for (let block = 0; block < 4; block++) {
          migrated.setContextFrame(block * 128);
          migrated.processor.process([input], [output], {});
          assert.ok(output[0].every(value => Math.abs(value) < 1e-5), 'deferred new graph cannot emit script audio');
        }
        assert.equal(migratedBinding.instanceMidiClock(migratedId).frame, initialClock);
        await migrated.send({ type: 'sfzResumeRuntime' });
        let migratedAudible = false;
        for (let block = 4; block < 44; block++) {
          migrated.setContextFrame(block * 128); migrated.processor.process([input], [output], {});
          migratedAudible = output[0].some(value => Math.abs(value) > 1e-5) || migratedAudible;
        }
        assert.equal(migratedAudible, true, 'native rate-adapted pending timer survives the actual new-node restore handshake');
      } finally { migrated.processor.disableDspEngine(); }
      const clock = binding.instanceMidiClock(p.wasmInstances.get(7).id);
      for (let block = 0; block < 4; block++) assert.equal(render(), false);
      assert.equal(binding.instanceMidiClock(p.wasmInstances.get(7).id).frame, clock.frame, 'frozen render cannot spend a timer');
      await h.send({ type: 'sfzResumeRuntime' });
      let audible = false;
      for (let block = 0; block < 40; block++) audible = render() || audible;
      assert.equal(audible, true, 'restored init finishes and produces the intended note');
      p.updateMidiPendingDemand(); assert.equal(p.sfzPendingDemand, false);
      await h.send({ type: 'sfzCaptureCheckpoints', requestId: 3, reason: 'power' });
      assert.equal(h.posts.findLast(post => post.message.type === 'sfzCheckpoints').message.ok, true);
      await h.send({ type: 'sfzResumeRuntime' });
      for (let block = 0; block < 32; block++) assert.equal(render(), false, 'ordinary canonical reset cannot rerun completed init');
    } finally { p.disableDspEngine(); }
  });
});

test('SFZ native pending demand includes live Note Player and excludes paused, disabled and removed ownership', async () => {
  const h = await createWorkletHarness();
  const p = h.processor;
  p.dspLive = true;
  p.plugins = [{ id: 1, type: 'SoundFontPlayerPlugin', enabled: true },
    { id: 2, type: 'SFZNotePlayerPlugin', enabled: true }];
  p.wasmInstances.set(1, { id: 11, type: 'SoundFontPlayerPlugin' });
  p.wasmInstances.set(2, { id: 12, type: 'SFZNotePlayerPlugin' });
  const player = p.midiScheduler.register(1, 11);
  player.enabled = true;
  player.paused = true;
  p.dspBinding = { instanceMidiState: () => 2 };
  p.updateMidiPendingDemand();
  assert.equal(p.midiPendingDemand, false, 'a captured paused Player timer permits normal idle');
  assert.equal(p.sfzPendingDemand, true, 'Note Player timers use their independent live clock');
  p.wasmInstances.get(2).sfzRuntimeFrozen = true;
  p.updateMidiPendingDemand();
  assert.equal(p.sfzPendingDemand, false);
  p.wasmInstances.delete(2);
  p.updateMidiPendingDemand();
  assert.equal(p.sfzPendingDemand, false);
  player.paused = false;
  player.draining = true;
  p.updateMidiPendingDemand();
  assert.equal(p.midiPendingDemand, true, 'natural EOF timers keep their current generation processing');
  p.masterBypass = true;
  p.updateMidiPendingDemand();
  assert.equal(p.midiPendingDemand, false);
});

test('shared SFZ checkpoint helpers capture authoritative native clocks and validate the target before restoring', async () => {
  const h = await createWorkletHarness();
  const p = h.processor, events = [];
  const plugin = { id: 7, type: 'SFZNotePlayerPlugin', parameters: { sf: 'bank' } };
  const entry = { id: 11, type: plugin.type };
  p.plugins = [plugin];
  p.dspAssetCache.set(7, new Map([[0, { operationRevision: 5 }]]));
  p.dspBinding = {
    instanceAssetState: () => 3,
    instanceMidiClock: () => ({ frame: 12345, generation: 3 }),
    instanceSetMidiEvents(id, _messages, generation, flags) { events.push([id, generation, flags]); return 0; },
    instanceMidiState: () => 2,
    instanceWriteMidiCheckpoint: () => Uint8Array.of(1, 2, 3),
    instanceReadMidiCheckpoint(id) { events.push(['read', id]); return 0; }
  };
  processBlock(p);
  h.setContextFrame(9876);
  const record = p.captureSfzRuntimeCheckpoint(plugin, entry, { pause: true });
  assert.deepEqual(events, [[11, 3, 16]]);
  assert.equal(record.clockFrame, 12345);
  assert.equal(record.generation, 3);
  assert.equal(record.captureFrame, 128);
  assert.equal(record.type, 'SFZNotePlayerPlugin');
  assert.equal(p.restoreSfzRuntimeCheckpoint(record, entry), true);
  assert.throws(() => p.restoreSfzRuntimeCheckpoint(record, { ...entry, id: 22 }), /identity changed/);
  assert.equal(p.restoreSfzRuntimeCheckpoint({ ...record, plannedMigration: true }, { ...entry, id: 22 }), true);
  plugin.parameters.sf = 'new-bank';
  assert.throws(() => p.restoreSfzRuntimeCheckpoint({ ...record, plannedMigration: true }, entry), /identity changed/);
  plugin.type = entry.type = 'SoundFontPlayerPlugin';
  plugin.parameters.mco = 1.2;
  const playerRecord = p.captureSfzRuntimeCheckpoint(plugin, entry);
  assert.equal(playerRecord.channel, 1, 'a new graph capture uses the effective parameter before scheduler registration');
  assert.equal(p.restoreSfzRuntimeCheckpoint(playerRecord, entry), true);
});

test('automatic SFZ preservation runs in a control task, cancels stale input proof and ages only same-context idle frames', async () => {
  const h = await createWorkletHarness(), p = h.processor;
  const plugin = { id: 7, type: 'SFZNotePlayerPlugin', enabled: true, parameters: { sf: 'bank' } };
  const entry = { id: 11, type: plugin.type };
  p.plugins = [plugin]; p.wasmInstances.set(7, entry); p.dspLive = true;
  p.dspAssetCache.set(7, new Map([[0, { operationRevision: 5 }]]));
  let frame = 1000, generation = 3, value = 77, pending = 0, writes = 0, resets = 0;
  let savedFrame, savedGeneration;
  p.dspBinding = {
    instanceAssetState: () => 3,
    instanceMidiClock: () => ({ frame, generation }), instanceMidiState: () => pending,
    instanceSetMidiEvents(_id, events, gen) { generation = gen; if (events.length) frame = events[0].renderFrame; return 0; },
    instanceSetMidiClock(_id, target) { frame = target; return 0; },
    instanceWriteMidiCheckpoint() { writes++; savedFrame = frame; savedGeneration = generation; return Uint8Array.of(value); },
    resetInstance() { resets++; value = 0; return 0; },
    instanceReadMidiCheckpoint(_id, bytes) { value = bytes[0]; frame = savedFrame; generation = savedGeneration; return 0; }
  };
  Object.assign(p.powerPolicy, { temporalCapabilities: [{ pluginId: 7, capability: 'reset-on-resume',
    descriptor: { primitive: 'canonical-reset' } }], commandId: 9, skipEpoch: 4 });
  p.powerPolicy.arm.state = 'armed';
  p.sfzProcessEndFrame = 10000;
  assert.equal(p._prepareAutomaticMonitoringState(), 'pending');
  assert.equal(writes, 0, 'the render-thread preparation does not serialize checkpoint bytes');
  let proof = h.posts.find(post => post.message.type === 'sfzCheckpointNeeded').message.proof;
  p.sfzPowerActivityEpoch = 1;
  await h.send({ type: 'sfzCaptureCheckpoints', requestId: 1, reason: 'monitoring', proof });
  assert.equal(writes, 0, 'new input invalidates the pending snapshot proof');
  p.cancelSfzPowerCheckpoint();
  p._prepareAutomaticMonitoringState();
  proof = h.posts.filter(post => post.message.type === 'sfzCheckpointNeeded').at(-1).message.proof;
  await h.send({ type: 'sfzCaptureCheckpoints', requestId: 2, reason: 'monitoring', proof });
  assert.equal(writes, 1); assert.equal(resets, 1); assert.equal(value, 77);
  assert.equal(p._prepareAutomaticMonitoringState(), true);
  assert.equal(resets, 1, 'power preparation preserves the restored VM rather than resetting it again');
  p.cancelSfzPowerCheckpoint();
  p.resumeSfzRuntimesForRender(12000);
  assert.equal(frame, 3000); assert.equal(value, 77);
  p.sfzProcessEndFrame = 20000;
  await h.send({ type: 'sfzCaptureCheckpoints', requestId: 3, reason: 'power' });
  p.requestSfzRuntimeResume();
  p.resumeSfzRuntimesForRender(20000);
  assert.equal(frame, 3000, 'a suspended context contributes no additional audio frames');
  p.sfzProcessEndFrame = 30000;
  await h.send({ type: 'sfzCaptureCheckpoints', requestId: 4, reason: 'power' });
  p.sfzProcessEndFrame = 40000;
  await h.send({ type: 'sfzCaptureCheckpoints', requestId: 5, reason: 'power' });
  assert.equal(frame, 13000, 'a Monitoring-to-Suspended recapture retains the earlier same-context frame gap');
  p.requestSfzRuntimeResume();
  p.resumeSfzRuntimesForRender(40000);
  assert.equal(frame, 13000);
  pending = 2;
  const before = writes;
  await h.send({ type: 'sfzCaptureCheckpoints', requestId: 6, reason: 'power' });
  assert.equal(writes, before, 'pending Note timers prevent power demotion');
});

test('the first live input block resumes a checkpointed Note Player before DSP note detection', async () => {
  const packer = DSP_PARAM_PACKERS.get('SFZNotePlayerPlugin');
  let paused = true, detected = 0;
  const binding = createBinding({ capabilities: { abiVersion: 1, simd: false, kernels: [
    { name: 'SFZNotePlayerPlugin', hash: packer.hash, byteCapacity: 0, kernelIndex: 0 }
  ] }, instanceProcessImpl(_id, view, channels, frames) {
    assert.equal(paused, false, 'the preserved VM must be running before the incoming note is processed');
    if (view.subarray(0, frames).some(value => Math.abs(value) > .01)) detected++;
    for (let index = 0; index < channels * frames; index++) view[index] = .125;
  } });
  binding.instanceMidiState = () => 0;
  binding.instanceSetMidiClock = () => 0;
  binding.instanceSetMidiEvents = (_id, events) => {
    if (events.some(event => event.flags === 32)) paused = false;
    return 0;
  };
  const h = await createWorkletHarness({ binding }), p = h.processor;
  p.midiScheduler = new MidiFrameScheduler(48000);
  const parameters = { enabled: true, sf: 'bank' };
  await h.send({ type: 'updatePlugins', plugins: [pluginConfig({ type: 'SFZNotePlayerPlugin',
    parameters, wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash })], masterBypass: false });
  await h.send({ type: 'dspEnableTypes', types: ['SFZNotePlayerPlugin'] });
  await h.send({ type: 'dspModule', module: {} });
  p.wasmInstances.get(7).sfzRuntimeFrozen = { clockFrame: 1000, generation: 3,
    captureFrame: 0, nativeState: 0, sameContext: true, reason: 'monitoring' };
  p.sfzPowerCheckpoint = { status: 'ready' };
  Object.assign(p.powerPolicy, { enabled: true, state: 'active', processingDirective: 'full-process',
    silenceThresholdPower: 1e-8 });
  const signal = Float32Array.from({ length: 128 }, (_, index) => index & 1 ? -.25 : .25);
  const output = [new Float32Array(128), new Float32Array(128)];
  p.process([[signal, signal]], [output], {});
  assert.equal(detected, 1);
  assert.ok(output[0].every(value => Math.abs(value - .125) < 1e-6));
});

async function flushAsyncWork() {
  for (let index = 0; index < 6; index++) await Promise.resolve();
}

function createArena() {
  const combined = new Float32Array(16 * 128);
  const buses = new Map([[0, combined]]);
  for (let bus = 1; bus <= 4; bus++) buses.set(bus, new Float32Array(16 * 128));
  return {
    combined,
    buses,
    scratch: {
      allChannels: new Float32Array(16 * 128),
      mixing: new Float32Array(16 * 128),
      stereo: new Float32Array(2 * 128),
      mono: new Float32Array(128)
    }
  };
}

function createWasmArena(memory) {
  let floatOffset = 0;
  const allocate = length => {
    const view = new Float32Array(memory.buffer, floatOffset * Float32Array.BYTES_PER_ELEMENT, length);
    floatOffset += length;
    return view;
  };
  const combined = allocate(16 * 128);
  const buses = new Map([[0, combined]]);
  for (let bus = 1; bus <= 4; bus++) buses.set(bus, allocate(16 * 128));
  return {
    combined,
    buses,
    scratch: {
      allChannels: allocate(16 * 128),
      mixing: allocate(16 * 128),
      stereo: allocate(2 * 128),
      mono: allocate(128)
    }
  };
}

function createBinding(options = {}) {
  const calls = [];
  const arena = options.arena ?? createArena();
  const pointerViews = new Map();
  let pointer = 4096;
  for (const view of [
    arena.combined,
    ...arena.buses.values(),
    arena.scratch.allChannels,
    arena.scratch.mixing,
    arena.scratch.stereo,
    arena.scratch.mono
  ]) {
    if (!pointerViews.has(view)) {
      pointerViews.set(view, pointer);
      pointer += view.byteLength + 64;
    }
  }
  const viewsByPointer = new Map([...pointerViews].map(([view, ptr]) => [ptr, view]));
  const processStatuses = [...(options.processStatuses ?? [])];
  const pipelineProcessStatuses = [...(options.pipelineProcessStatuses ?? [])];
  const telemetryBytes = [...(options.telemetryBytes ?? [])];
  let nextInstance = 100;
  let lastPipelineDescriptor = new Uint8Array(0);
  let unexpectedMemoryGrowth = false;
  const binding = {
    calls,
    arena,
    memory: options.memory,
    factoryOptions: null,
    lastTelemetryDroppedFrames: options.telemetryDroppedFrames ?? 0,
    createEngine() {
      calls.push(['createEngine']);
      return 1;
    },
    prepare(...args) {
      calls.push(['prepare', ...args]);
      return options.prepareStatus ?? 0;
    },
    prepareMidiTransport() {},
    getCapabilities() {
      calls.push(['getCapabilities']);
      return options.capabilities ?? {
        abiVersion: 1,
        simd: false,
        kernels: [{ name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0, kernelIndex: 0 }]
      };
    },
    getArenaViews() {
      calls.push(['getArenaViews']);
      return arena;
    },
    createInstance(type) {
      calls.push(['createInstance', type]);
      return options.createInstanceResult ?? nextInstance++;
    },
    destroyInstance(id) {
      calls.push(['destroyInstance', id]);
    },
    instanceSetTap(id, tapId) {
      calls.push(['instanceSetTap', id, tapId]);
      return options.tapStatus ?? 0;
    },
    instanceSetAnalysisSource(consumer, producer) {
      calls.push(['instanceSetAnalysisSource', consumer, producer]);
      return 0;
    },
    instanceLatency(id) {
      calls.push(['instanceLatency', id]);
      return typeof options.instanceLatency === 'function'
        ? options.instanceLatency(id)
        : (options.instanceLatency ?? 0);
    },
    instanceSetParams(id, params, hash) {
      calls.push(['instanceSetParams', id, [...params], hash]);
      return options.paramsStatus ?? 0;
    },
    instanceRuntimeEvent(id) {
      calls.push(['instanceRuntimeEvent', id]);
      const state = typeof options.runtimeEvent === 'function'
        ? options.runtimeEvent(id)
        : options.runtimeEvent;
      return state ?? { generation: 0, latched: false, cause: 0 };
    },
    instanceSetParamBytes(id, params, hash) {
      calls.push(['instanceSetParamBytes', id, [...params], hash]);
      return options.paramBytesStatus ?? 0;
    },
    instanceSetAsset(id, slot, payload, beginInfo, formatTag) {
      calls.push(['instanceSetAsset', id, slot, [...new Uint8Array(payload)], { ...beginInfo }, formatTag]);
      return typeof options.assetCommitStatus === 'function'
        ? options.assetCommitStatus(id, slot, payload, beginInfo, formatTag)
        : (options.assetCommitStatus ?? 0);
    },
    instanceAssetState(id, slot) {
      calls.push(['instanceAssetState', id, slot]);
      return typeof options.assetState === 'function'
        ? options.assetState(id, slot)
        : (options.assetState ?? 3);
    },
    instanceAssetAbort(id, slot) {
      calls.push(['instanceAssetAbort', id, slot]);
    },
    pointerForArenaView(view) {
      calls.push(['pointerForArenaView', view]);
      for (const [arenaView, address] of pointerViews) {
        if (view.buffer === arenaView.buffer && view.byteOffset >= arenaView.byteOffset &&
            view.byteOffset + view.byteLength <= arenaView.byteOffset + arenaView.byteLength) {
          const result = address + view.byteOffset - arenaView.byteOffset;
          if (!viewsByPointer.has(result)) viewsByPointer.set(result, view);
          return result;
        }
      }
      return null;
    },
    instanceProcess(id, audioPtr, channels, frames, time) {
      calls.push(['instanceProcess', id, audioPtr, channels, frames, time]);
      const status = processStatuses.length > 0 ? processStatuses.shift() : 0;
      if (status === 0 || options.instanceMutateOnFailure) {
        const view = viewsByPointer.get(audioPtr);
        if (typeof options.instanceProcessImpl === 'function') {
          options.instanceProcessImpl(id, view, channels, frames);
        } else {
          for (let index = 0; index < channels * frames; index++) view[index] *= options.wasmGain ?? 2;
        }
      }
      if (options.growMemoryOnInstanceProcess) {
        binding.memory.grow(1);
        binding.factoryOptions?.onUnexpectedMemoryGrowth?.();
      }
      if (options.instanceProcessError) throw options.instanceProcessError;
      return status;
    },
    pipelineConfigure(descriptor) {
      const copy = Uint8Array.from(descriptor);
      lastPipelineDescriptor = copy;
      calls.push(['pipelineConfigure', copy]);
      return options.pipelineConfigureStatus ?? -6;
    },
    pipelineLatency() {
      const nodeCount = lastPipelineDescriptor.byteLength >= 8
        ? new DataView(
          lastPipelineDescriptor.buffer,
          lastPipelineDescriptor.byteOffset,
          lastPipelineDescriptor.byteLength
        ).getUint32(4, true)
        : 0;
      const configuredLatency = options.pipelineLatency ?? options.instanceLatency ?? 0;
      const latency = nodeCount === 0
        ? 0
        : (typeof configuredLatency === 'function'
          ? configuredLatency(lastPipelineDescriptor)
          : configuredLatency);
      calls.push(['pipelineLatency', latency]);
      return latency;
    },
    pipelineProcess(channels, frames, time, masterBypass) {
      calls.push(['pipelineProcess', channels, frames, time, masterBypass]);
      const status = pipelineProcessStatuses.length > 0 ? pipelineProcessStatuses.shift() : 0;
      if (status === 0 || options.pipelineMutateOnFailure) {
        for (let index = 0; index < channels * frames; index++) {
          arena.combined[index] *= options.pipelineGain ?? 2;
        }
      }
      if (options.growMemoryOnPipelineProcess) {
        binding.memory.grow(1);
        binding.factoryOptions?.onUnexpectedMemoryGrowth?.();
      }
      if (options.pipelineProcessError) throw options.pipelineProcessError;
      options.onPipelineProcess?.(channels, frames, time, masterBypass);
      return status;
    },
    telemetryRead(packet) {
      calls.push(['telemetryRead', packet]);
      return telemetryBytes.length > 0 ? telemetryBytes.shift() : 0;
    },
    setTelemetryRate(hz) {
      calls.push(['setTelemetryRate', hz]);
      return options.telemetryRateStatus ?? 0;
    },
    checkMemoryBuffer() {
      calls.push(['checkMemoryBuffer']);
      const result = unexpectedMemoryGrowth;
      unexpectedMemoryGrowth = false;
      return result;
    },
    makeMemoryUnexpected() {
      unexpectedMemoryGrowth = true;
    },
    reset() {
      calls.push(['reset']);
      return 0;
    },
    close() {
      calls.push(['close']);
    }
  };
  return binding;
}

function createPreviewNoiseMath() {
  let seed = 12345;
  return Object.assign(Object.create(Math), { random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  } });
}

async function createWorkletHarness(options = {}) {
  const source = await fs.readFile(processorPath, 'utf8');
  const injected = options.useInjectedBinding ? source : source.replace(
    /\/\/ __ETDSP_BINDING_INJECT_START__[\s\S]*?\/\/ __ETDSP_BINDING_INJECT_END__/,
    `// __ETDSP_BINDING_INJECT_START__
async function instantiateDspBinding(payload, options) {
  return globalThis.__instantiateDspBinding(payload, options);
}
// __ETDSP_BINDING_INJECT_END__`
  );
  const posts = [];
  const warnings = [];
  const factories = [];
  let ProcessorClass = null;
  let KeepaliveProcessorClass = null;
  const binding = options.binding ?? createBinding(options.bindingOptions);
  class FakePort {
    constructor() {
      this.onmessage = null;
    }
    postMessage(message, transfer = []) {
      posts.push({ message, transfer });
    }
  }
  class FakeAudioWorkletProcessor {
    constructor() {
      this.port = new FakePort();
    }
  }
  const sandbox = {
    ...(options.useInjectedBinding ? { WebAssembly } : { findUpstreamAnalysisSource }),
    ArrayBuffer,
    Math: options.math ?? Math,
    DataView,
    Float32Array: options.Float32Array ?? Float32Array,
    Map,
    Set,
    Uint8Array,
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    console: {
      log() {},
      error() {},
      warn(...args) { warnings.push(args.join(' ')); }
    },
    performance: {
      now: options.performanceNow ?? (() => 0)
    },
    currentTime: 0,
    currentFrame: 0,
    sampleRate: options.sampleRate ?? 48000,
    __instantiateDspBinding: async (payload, factoryOptions) => {
      factories.push({ payload, factoryOptions });
      if (options.instantiateError) throw options.instantiateError;
      binding.factoryOptions = factoryOptions;
      return binding;
    },
    registerProcessor(name, constructor) {
      if (name === 'plugin-processor') {
        ProcessorClass = constructor;
      } else if (name === 'realtime-output-keepalive-processor') {
        KeepaliveProcessorClass = constructor;
      } else {
        assert.fail(`Unexpected processor registration: ${name}`);
      }
    }
  };
  if (options.multiresSpectrum) {
    vm.runInNewContext(await fs.readFile(path.join(repoRoot, 'plugins/multires-spectrum.js'), 'utf8'), sandbox);
  }
  vm.runInNewContext(injected, sandbox, { filename: processorPath });
  assert.ok(ProcessorClass);
  assert.ok(KeepaliveProcessorClass);
  const processor = new ProcessorClass({
    processorOptions: {
      initialOutputChannelCount: options.outputChannels ?? 2,
      lowLatencyMode: false,
      ...options.processorOptions
    }
  });
  if (!options.gate) {
    // Most tests observe the pipeline directly: hold the output gate open and
    // apply every mutation immediately.
    processor.transition.phase = 'open';
    processor.transition.gain = 1;
    processor.mutationDiscontinuity = () => false;
    processor.latencyPlansDiffer = () => false;
  }
  const send = async data => {
    processor.port.onmessage({ data });
    await flushAsyncWork();
  };
  return {
    binding,
    factories,
    posts,
    processor,
    send,
    warnings,
    KeepaliveProcessorClass,
    setContextFrame(frame) { sandbox.currentFrame = frame; }
  };
}

function pluginConfig(overrides = {}) {
  return {
    id: 7,
    type: 'VolumePlugin',
    enabled: true,
    parameters: { enabled: true },
    inputBus: 0,
    outputBus: 0,
    channel: 'A',
    wasmParams: Float32Array.of(1),
    wasmParamsHash: 0x1234,
    ...overrides
  };
}

test('SFZ analysis links require an unchanged upstream note input and survive display bypass', async () => {
  const harness = await createWorkletHarness();
  const processor = harness.processor;
  processor.dspLive = true;
  processor.dspBinding = harness.binding;
  processor.powerPolicy.displayDspBypassed = true;
  const producer = pluginConfig({ id: 1, type: 'NoteSpectrogramPlugin',
    parameters: { mn: 28, mx: 91 } });
  const consumer = pluginConfig({ id: 3, type: 'SFZNotePlayerPlugin',
    parameters: { mn: 28, mx: 91 } });
  const display = pluginConfig({ id: 2, type: 'LevelMeterPlugin' });
  processor.wasmInstances.set(1, { id: 101, ready: true });
  processor.wasmInstances.set(2, { id: 102, ready: true });
  processor.wasmInstances.set(3, { id: 103, ready: true });
  processor.plugins = [producer, display, consumer];
  processor.updateNetworkRoute();
  processor.rebuildDspLatencyPlan(new Map([[1, 0], [2, 0], [3, 0]]));
  assert.equal(processor.isDisplayOnlyDsp(producer), false);
  assert.equal(processor.isDisplayOnlyDsp(display), true);
  assert.deepEqual(harness.binding.calls.filter(call => call[0] === 'instanceSetAnalysisSource').at(-1),
    ['instanceSetAnalysisSource', 103, 101]);

  for (const mutate of [
    () => { producer.inputBus = 1; },
    () => { producer.channel = 'L'; },
    () => { producer.parameters.mn = 29; },
    () => { producer.enabled = false; },
    () => { display.type = 'VolumePlugin'; },
    () => { display.inputBus = 1; },
    () => { processor.wasmInstances.get(1).ready = false; },
    () => { processor.plugins.splice(0, 0, pluginConfig({ type: 'SectionPlugin', enabled: false })); }
  ]) {
    Object.assign(producer, { inputBus: 0, channel: 'A', enabled: true, parameters: { mn: 28, mx: 91 } });
    Object.assign(display, { type: 'LevelMeterPlugin', inputBus: 0 });
    processor.wasmInstances.get(1).ready = true;
    processor.plugins = [producer, display, consumer];
    processor.updateNetworkRoute();
    mutate();
    processor.rebuildDspLatencyPlan(new Map([[1, 0], [2, 0], [3, 0]]));
    assert.deepEqual(harness.binding.calls.filter(call => call[0] === 'instanceSetAnalysisSource').at(-1),
      ['instanceSetAnalysisSource', 103, 0]);
  }
  Object.assign(producer, { inputBus: 0, channel: 'A', enabled: true, parameters: { mn: 28, mx: 91 } });
  Object.assign(display, { type: 'LevelMeterPlugin', inputBus: 0 });
  processor.plugins = [producer, display, consumer];
  processor.updateNetworkRoute();
  processor.rebuildDspLatencyPlan(new Map([[1, 32], [2, 0], [3, 0]]));
  assert.equal(processor.noteAnalysisProducers.size, 0, 'Unequal aligned inputs must unlink');
});

test('Swing links only to compatible upstream rhythm analysis and keeps its producer active', async () => {
  const { processor, binding } = await createWorkletHarness();
  processor.dspLive = true;
  processor.dspBinding = binding;
  processor.powerPolicy.displayDspBypassed = true;
  const rhythm = pluginConfig({ id: 1, type: 'RhythmAnalyzerPlugin', parameters: { mn: 40, mx: 240, dm: 'drums' } });
  const middle = pluginConfig({ id: 2, type: 'LevelMeterPlugin' });
  const swing = pluginConfig({ id: 3, type: 'SwingPlugin' });
  processor.plugins = [rhythm, middle, swing];
  for (const plugin of processor.plugins) processor.wasmInstances.set(plugin.id, { id: 100 + plugin.id, ready: true });
  processor.updateNetworkRoute();
  const check = (source, latency = 0) => {
    processor.rebuildDspLatencyPlan(new Map([[1, latency], [2, 0], [3, 13440]]));
    assert.deepEqual(binding.calls.filter(call => call[0] === 'instanceSetAnalysisSource').at(-1),
      ['instanceSetAnalysisSource', 103, source]);
    assert.equal(processor.isDisplayDspExecutionBypassed(rhythm), !source && !rhythm.parameters.ck);
  };
  check(101);
  check(0, 32);
  rhythm.parameters.mn = 60;
  check(0);
  rhythm.parameters.mn = 40;
  rhythm.parameters.ck = true;
  check(0);
  rhythm.parameters.ck = false;
  middle.type = 'DelayPlugin';
  check(0);
  middle.outputBus = 1;
  check(101);
  swing.channel = 'R';
  check(0);
});

const TEST_WASM_EXECUTION_CAPABILITIES = Object.freeze({
  requiresWasm: true
});
const TEST_LIMITED_JS_FALLBACK_CAPABILITIES = Object.freeze({
  jsFallbackCapacity: Object.freeze({
    maxJsFallbackSampleChannels: 96000
  })
});
const TEST_STEREO_PAIR_WASM_CAPABILITIES = Object.freeze({
  requiresWasm: true,
  supportedSampleRates: Object.freeze([96000]),
  supportedChannelModes: Object.freeze(['stereo-pair'])
});
const TEST_G726_WASM_CAPABILITIES = Object.freeze({
  requiresWasm: true,
  supportedSampleRates: Object.freeze([
    44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000
  ]),
  supportedChannelModes: Object.freeze(['mono', 'stereo-pair'])
});
const TEST_GSM_WASM_CAPABILITIES = TEST_G726_WASM_CAPABILITIES;
const TEST_SBC_WASM_CAPABILITIES = TEST_G726_WASM_CAPABILITIES;
const TEST_MP3_WASM_CAPABILITIES = TEST_G726_WASM_CAPABILITIES;

test('realtime output keepalive remains active until the host stops it', async () => {
  const { KeepaliveProcessorClass } = await createWorkletHarness();
  const processor = new KeepaliveProcessorClass();

  assert.equal(processor.process(), true);
  processor.port.onmessage({ data: { type: 'stop' } });
  assert.equal(processor.process(), false);
});

function roomEqPluginConfig(overrides = {}) {
  return pluginConfig({
    type: 'RoomEqPlugin',
    executionCapabilities: TEST_WASM_EXECUTION_CAPABILITIES,
    parameters: { enabled: true, lt: '128', fd: 0, dy: 0, gn: 0 },
    wasmParams: Float32Array.of(1, 0, 0, 0),
    ...overrides
  });
}

function stereoPairWasmPluginConfig(overrides = {}) {
  return pluginConfig({
    type: 'TubeSimulatorPlugin',
    executionCapabilities: TEST_STEREO_PAIR_WASM_CAPABILITIES,
    channel: null,
    wasmParams: new Float32Array(8),
    wasmParamsHash: 0x5e01129f,
    ...overrides
  });
}

function g726WasmPluginConfig(overrides = {}) {
  return pluginConfig({
    type: 'G726ADPCMSimulatorPlugin',
    executionCapabilities: TEST_G726_WASM_CAPABILITIES,
    channel: null,
    parameters: { enabled: true, br: '40', og: 0, mx: 100 },
    wasmParams: Float32Array.of(3, 0, 100),
    wasmParamsHash: 0xee385372,
    ...overrides
  });
}

function gsmWasmPluginConfig(overrides = {}) {
  return pluginConfig({
    type: 'GSMFullRateSimulatorPlugin',
    executionCapabilities: TEST_GSM_WASM_CAPABILITIES,
    channel: null,
    parameters: { enabled: true, tc: 3, og: 0, mx: 100 },
    wasmParams: Float32Array.of(3, 0, 100),
    wasmParamsHash: 0x645dea59,
    ...overrides
  });
}

function sbcWasmPluginConfig(overrides = {}) {
  return pluginConfig({
    type: 'BluetoothSBCSimulatorPlugin',
    executionCapabilities: TEST_SBC_WASM_CAPABILITIES,
    channel: null,
    parameters: { enabled: true, bp: 35, cm: 'Joint Stereo', bl: '16', og: 0, mx: 100 },
    wasmParams: Float32Array.of(35, 0, 3, 0, 100),
    wasmParamsHash: 0x8408320d,
    ...overrides
  });
}

function mp3WasmPluginConfig(overrides = {}) {
  return pluginConfig({
    type: 'MP3CodecSimulatorPlugin',
    executionCapabilities: TEST_MP3_WASM_CAPABILITIES,
    channel: null,
    parameters: {
      enabled: true, cr: '44.1 kHz (MPEG-1)', br: '64', sm: 'Joint Stereo', rv: true,
      og: 0, mx: 100
    },
    wasmParams: Float32Array.of(1, 2, 0, 1, 0, 100),
    wasmParamsHash: 0xce4e5811,
    ...overrides
  });
}

function assetPayload(sample = 1) {
  const payload = new ArrayBuffer(36);
  const header = new DataView(payload);
  header.setUint32(0, 0x31415445, true);
  header.setUint32(4, 1, true);
  header.setUint32(8, 1, true);
  header.setUint32(12, 48000, true);
  header.setUint32(16, 1, true);
  new Float32Array(payload, 32)[0] = sample;
  return payload;
}

async function registerFallback(harness) {
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'VolumePlugin',
    processor: 'for (let i = 0; i < data.length; i++) data[i] += 10; return data;'
  });
}

async function registerIdentityFallback(harness) {
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'VolumePlugin',
    processor: 'return data;'
  });
}

async function registerFrequencyShifterFallback(harness) {
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'FrequencyShifterPlugin',
    processor: `
      const delay = parameters.sampleRate <= 48000 ? 114 :
        (parameters.sampleRate <= 96000 ? 228 : 456);
      if (context.delay !== delay || context.channelCount !== parameters.channelCount) {
        context.delay = delay;
        context.channelCount = parameters.channelCount;
        context.histories = Array.from(
          { length: parameters.channelCount },
          () => new Float32Array(delay + 1)
        );
        context.positions = new Uint32Array(parameters.channelCount);
      }
      for (let channel = 0; channel < parameters.channelCount; channel++) {
        const history = context.histories[channel];
        let position = context.positions[channel];
        const offset = channel * parameters.blockSize;
        for (let frame = 0; frame < parameters.blockSize; frame++) {
          history[position] = data[offset + frame];
          let read = position - delay;
          if (read < 0) read += history.length;
          data[offset + frame] = history[read];
          position++;
          if (position === history.length) position = 0;
        }
        context.positions[channel] = position;
      }
      return data;
    `
  });
}

async function registerObservedFallback(harness, pluginType, gain = 100) {
  await harness.send({
    type: 'registerProcessor',
    pluginType,
    processor: `
      context.jsRuns = (context.jsRuns || 0) + 1;
      for (let i = 0; i < data.length; i++) data[i] += ${gain};
      return data;
    `
  });
}

function frequencyShifterPluginConfig(overrides = {}) {
  return pluginConfig({
    type: 'FrequencyShifterPlugin',
    executionCapabilities: TEST_LIMITED_JS_FALLBACK_CAPABILITIES,
    parameters: { enabled: true },
    wasmParams: new Float32Array(9),
    wasmParamsHash: 0x6e8d666c,
    ...overrides
  });
}

function routedLatencyPlugins() {
  return [
    frequencyShifterPluginConfig({ id: 7, inputBus: 0, outputBus: 1 }),
    pluginConfig({ id: 8, inputBus: 0, outputBus: 1 }),
    pluginConfig({ id: 9, inputBus: 1, outputBus: 0 })
  ];
}

function processRoutedImpulse(processor, latency) {
  const quanta = Math.floor(latency / 128) + 1;
  const rendered = [];
  for (let quantum = 0; quantum < quanta; quantum++) {
    const input = Array.from({ length: 2 }, () => new Float32Array(128));
    if (quantum === 0) {
      input[0][0] = 1;
      input[1][0] = 1;
    }
    const output = Array.from({ length: 2 }, () => new Float32Array(128));
    assert.equal(processor.process([input], [output], {}), true);
    rendered.push(output);
  }
  for (let frame = 0; frame < latency; frame++) {
    const quantum = Math.floor(frame / 128);
    const offset = frame % 128;
    const expectedNoise = Math.fround(
      (frame & 1) === 0 ? DENORMAL_NOISE_AMPLITUDE : -DENORMAL_NOISE_AMPLITUDE
    );
    assert.equal(rendered[quantum][0][offset], expectedNoise);
    assert.equal(rendered[quantum][1][offset], expectedNoise);
  }
  const quantum = Math.floor(latency / 128);
  const offset = latency % 128;
  assert.equal(rendered[quantum][0][offset], 3);
  assert.equal(rendered[quantum][1][offset], 3);
}

function processBlock(processor, value = 1, channelCount = 2, frameCount = 128) {
  const input = Array.from(
    { length: channelCount },
    () => Float32Array.from({ length: frameCount }, () => value)
  );
  const output = Array.from({ length: channelCount }, () => new Float32Array(frameCount));
  assert.equal(processor.process([input], [output], {}), true);
  return output;
}

function messagesOf(posts, type) {
  return posts.filter(entry => entry.message.type === type);
}

test('Visualizer taps analyze pre-delay output without changing audio and release with visibility', async () => {
  const captured = [];
  const binding = createBinding({
    capabilities: { abiVersion: 1, simd: false, kernels: [
      { name: 'SpectrumAnalyzerPlugin', hash: 0x3e6e0819, byteCapacity: 0, kernelIndex: 0 }
    ] },
    instanceProcessImpl(_id, view, channels, frames) {
      captured.push([view[0], view[frames], channels]);
      view.fill(99, 0, channels * frames);
    }
  });
  const h = await createWorkletHarness({ binding });
  const tapId = 0xf0000000;
  await h.send({ type: 'setVisualizerSources', sources: [{ tapId,
    type: 'SpectrumAnalyzerPlugin', params: Float32Array.of(-96, 12, 0),
    paramsHash: 0x3e6e0819, channel: 'L', gain: 2 }] });
  await h.send({ type: 'dspEnableTypes', types: ['SpectrumAnalyzerPlugin'] });
  await h.send({ type: 'dspModule', module: {} });
  assert.equal(h.processor.visualizerInstances.size, 1);
  await h.send({ type: 'setOutputDelay', samples: 128 });
  const output = processBlock(h.processor, 0.25);
  assert.deepEqual(captured[0], [0.5, 0.5, 2]);
  assert.equal(output[0][0], 0);
  assert.equal(output[1][0], 0);
  assert.equal(processBlock(h.processor, 0.5)[0][0], 0.25);
  h.processor.masterBypass = true;
  const beforePump = binding.calls.filter(call => call[0] === 'telemetryRead').length;
  assert.equal(processBlock(h.processor, 0.75)[0][0], 0.75);
  assert.deepEqual(captured.at(-1), [1.5, 1.5, 2]);
  assert.equal(binding.calls.filter(call => call[0] === 'telemetryRead').length, beforePump + 1);
  await h.send({ type: 'setVisualizerSources', sources: [] });
  assert.equal(h.processor.visualizerInstances.size, 0);
  const count = captured.length;
  processBlock(h.processor);
  assert.equal(captured.length, count);
});

test('frequency preview mixes only source channels before JS, WASM and bypass processing', async () => {
  for (const mode of ['js', 'wasm', 'bypass']) {
    const h = await createWorkletHarness({ outputChannels: 4 });
    await h.send({ type: 'registerProcessor', pluginType: 'VolumePlugin',
      processor: 'for (let i = 0; i < data.length; i++) data[i] *= 2; return data;' });
    if (mode === 'wasm') {
      await h.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
      await h.send({ type: 'dspModule', module: {} });
    }
    await h.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: mode === 'bypass' });
    await h.send({ type: 'frequencyPreview', frequency: 1000 });
    processBlock(h.processor, 0.125, 4);
    processBlock(h.processor, 0.125, 4);
    const input = Array.from({ length: 4 }, () => new Float32Array(128).fill(0.125));
    const output = input.map(() => new Float32Array(128));
    h.processor.process([input], [output], {});
    const gain = mode === 'bypass' ? 1 : 2;
    assert.ok(Math.abs(Math.max(...output[0]) - (0.125 + 10 ** (-12 / 20)) * gain) < 1e-6, mode);
    assert.deepEqual(output[0], output[1]);
    assert.ok(output[2].every(value => Math.abs(value - 0.125 * gain) < 1e-6), mode);
    assert.deepEqual(output[2], output[3]);
    assert.ok(input.every(channel => channel.every(value => value === 0.125)));
    if (mode === 'wasm') assert.ok(h.binding.calls.some(call => call[0] === 'instanceProcess'));
  }
});

test('band-pass noise preview follows its center frequency at a consistent RMS level', async () => {
  function spectralPower(samples, frequency, sampleRate) {
    let power = 0;
    for (let bin = -4; bin <= 4; bin++) {
      const step = 2 * Math.PI * (frequency / sampleRate + bin / samples.length);
      let real = 0;
      let imaginary = 0;
      for (let i = 0; i < samples.length; i++) {
        const value = samples[i] * (1 - Math.cos(2 * Math.PI * i / samples.length));
        real += value * Math.cos(step * i);
        imaginary += value * Math.sin(step * i);
      }
      power += real * real + imaginary * imaginary;
    }
    return power;
  }
  for (const sampleRate of [48000, 96000]) {
    const h = await createWorkletHarness({ sampleRate, math: createPreviewNoiseMath() });
    const input = [new Float32Array(1024)];
    for (const frequency of [500, 4000]) {
      await h.send({ type: 'frequencyPreview', frequency, sound: 'bandpassNoise' });
      for (let block = 0; block < 8; block++) h.processor._mixFrequencyPreview(input);
      const samples = new Float32Array(32768);
      for (let offset = 0; offset < samples.length; offset += 1024) {
        samples.set(h.processor._mixFrequencyPreview(input)[0], offset);
      }
      const rms = Math.sqrt(samples.reduce((power, value) => power + value * value, 0) / samples.length);
      assert.ok(Math.abs(rms - 10 ** (-12 / 20) / Math.sqrt(2)) < 0.02, `${frequency} Hz at ${sampleRate}: RMS ${rms}`);
      const center = spectralPower(samples, frequency, sampleRate);
      for (const outside of [frequency / 2, frequency * 2]) {
        assert.ok(center > spectralPower(samples, outside, sampleRate) * 4,
          `${frequency} Hz preview must attenuate ${outside} Hz at ${sampleRate}`);
      }
    }
  }
});

test('band-pass noise preview passes through the pipeline and stops after its release ramp', async () => {
  for (const mode of ['js', 'wasm', 'bypass']) {
    const h = await createWorkletHarness({ outputChannels: 4, math: createPreviewNoiseMath() });
    await h.send({ type: 'registerProcessor', pluginType: 'VolumePlugin',
      processor: 'for (let i = 0; i < data.length; i++) data[i] *= 2; return data;' });
    if (mode === 'wasm') {
      await h.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
      await h.send({ type: 'dspModule', module: {} });
    }
    await h.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: mode === 'bypass' });
    await h.send({ type: 'frequencyPreview', frequency: 1000, sound: 'bandpassNoise' });
    const output = processBlock(h.processor, 0.125, 4);
    const gain = mode === 'bypass' ? 1 : 2;
    assert.ok(output[0].every(Number.isFinite));
    assert.ok(output[0].some(value => Math.abs(value - 0.125 * gain) > 0.01));
    assert.deepEqual(output[0], output[1]);
    assert.ok(output[2].every(value => Math.abs(value - 0.125 * gain) < 1e-6));
    assert.deepEqual(output[2], output[3]);
    for (const frequency of [20, 22000, 20, 1000]) {
      await h.send({ type: 'frequencyPreview', frequency, sound: 'bandpassNoise' });
      for (let block = 0; block < 8; block++) {
        const samples = processBlock(h.processor, 0, 4)[0];
        const peak = samples.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
        assert.ok(samples.every(Number.isFinite) && peak < 2, `${mode}, ${frequency} Hz: peak ${peak}`);
      }
      assert.equal(h.processor.frequencyPreview.noise.frequency, frequency);
    }
    for (const stop of [{ type: 'frequencyPreview', frequency: null }, { type: 'reset' },
      { type: 'frequencyPreview', frequency: 24000, sound: 'bandpassNoise' }]) {
      await h.send(stop);
      assert.equal(h.processor.frequencyPreview.sound, 'bandpassNoise');
      assert.ok(h.processor.frequencyPreview.gain > 0);
      const input = [new Float32Array(128)];
      for (let block = 0; block < 3; block++) h.processor._mixFrequencyPreview(input);
      assert.equal(h.processor._mixFrequencyPreview(input), input);
      await h.send({ type: 'frequencyPreview', frequency: 1000, sound: 'bandpassNoise' });
      h.processor._mixFrequencyPreview(input);
    }
    await h.send({ type: 'frequencyPreview', frequency: 440, sound: 'unknown' });
    assert.equal(h.processor.frequencyPreview.sound, 'sine');
  }
});

test('frequency preview pauses every Tonal measurement across insertion and parameter updates', async () => {
  const type = 'TonalBalanceEQPlugin';
  const spec = JSON.parse(await fs.readFile(path.join(repoRoot, 'dsp/plugins/eq/tonal_balance_eq/params.json'), 'utf8'));
  assert.equal(spec.fields.at(-1).name, 'measurementPaused');
  const params = new Float32Array(spec.fields.reduce((count, field) => count + (field.count ?? 1), 0));
  const h = await createWorkletHarness({ bindingOptions: {
    capabilities: { abiVersion: 1, simd: false, kernels: [{ name: type, hash: 0x1234, byteCapacity: 0, kernelIndex: 0 }] }
  } });
  const plugin = id => pluginConfig({ id, type, wasmParams: params });
  await h.send({ type: 'dspModule', module: {} });
  await h.send({ type: 'dspEnableTypes', types: [type] });
  await h.send({ type: 'updatePlugins', plugins: [plugin(7), plugin(8)], masterBypass: false });
  const latest = id => h.binding.calls.filter(call => call[0] === 'instanceSetParams' &&
    call[1] === h.processor.wasmInstances.get(id).id).at(-1)[2];
  assert.equal(latest(7).at(-1), 0);
  await h.send({ type: 'frequencyPreview', frequency: 440 });
  assert.equal(latest(7).at(-1), 1);
  assert.equal(latest(8).at(-1), 1);
  assert.equal(params.at(-1), 0, 'host control must not alter saved plugin parameters');
  const calls = h.binding.calls.length;
  await h.send({ type: 'frequencyPreview', frequency: 1000 });
  assert.equal(h.binding.calls.length, calls, 'retuning keeps the same measurement pause');
  const updated = params.slice();
  updated[1] = 50;
  await h.send({ type: 'updatePlugin', plugin: { ...plugin(7), wasmParams: updated } });
  assert.equal(latest(7)[1], 50);
  assert.equal(latest(7).at(-1), 1);
  await h.send({ type: 'addPlugin', plugin: plugin(9) });
  assert.equal(latest(9).at(-1), 1);
  await h.send({ type: 'frequencyPreview', frequency: null });
  for (const id of [7, 8, 9]) assert.equal(latest(id).at(-1), 0);
  assert.equal(latest(7)[1], 50);
});

test('frequency preview ramps, keeps phase on retuning and stops on reset or Nyquist', async () => {
  const h = await createWorkletHarness();
  const input = [new Float32Array(64)];
  assert.equal(h.processor._mixFrequencyPreview(input), input);
  await h.send({ type: 'frequencyPreview', frequency: 1000 });
  const first = h.processor._mixFrequencyPreview(input);
  assert.ok(Math.abs(first[0][12] - 10 ** (-12 / 20) * 13 / 240) < 1e-7);
  const phase = h.processor.frequencyPreview.phase;
  const gain = h.processor.frequencyPreview.gain;
  await h.send({ type: 'frequencyPreview', frequency: 2000 });
  const next = h.processor._mixFrequencyPreview(input);
  assert.equal(first, next);
  assert.ok(Math.abs(next[0][0] - Math.sin(phase) * 10 ** (-12 / 20) * (gain + 1 / 240)) < 1e-7);
  await h.send({ type: 'frequencyPreview', frequency: null });
  h.processor._mixFrequencyPreview(input);
  const fadingGain = h.processor.frequencyPreview.gain;
  assert.ok(fadingGain > 0 && fadingGain < gain * 2);
  await h.send({ type: 'frequencyPreview', frequency: 500 });
  h.processor._mixFrequencyPreview(input);
  assert.ok(h.processor.frequencyPreview.gain > fadingGain);
  for (const stop of [{ type: 'reset' }, { type: 'frequencyPreview', frequency: 24000 }]) {
    await h.send(stop);
    for (let i = 0; i < 4; i++) h.processor._mixFrequencyPreview(input);
    assert.equal(h.processor._mixFrequencyPreview(input), input);
    await h.send({ type: 'frequencyPreview', frequency: 500 });
    h.processor._mixFrequencyPreview([new Float32Array(512)]);
  }
});

test('JavaScript fallback rebases denormal noise before Dynamic Saturation', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'VolumePlugin',
    processor: `
      const gain = 10 ** ((parameters.vl ?? 0) / 20);
      for (let sample = 0; sample < data.length; sample++) data[sample] *= gain;
      return data;
    `
  });
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'DynamicSaturationPlugin',
    processor: `
      context.inputWasExactlySilent = data.every(sample => sample === 0);
      return data;
    `
  });
  for (const volumeCount of [1, 4]) {
    await harness.send({
      type: 'updatePlugins',
      plugins: [
        ...Array.from({ length: volumeCount }, (_, index) => pluginConfig({
          id: 7 + index,
          parameters: { enabled: true, vl: volumeCount === 1 ? 0 : 24 }
        })),
        pluginConfig({ id: 20, type: 'DynamicSaturationPlugin' })
      ],
      masterBypass: false
    });

    const output = processBlock(harness.processor, 0);
    assert.equal(harness.processor.pluginContexts.get(20).inputWasExactlySilent, true);
    for (const channel of output) {
      for (let frame = 0; frame < channel.length; frame++) {
        assert.equal(channel[frame], Math.fround(
          (frame & 1) === 0 ? DENORMAL_NOISE_AMPLITUDE : -DENORMAL_NOISE_AMPLITUDE
        ));
      }
    }
  }
});

test('worklet reports one-second average pipeline CPU usage against the render budget',
  async () => {
  const elapsedValues = Array.from({ length: 375 }, (_, index) => index === 374 ? 4 : 1);
  const harness = await createWorkletHarness({
    performanceNow: () => elapsedValues.shift() ?? 0
  });

  for (let quantum = 0; quantum < 375; quantum++) {
    harness.processor.finishPipelineCpuMeasurement(0, 128);
  }

  const messages = messagesOf(harness.posts, 'pipelineCpuUsage').map(entry => entry.message);
  assert.equal(messages.length, 1);
  assert.ok(Math.abs(messages[0].average - 37.8) < 1e-9);
  assert.equal('peak' in messages[0], false);
  assert.equal(harness.processor.pipelineCpuFrames, 0);
  assert.equal(harness.processor.pipelineCpuElapsedMs, 0);
});

test('worklet drains a deadline credit before reporting effect-processing overruns', async () => {
  // 128 frames at 48 kHz is a 2.667 ms budget and the default credit is the
  // 10 ms render headroom, so a 10 ms quantum drains 7.33 ms of it and the
  // second overrun is the one that reports.
  let now = 0;
  let quantumMs = 10;
  const harness = await createWorkletHarness({
    performanceNow: () => {
      const value = now;
      now += quantumMs;
      return value;
    }
  });
  const overloadStates = () =>
    messagesOf(harness.posts, 'audioProcessingOverload').map(entry => entry.message.active);
  await registerFallback(harness);
  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: true
  });

  const enabledPlugin = pluginConfig();
  await harness.send({
    type: 'updatePlugins',
    plugins: [enabledPlugin],
    masterBypass: true
  });
  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), []);

  await harness.send({
    type: 'updatePlugins',
    plugins: [{ ...enabledPlugin, enabled: false }],
    masterBypass: false
  });
  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), []);

  await harness.send({
    type: 'updatePlugins',
    plugins: [enabledPlugin],
    masterBypass: false
  });
  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), []);

  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), [true]);

  // Back inside the budget the credit refills, and recovery is reported only
  // once the full headroom is back.
  quantumMs = 0;
  for (let quantum = 0; quantum < 5; quantum++) processBlock(harness.processor);
  assert.deepEqual(overloadStates(), [true]);
  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), [true, false]);

  quantumMs = 10;
  processBlock(harness.processor);
  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), [true, false, true]);

  await harness.send({
    type: 'updatePlugins',
    plugins: [enabledPlugin],
    masterBypass: true
  });
  assert.deepEqual(overloadStates(), [true, false, true, false]);
});

test('worklet sizes the overrun credit from the reported output headroom', async () => {
  let now = 0;
  const harness = await createWorkletHarness({
    performanceNow: () => {
      const value = now;
      now += 10;
      return value;
    }
  });
  const overloadStates = () =>
    messagesOf(harness.posts, 'audioProcessingOverload').map(entry => entry.message.active);
  await registerFallback(harness);
  // A 'playback' context reports a 20 ms render buffer, so it tolerates one
  // more 10 ms quantum than the 10 ms default before the credit runs out.
  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: true,
    headroomMs: 20
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig()],
    masterBypass: false
  });

  processBlock(harness.processor);
  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), []);

  processBlock(harness.processor);
  assert.deepEqual(overloadStates(), [true]);

  // Out-of-range figures fall back to the default headroom.
  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: true,
    headroomMs: 500
  });
  assert.equal(harness.processor.processingOverloadHeadroomMs, 20);
  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: true,
    headroomMs: 1
  });
  assert.equal(harness.processor.processingOverloadHeadroomMs, 8);
  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: true
  });
  assert.equal(harness.processor.processingOverloadHeadroomMs, 10);
});

test('worklet keeps quiet when clock quantisation pushes single quanta past the budget', async () => {
  // The worklet clock only has 1 ms granularity, so a pipeline that really
  // takes 2.4 ms -- 90 % of the 2.667 ms budget -- measures as a mix of 2 ms
  // and 3 ms and puts individual quanta, consecutive ones included, past the
  // deadline. Five entries keep the pattern coprime with the four clock reads
  // per block, so every block sees a different one.
  const measuredMs = [3, 3, 2, 2, 2];
  let now = 0;
  let index = 0;
  const harness = await createWorkletHarness({
    performanceNow: () => {
      const value = now;
      now += measuredMs[index++ % measuredMs.length];
      return value;
    }
  });
  await registerFallback(harness);
  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: true
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig()],
    masterBypass: false
  });

  for (let quantum = 0; quantum < 500; quantum++) processBlock(harness.processor);
  assert.deepEqual(messagesOf(harness.posts, 'audioProcessingOverload'), []);
});

test('worklet defers overload monitoring until the output fade has finished', async () => {
  let now = 0;
  const harness = await createWorkletHarness({
    performanceNow: () => {
      const value = now;
      now += 10;
      return value;
    }
  });
  await registerFallback(harness);
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig()],
    masterBypass: false
  });

  processBlock(harness.processor);
  assert.deepEqual(messagesOf(harness.posts, 'audioProcessingOverload'), []);

  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: true,
    delaySeconds: 2 * 128 / 48000
  });
  processBlock(harness.processor);
  processBlock(harness.processor);
  assert.deepEqual(messagesOf(harness.posts, 'audioProcessingOverload'), []);

  // Monitoring starts here, so the credit still absorbs the first 10 ms quantum.
  processBlock(harness.processor);
  assert.deepEqual(messagesOf(harness.posts, 'audioProcessingOverload'), []);

  processBlock(harness.processor);
  assert.deepEqual(
    messagesOf(harness.posts, 'audioProcessingOverload').map(entry => entry.message.active),
    [true]
  );

  await harness.send({
    type: 'setAudioProcessingOverloadMonitoring',
    enabled: false
  });
  processBlock(harness.processor);
  assert.deepEqual(
    messagesOf(harness.posts, 'audioProcessingOverload').map(entry => entry.message.active),
    [true, false]
  );
});

test('worklet asks for bytes when a compiled module cannot be deserialized', async () => {
  const harness = await createWorkletHarness();
  harness.processor.port.onmessageerror({ data: null });
  assert.equal(messagesOf(harness.posts, 'dspModuleRejected').length, 1);
});

test('worklet reconciles pre-module plugins, adopts every arena bus, and manages instance lifecycle', async () => {
  const harness = await createWorkletHarness();
  await registerFallback(harness);
  const first = pluginConfig();
  await harness.send({ type: 'updatePlugins', plugins: [first], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  assert.equal(harness.binding.calls.some(call => call[0] === 'createInstance'), false);

  const modulePayload = { compiled: true };
  await harness.send({ type: 'dspModule', module: modulePayload, simd: true, token: 7 });
  assert.equal(harness.factories.length, 1);
  assert.equal(harness.factories[0].payload, modulePayload);
  assert.deepEqual(harness.binding.calls.find(call => call[0] === 'prepare').slice(1), [48000, 16, 128, 256 * 1024]);
  assert.equal(harness.processor.dspLive, true);
  assert.equal(harness.processor.dspSimd, true);
  assert.equal(harness.processor.bufferPool.combined, harness.binding.arena.combined);
  for (let bus = 1; bus <= 4; bus++) {
    assert.equal(harness.processor.bufferPool.buses.get(bus), harness.binding.arena.buses.get(bus));
  }
  assert.deepEqual(harness.binding.calls.find(call => call[0] === 'instanceSetTap').slice(2), [7]);
  assert.deepEqual(harness.binding.calls.find(call => call[0] === 'instanceSetParams').slice(2), [[1], 0x1234]);
  assert.deepEqual(messagesOf(harness.posts, 'dspInitializing').map(entry => entry.message.token), [7]);
  assert.equal(messagesOf(harness.posts, 'dspReady').length, 1);

  const wasmOutput = processBlock(harness.processor);
  assert.equal(wasmOutput[0][0], 2);
  assert.equal(wasmOutput[1][0], 2);

  await harness.send({ type: 'updatePlugin', plugin: pluginConfig({ wasmParams: Float32Array.of(3) }) });
  assert.ok(harness.binding.calls.some(call => call[0] === 'instanceSetParams' && call[2][0] === 3));
  await harness.send({ type: 'addPlugin', plugin: pluginConfig({ id: 8 }), index: 0 });
  assert.equal(harness.processor.plugins[0].id, 8);
  assert.equal(harness.processor.wasmInstances.size, 2);
  await harness.send({ type: 'removePlugin', pluginId: 7 });
  assert.equal(harness.processor.wasmInstances.has(7), false);
  assert.ok(harness.binding.calls.some(call => call[0] === 'destroyInstance'));
  await harness.send({ type: 'reset' });
  assert.equal(harness.processor.plugins.length, 0);
  assert.equal(harness.processor.wasmInstances.size, 0);
  assert.ok(harness.binding.calls.some(call => call[0] === 'reset'));
});

test('worklet stages structured parameter bytes and rejects missing payloads', async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{ name: 'MatrixPlugin', hash: 0x07080f45, byteCapacity: 3076, kernelIndex: 0 }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'MatrixPlugin',
    processor: 'return data;'
  });
  const matrix = pluginConfig({
    type: 'MatrixPlugin',
    wasmParams: new Float32Array(0),
    wasmParamsHash: 0x07080f45,
    wasmParamBytes: Uint8Array.of(1, 0, 2, 0, 0, 0, 0, 1, 1, 0)
  });
  await harness.send({ type: 'updatePlugins', plugins: [matrix], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['MatrixPlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  assert.deepEqual(
    binding.calls.find(call => call[0] === 'instanceSetParamBytes').slice(2),
    [[1, 0, 2, 0, 0, 0, 0, 1, 1, 0], 0x07080f45]
  );
  assert.equal(harness.processor.wasmInstances.get(7).ready, true);

  await harness.send({
    type: 'updatePlugin',
    plugin: { ...matrix, wasmParamBytes: undefined }
  });
  assert.equal(harness.processor.wasmInstances.get(7).ready, false);
  assert.ok(messagesOf(harness.posts, 'dspFailed').some(
    entry => entry.message.stage === 'instance:7' &&
      entry.message.error.includes('set_param_bytes')
  ));
});

test('worklet re-stages cached assets after a forced instance reconcile', async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const payload = new ArrayBuffer(40);
  const header = new DataView(payload);
  header.setUint32(0, 0x31415445, true);
  header.setUint32(4, 1, true);
  header.setUint32(8, 2, true);
  header.setUint32(12, 48000, true);
  header.setUint32(16, 1, true);
  new Float32Array(payload, 32).set([1, 0.25]);
  await harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes: payload.byteLength, payload
  });
  let stagingCalls = binding.calls.filter(call => call[0] === 'instanceSetAsset');
  assert.equal(stagingCalls.length, 1);
  assert.equal(stagingCalls[0][1], 100);

  await harness.send({ type: 'dspEnableTypes', types: [] });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  stagingCalls = binding.calls.filter(call => call[0] === 'instanceSetAsset');
  assert.equal(stagingCalls.length, 2);
  assert.equal(stagingCalls[1][1], 101);
  assert.deepEqual(stagingCalls[1].slice(2), stagingCalls[0].slice(2));
  assert.ok(binding.calls.some(call => call[0] === 'destroyInstance' && call[1] === 100));
});

test('worklet re-stages cached assets when packed parameters make an instance ready', async () => {
  let reportedLatency = 0;
  let binding;
  binding = createBinding({
    instanceLatency: () => reportedLatency,
    assetCommitStatus() {
      const params = binding.calls.findLast(call => call[0] === 'instanceSetParams')?.[2];
      reportedLatency = 128 + (params?.[1] ?? 0);
      return 0;
    },
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'RoomEqPlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'updatePlugins',
    plugins: [roomEqPluginConfig({
      channel: 'L',
      parameters: { enabled: true, lt: '128', fd: 16384, dy: 0, gn: 0 },
      wasmParams: undefined
    })],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['RoomEqPlugin'] });
  await harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 1,
    footprintBytes: 1024, operationRevision: 1, payload: assetPayload(1)
  });
  assert.equal(binding.calls.some(call => call[0] === 'instanceSetAsset'), false);

  await harness.send({ type: 'dspModule', module: { compiled: true } });
  assert.equal(harness.processor.wasmInstances.get(7).ready, false);
  assert.equal(binding.calls.some(call => call[0] === 'instanceSetAsset'), false);

  await harness.send({
    type: 'updatePlugin',
    plugin: roomEqPluginConfig({
      channel: 'L',
      parameters: { enabled: true, lt: '128', fd: 16384, dy: 0, gn: 0 },
      wasmParams: Float32Array.of(1, 16384, 0, 0)
    })
  });

  const paramsIndex = binding.calls.findIndex(call => call[0] === 'instanceSetParams');
  const assetIndex = binding.calls.findIndex(call => call[0] === 'instanceSetAsset');
  assert.ok(paramsIndex >= 0 && assetIndex > paramsIndex);
  assert.equal(reportedLatency, 16512);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 16512);
  assert.deepEqual([...harness.processor.dspLatencyPlan.outputDelays], [0, 16512]);
});

test('worklet marks failed reconcile replay as destructive and drops stale asset bookkeeping', async () => {
  let stagingAttempt = 0;
  const binding = createBinding({
    assetCommitStatus() {
      stagingAttempt++;
      return stagingAttempt === 2 ? -2 : 0;
    },
    assetState: 3,
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  await harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes: 1024, operationRevision: 1, payload: assetPayload(0.25)
  });

  await harness.send({ type: 'dspEnableTypes', types: [] });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });

  const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
  assert.equal(rejection.operationRevision, 1);
  assert.equal(rejection.residentRetained, false);
  assert.equal(rejection.replayFailure, true);
  assert.equal(Object.hasOwn(rejection, 'retainedOperationRevision'), false);
  assert.equal(Object.hasOwn(rejection, 'retainedAssetState'), false);
  assert.equal(harness.processor.dspAssetCache.has(7), false);
  assert.equal(harness.processor.dspAssetStates.has(7), false);
  assert.equal(harness.processor.dspAssetStateRevisions.has(7), false);
});

test('worklet echoes asset operation revisions across set, clear, rejection, and replay', async () => {
  const binding = createBinding({
    assetState: 3,
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const sendAsset = (operationRevision, footprintBytes = 1024) => harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes, operationRevision, payload: assetPayload(operationRevision)
  });
  await sendAsset(1);
  await harness.send({
    type: 'clearPluginAsset', pluginId: 7, slot: 0, operationRevision: 2
  });
  await sendAsset(3);
  await sendAsset(3);
  await sendAsset(4, -1);

  const states = messagesOf(harness.posts, 'assetState').map(entry => entry.message);
  assert.deepEqual(states.slice(-4).map(message => [message.state, message.operationRevision]), [
    [3, 1],
    [0, 2],
    [3, 3],
    [3, 3]
  ]);
  const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
  assert.equal(rejection.reason, 'invalid-asset');
  assert.equal(rejection.operationRevision, 4);
  assert.equal(harness.processor.dspAssetCache.get(7).get(0).operationRevision, 3);
});

test('worklet echoes replay epochs through ACTIVE and forced replay rejection', async () => {
  let stagingAttempt = 0;
  const binding = createBinding({
    assetCommitStatus() {
      stagingAttempt++;
      return stagingAttempt === 2 ? -2 : 0;
    },
    assetState: 3,
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  const send = replayEpoch => harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes: 1024, operationRevision: 1, replayEpoch,
    payload: assetPayload(0.25)
  });

  await send(11);
  const active = messagesOf(harness.posts, 'assetState').at(-1).message;
  assert.equal(active.operationRevision, 1);
  assert.equal(active.replayEpoch, 11);
  assert.equal(harness.processor.dspAssetCache.get(7).get(0).replayEpoch, 11);

  await send(12);
  const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
  assert.equal(rejection.operationRevision, 1);
  assert.equal(rejection.replayEpoch, 12);
  assert.equal(rejection.replayFailure, true);
  assert.equal(rejection.residentRetained, false);
  assert.equal(harness.processor.dspAssetCache.has(7), false);
  assert.equal(harness.processor.dspAssetStateReplayEpochs.has(7), false);
});

test('worklet preserves a resident asset when a replacement is rejected', async () => {
  let stagingAttempt = 0;
  const binding = createBinding({
    assetCommitStatus() {
      stagingAttempt++;
      return stagingAttempt === 2 ? -2 : 0;
    },
    assetState: 3,
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const sendAsset = (sample, footprintBytes, operationRevision) => harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes, operationRevision, payload: assetPayload(sample)
  });
  await sendAsset(0.25, 1024, 1);
  await sendAsset(0.75, 2048, 2);

  const resident = harness.processor.dspAssetCache.get(7).get(0);
  assert.equal(resident.footprintBytes, 1024);
  assert.equal(resident.operationRevision, 1);
  assert.equal(new Float32Array(
    resident.payload.buffer,
    resident.payload.byteOffset + 32,
    1
  )[0], 0.25);
  assert.equal(harness.processor.dspAssetFootprintBytes(), 1024);
  assert.equal(harness.processor.dspAssetStates.get(7).get(0), 3);
  assert.equal(harness.processor.dspAssetStateRevisions.get(7).get(0), 1);
  assert.equal(messagesOf(harness.posts, 'assetState').some(entry =>
    entry.message.state === 3 && entry.message.operationRevision === 2
  ), false);
  const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
  assert.equal(rejection.reason, 'capacity');
  assert.equal(rejection.operationRevision, 2);
  assert.equal(rejection.residentRetained, true);
  assert.equal(rejection.replayFailure, false);
  assert.equal(rejection.retainedOperationRevision, 1);
  assert.equal(rejection.retainedAssetState, 3);

  await harness.send({ type: 'dspEnableTypes', types: [] });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  const stagingCalls = binding.calls.filter(call => call[0] === 'instanceSetAsset');
  assert.equal(stagingCalls.length, 3);
  assert.equal(new Float32Array(Uint8Array.from(stagingCalls.at(-1)[3]).buffer, 32, 1)[0], 0.25);
  assert.equal(messagesOf(harness.posts, 'assetState').at(-1).message.operationRevision, 1);
});

test('Room EQ replacement staging waits for one dry-ramp quantum before switching assets', async () => {
  let dryReady = false;
  const binding = createBinding({
    pipelineConfigureStatus: 0,
    assetState: () => 3 | (dryReady ? 1 << 16 : 0),
    onPipelineProcess() {
      dryReady = binding.calls.some(call =>
        call[0] === 'instanceSetParams' && call[2].length === 4 && call[2][0] === -1
      );
    },
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'RoomEqPlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'registerProcessor', pluginType: 'RoomEqPlugin', processor: 'return data;'
  });
  await harness.send({ type: 'updatePlugins', plugins: [roomEqPluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['RoomEqPlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  const sendAsset = (sample, operationRevision) => harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: operationRevision === 1 ? 128 : 0,
    rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes: 1024, operationRevision, payload: assetPayload(sample)
  });

  await sendAsset(0.25, 1);
  await sendAsset(0.75, 2);
  assert.equal(binding.calls.filter(call => call[0] === 'instanceSetAsset').length, 1);
  assert.ok(binding.calls.some(call =>
    call[0] === 'instanceSetParams' && call[2].length === 4 && call[2][0] === -1
  ));

  processBlock(harness.processor);
  assert.equal(binding.calls.filter(call => call[0] === 'instanceSetAsset').length, 1);
  processBlock(harness.processor);
  const stagingCalls = binding.calls.filter(call => call[0] === 'instanceSetAsset');
  assert.equal(stagingCalls.length, 2);
  const disableIndex = binding.calls.findLastIndex(call =>
    call[0] === 'instanceSetParams' && call[2].length === 4 && call[2][0] === -1
  );
  const replacementIndex = binding.calls.findLastIndex(call => call[0] === 'instanceSetAsset');
  assert.ok(disableIndex >= 0 && disableIndex < replacementIndex);
  const restoreIndex = binding.calls.findLastIndex(call =>
    call[0] === 'instanceSetParams' && call[2].length === 4 && call[2][0] === 1
  );
  assert.ok(restoreIndex > replacementIndex);
  assert.deepEqual(stagingCalls[1][3].slice(-4), [...new Uint8Array(new Float32Array([0.75]).buffer)]);
  assert.equal(harness.processor.dspAssetCache.get(7).get(0).operationRevision, 2);
});

test('FIR plugin replacements use the shared replacement handshake', async () => {
  for (const [type, params] of [
    ['BassManagementPlugin', new Float32Array(89)],
    ['FIRCrossoverPlugin', Float32Array.of(1, 0, 0)],
    ['FiveBandFIRPEQPlugin', Float32Array.of(1, 0)]
  ]) {
    const binding = createBinding({
      assetState: 3,
      capabilities: {
        abiVersion: 1,
        simd: false,
        kernels: [{
          name: type, hash: 0x1234, byteCapacity: 0,
          assetCapacity: 4096, kernelIndex: 0
        }]
      }
    });
    const harness = await createWorkletHarness({ binding });
    await harness.send({
      type: 'registerProcessor', pluginType: type, processor: 'return data;'
    });
    await harness.send({
      type: 'updatePlugins',
      plugins: [roomEqPluginConfig({
        type,
        parameters: { enabled: true, lt: '128', fd: 0, gn: 0 },
        wasmParams: params
      })],
      masterBypass: false
    });
    await harness.send({ type: 'dspEnableTypes', types: [type] });
    await harness.send({ type: 'dspModule', module: { compiled: true } });
    const sendAsset = operationRevision => harness.send({
      type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
      headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0,
      processingChannels: 2, footprintBytes: 1024, operationRevision,
      payload: assetPayload(operationRevision)
    });

    await sendAsset(1);
    await sendAsset(2);
    assert.equal(binding.calls.filter(call => call[0] === 'instanceSetAsset').length, 1);
    assert.ok(binding.calls.some(call =>
      call[0] === 'instanceSetParams' && call[2].length === params.length && call[2][0] === -1
    ));
  }
});

test('Speaker Virtualizer replacement survives channel-width bypass after an active asset', async () => {
  const type = 'SpeakerVirtualizerPlugin';
  const binding = createBinding({ assetState: 3, capabilities: {
    abiVersion: 1, simd: false,
    kernels: [{ name: type, hash: 0x1234, byteCapacity: 0, assetCapacity: 4096, kernelIndex: 0 }]
  } });
  const harness = await createWorkletHarness({ binding });
  const { processor, posts, send } = harness;
  const config = (channel, minimumChannelCount) => roomEqPluginConfig({
    type, channel, wasmParams: Float32Array.of(1, 0), wasmParamsHash: 0x1234,
    executionCapabilities: { requiresWasm: true, supportedSampleRates: [48000],
      supportedChannelModes: [channel === 'A' ? 'all' : 'stereo-pair'], minimumChannelCount }
  });
  const asset = (operationRevision, processingChannels) => send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0,
    processingChannels, footprintBytes: 1024, operationRevision, payload: assetPayload(operationRevision)
  });
  const cacheRevision = () => processor.dspAssetCache.get(7).get(0).operationRevision;
  const latestStatus = () => messagesOf(posts, 'assetState').at(-1).message;
  await send({ type: 'updatePlugins', plugins: [config(null, 2)], masterBypass: false });
  await send({ type: 'dspEnableTypes', types: [type] });
  await send({ type: 'dspModule', module: {} });
  await asset(1, 2);
  assert.equal(latestStatus().state & 255, 3);

  await send({ type: 'updatePlugin', plugin: config('A', 6) });
  assert.equal(processor.wasmInstances.has(7), false);
  assert.equal(messagesOf(posts, 'dspExecutionState').at(-1).message.reason, 'unsupportedChannelMode');
  await asset(2, 6);
  assert.equal(cacheRevision(), 2);
  assert.equal(latestStatus().state & 255, 1);
  await send({ type: 'updateAudioConfig', outputChannels: 6 });
  assert.equal(latestStatus().state & 255, 3);
  assert.equal(latestStatus().operationRevision, 2);

  // An already deferred replacement also becomes pending when its processing instance disappears.
  await asset(3, 6);
  assert.equal(processor.dspDeferredAssetStages.get('7:0').candidate.operationRevision, 3);
  await send({ type: 'updateAudioConfig', outputChannels: 2 });
  assert.equal(processor.wasmInstances.has(7), false);
  assert.equal(cacheRevision(), 3);
  assert.equal(latestStatus().state & 255, 1);
  assert.equal(processor.dspDeferredAssetStages.has('7:0'), false);
  await asset(4, 6);
  await send({ type: 'updateAudioConfig', outputChannels: 6 });
  assert.equal(cacheRevision(), 4);
  assert.equal(latestStatus().operationRevision, 4);
  assert.equal(latestStatus().state & 255, 3);

  // Runtime fallback also removes the live instance. A later candidate must supersede its deferred replacement.
  await asset(5, 6);
  assert.equal(processor.dspDeferredAssetStages.get('7:0').candidate.operationRevision, 5);
  processor.runtimeFallback(processor.plugins.find(plugin => plugin.id === 7), 'test runtime failure');
  assert.equal(processor.wasmInstances.has(7), false);
  await asset(6, 6);
  assert.equal(cacheRevision(), 6);
  assert.equal(latestStatus().state & 255, 1);
  assert.equal(processor.dspDeferredAssetStages.has('7:0'), false);
  await send({ type: 'updatePlugin', plugin: config('A', 6) });
  assert.equal(latestStatus().operationRevision, 6);
  assert.equal(latestStatus().state & 255, 3);

  await asset(7, 6);
  processor.runtimeFallback(processor.plugins.find(plugin => plugin.id === 7), 'test runtime failure again');
  processBlock(processor, 0, 6);
  assert.equal(cacheRevision(), 7);
  assert.equal(latestStatus().state & 255, 1);
  assert.equal(processor.dspDeferredAssetStages.has('7:0'), false);
  await send({ type: 'updatePlugin', plugin: config('A', 6) });
  assert.equal(latestStatus().operationRevision, 7);
  assert.equal(latestStatus().state & 255, 3);
  assert.deepEqual(messagesOf(posts, 'assetLoadRejected'), []);
});

test('Speaker Virtualizer activates a queued real WASM matrix when the bus width increases at the same rate', async () => {
  const { buildIrAssetPayload, IR_ASSET_TOPOLOGY, packSpeakerVirtualizerAsset } = await import('../../js/ir-library/ir-asset-payload.js');
  const type = 'SpeakerVirtualizerPlugin';
  const packer = DSP_PARAM_PACKERS.get(type);
  const wasm = await fs.readFile(path.join(repoRoot, 'plugins/dsp/effetune-dsp.simd.wasm'));
  const binding = await instantiateDspBinding(wasm);
  const harness = await createWorkletHarness({ binding });
  const { processor, posts, send } = harness;
  const config = (channel, lc) => {
    const parameters = { enabled: true, lt: '128', fd: 160, st: 100, og: 0, lc,
      li: lc === 2 ? -1 : 3, lm: lc === 2 ? 1 : 17, cm: lc === 2 ? 0 : 4, lf: 1, lg: 0 };
    return pluginConfig({ type, channel, parameters, wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash,
      executionCapabilities: { requiresWasm: true, supportedSampleRates: [48000],
        supportedChannelModes: [channel === 'A' ? 'all' : 'stereo-pair'], minimumChannelCount: lc } });
  };
  const responses = count => Array.from({ length: count }, () => {
    const response = new Float32Array(1024);
    response[160] = 0.25;
    return response;
  });
  const stereo = buildIrAssetPayload({ channels: responses(4), sampleRate: 48000, topology: IR_ASSET_TOPOLOGY.trueStereo });
  const paths = [0, 1, 2, 4, 5].flatMap((inputSlot, index) => [0, 1].map(outputSlot => ({
    inputSlot, outputSlot, irChannel: outputSlot * 5 + index
  })));
  const matrix = packSpeakerVirtualizerAsset(buildIrAssetPayload({ channels: responses(10), sampleRate: 48000,
    topology: IR_ASSET_TOPOLOGY.matrix, paths }));
  const asset = (operationRevision, processingChannels, payload) => send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1, headBlock: 128,
    rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels,
    footprintBytes: 8 * 1024 * 1024, operationRevision, payload
  });
  const waitActive = (operationRevision, width) => {
    for (let n = 0; n < 128; n++) {
      processBlock(processor, 0, width);
      const status = messagesOf(posts, 'assetState').at(-1)?.message;
      if (status?.operationRevision === operationRevision && (status.state & 255) === 3) return;
    }
    assert.fail(`Asset revision ${operationRevision} did not activate`);
  };
  try {
    await send({ type: 'updatePlugins', plugins: [config(null, 2)], masterBypass: false });
    await send({ type: 'dspEnableTypes', types: [type] });
    await send({ type: 'dspModule', module: {} });
    await asset(1, 2, stereo);
    waitActive(1, 2);
    await send({ type: 'updatePlugin', plugin: config('A', 6) });
    assert.equal(processor.wasmInstances.has(7), false);
    await asset(2, 6, matrix);
    assert.equal(messagesOf(posts, 'assetState').at(-1).message.state & 255, 1);
    await send({ type: 'updateAudioConfig', outputChannels: 6, sampleRate: 48000 });
    waitActive(2, 6);
    let output;
    for (let n = 0; n < 16; n++) output = processBlock(processor, 0.1, 6);
    assert.ok(output[0].every(value => value > 0.05));
    assert.ok(output[1].every(value => value > 0.05));
    assert.ok(output.slice(2).every(channel => channel.every(value => Math.abs(value) < 1e-6)));
    assert.deepEqual(messagesOf(posts, 'assetLoadRejected'), []);
  } finally {
    processor.disableDspEngine();
  }
});

test('deferred Room EQ replacements reserve aggregate budget until staged or cleared', async () => {
  const binding = createBinding({
    assetState: 3,
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'RoomEqPlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'registerProcessor', pluginType: 'RoomEqPlugin', processor: 'return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [roomEqPluginConfig(), { ...roomEqPluginConfig(), id: 8 }],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['RoomEqPlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  const sendAsset = (pluginId, footprintBytes, operationRevision) => harness.send({
    type: 'setPluginAsset', pluginId, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0,
    processingChannels: 2, footprintBytes, operationRevision,
    payload: assetPayload(operationRevision)
  });

  await sendAsset(7, 64 * 1024 * 1024, 1);
  await sendAsset(7, 100 * 1024 * 1024, 2);
  assert.equal(harness.processor.dspAssetFootprintBytes(), 100 * 1024 * 1024);
  assert.equal(binding.calls.filter(call => call[0] === 'instanceSetAsset').length, 1);

  await sendAsset(8, 40 * 1024 * 1024, 1);
  assert.equal(messagesOf(harness.posts, 'assetLoadRejected').at(-1).message.reason, 'module-budget');
  assert.equal(harness.processor.dspAssetCache.has(8), false);

  await harness.send({
    type: 'clearPluginAsset', pluginId: 7, slot: 0, operationRevision: 3
  });
  assert.equal(harness.processor.dspAssetFootprintBytes(), 0);
  await sendAsset(8, 40 * 1024 * 1024, 2);
  assert.equal(harness.processor.dspAssetCache.get(8).get(0).operationRevision, 2);
});

test('Room EQ failed replacement is rejected only after the resident wet path ramps dry', async () => {
  let stagingAttempt = 0;
  let dryReady = false;
  let replacementFailed = false;
  const binding = createBinding({
    pipelineConfigureStatus: 0,
    assetCommitStatus() {
      stagingAttempt += 1;
      replacementFailed = stagingAttempt === 2;
      return replacementFailed ? -2 : 0;
    },
    assetState: () => replacementFailed ? 4 : 3 | (dryReady ? 1 << 16 : 0),
    onPipelineProcess() {
      dryReady = binding.calls.some(call =>
        call[0] === 'instanceSetParams' && call[2].length === 4 && call[2][0] === -1
      );
    },
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'RoomEqPlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'registerProcessor', pluginType: 'RoomEqPlugin', processor: 'return data;'
  });
  await harness.send({ type: 'updatePlugins', plugins: [roomEqPluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['RoomEqPlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  const sendAsset = (sample, operationRevision) => harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: operationRevision === 1 ? 128 : 0,
    rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes: 1024, operationRevision, payload: assetPayload(sample)
  });

  await sendAsset(0.25, 1);
  await sendAsset(0.75, 2);
  processBlock(harness.processor);
  assert.equal(messagesOf(harness.posts, 'assetLoadRejected').length, 0);
  processBlock(harness.processor);
  const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
  assert.equal(rejection.operationRevision, 2);
  assert.equal(rejection.residentRetained, false);
  assert.equal(harness.processor.dspAssetCache.has(7), false);
  const replacementIndex = binding.calls.findLastIndex(call => call[0] === 'instanceSetAsset');
  const restoreIndex = binding.calls.findLastIndex(call =>
    call[0] === 'instanceSetParams' && call[2].length === 4 && call[2][0] === 1
  );
  assert.ok(restoreIndex > replacementIndex);
});

test('worklet retains the immediate rapid predecessor in PREPARING or ACTIVE state', async () => {
  for (const retainedAssetState of [2, 3]) {
    let stagingAttempt = 0;
    let nativeState = 3;
    const binding = createBinding({
      assetCommitStatus() {
        stagingAttempt++;
        return stagingAttempt === 3 ? -2 : 0;
      },
      assetState: () => nativeState,
      capabilities: {
        abiVersion: 1,
        simd: false,
        kernels: [{
          name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
          assetCapacity: 4096, kernelIndex: 0
        }]
      }
    });
    const harness = await createWorkletHarness({ binding });
    await registerFallback(harness);
    await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
    await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
    await harness.send({ type: 'dspModule', module: { compiled: true } });
    const sendAsset = (sample, operationRevision, headBlock) => harness.send({
      type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
      headBlock, rateDivider: operationRevision, pathCount: 0, inputCount: 0,
      processingChannels: 2, footprintBytes: 1024, operationRevision,
      payload: assetPayload(sample)
    });

    await sendAsset(0.25, 1, 128);
    nativeState = 2;
    await sendAsset(0.5, 2, 256);
    nativeState = retainedAssetState;
    await sendAsset(0.75, 3, 512);

    const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
    assert.equal(rejection.operationRevision, 3);
    assert.equal(rejection.residentRetained, true);
    assert.equal(rejection.retainedOperationRevision, 2);
    assert.equal(rejection.retainedAssetState, retainedAssetState);
    const resident = harness.processor.dspAssetCache.get(7).get(0);
    assert.equal(resident.operationRevision, 2);
    assert.equal(resident.beginInfo.headBlock, 256);
    assert.equal(resident.beginInfo.rateDivider, 2);
    assert.equal(harness.processor.dspAssetStates.get(7).get(0), retainedAssetState);
    assert.equal(harness.processor.dspAssetStateRevisions.get(7).get(0), 2);

    if (retainedAssetState === 2) {
      nativeState = 3;
      harness.processor.pollDspAssetStates();
      const active = messagesOf(harness.posts, 'assetState').at(-1).message;
      assert.equal(active.operationRevision, 2);
      assert.equal(active.state, 3);
      assert.equal(harness.processor.dspAssetStates.get(7).get(0), 3);
    }
  }
});

test('worklet retains a cached STAGED predecessor on no-instance preflight rejection', async () => {
  const harness = await createWorkletHarness();
  const sendAsset = (operationRevision, footprintBytes) => harness.send({
    type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
    headBlock: operationRevision === 1 ? 128 : 256,
    rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes, operationRevision, payload: assetPayload(operationRevision)
  });

  await sendAsset(1, 1024);
  await sendAsset(2, 129 * 1024 * 1024);

  const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
  assert.equal(rejection.reason, 'module-budget');
  assert.equal(rejection.residentRetained, true);
  assert.equal(rejection.retainedOperationRevision, 1);
  assert.equal(rejection.retainedAssetState, 1);
  assert.equal(harness.processor.dspAssetCache.get(7).get(0).operationRevision, 1);
  assert.equal(harness.processor.dspAssetStates.get(7).get(0), 1);
  assert.equal(harness.processor.dspAssetStateRevisions.get(7).get(0), 1);
});

test('worklet prunes stale asset bookkeeping after destructive and initial staging failures', async () => {
  for (const initialFailure of [false, true]) {
    let stagingAttempt = 0;
    let nativeState = initialFailure ? 0 : 3;
    const binding = createBinding({
      assetCommitStatus() {
        stagingAttempt++;
        if (initialFailure || stagingAttempt === 2) {
          nativeState = initialFailure ? 0 : 4;
          return -2;
        }
        return 0;
      },
      assetState: () => nativeState,
      capabilities: {
        abiVersion: 1,
        simd: false,
        kernels: [{
          name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
          assetCapacity: 4096, kernelIndex: 0
        }]
      }
    });
    const harness = await createWorkletHarness({ binding });
    await registerFallback(harness);
    await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
    await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
    await harness.send({ type: 'dspModule', module: { compiled: true } });
    const sendAsset = operationRevision => harness.send({
      type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
      headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
      footprintBytes: 1024, operationRevision, payload: assetPayload(operationRevision)
    });
    await sendAsset(1);
    if (!initialFailure) await sendAsset(2);

    const rejection = messagesOf(harness.posts, 'assetLoadRejected').at(-1).message;
    assert.equal(rejection.residentRetained, false);
    assert.equal(Object.hasOwn(rejection, 'retainedOperationRevision'), false);
    assert.equal(Object.hasOwn(rejection, 'retainedAssetState'), false);
    assert.equal(harness.processor.dspAssetCache.has(7), false);
    assert.equal(harness.processor.dspAssetStates.has(7), false);
    assert.equal(harness.processor.dspAssetStateRevisions.has(7), false);
  }
});

test('worklet defers preparation outside the executable pipeline and resumes without re-staging', async () => {
  for (const deferredBy of ['plugin', 'section', 'master-bypass']) {
    let assetState = 2;
    let preparationEnabled = false;
    const binding = createBinding({
      assetState: () => assetState,
      pipelineConfigureStatus: 0,
      onPipelineProcess() {
        if (preparationEnabled) assetState = 3;
      },
      capabilities: {
        abiVersion: 1,
        simd: false,
        kernels: [{
          name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
          assetCapacity: 4096, kernelIndex: 0
        }]
      }
    });
    const harness = await createWorkletHarness({ binding });
    await registerFallback(harness);
    const enabledPlugin = pluginConfig();
    const disabledPlugin = pluginConfig({ enabled: false, parameters: { enabled: false } });
    const section = {
      id: 70,
      type: 'SectionPlugin',
      enabled: false,
      parameters: { enabled: false },
      inputBus: 0,
      outputBus: 0,
      channel: 'A'
    };
    const initialPlugins = deferredBy === 'plugin'
      ? [disabledPlugin]
      : deferredBy === 'section' ? [section, enabledPlugin] : [enabledPlugin];
    await harness.send({
      type: 'updatePlugins',
      plugins: initialPlugins,
      masterBypass: deferredBy === 'master-bypass'
    });
    await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
    await harness.send({ type: 'dspModule', module: { compiled: true } });
    await harness.send({
      type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
      headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
      footprintBytes: 1024, payload: assetPayload(0.25)
    });

    harness.processor.powerPolicy.pendingConfigWake = false;
    harness.processor.audioLevelMonitoring.isSleepMode = true;
    processBlock(harness.processor);
    assert.equal(assetState, 2, `${deferredBy} must leave preparation deferred`);
    assert.equal(harness.processor.powerPolicy.pendingConfigWake, false,
      `${deferredBy} must not keep requesting wake`);
    assert.equal(harness.processor.audioLevelMonitoring.isSleepMode, true,
      `${deferredBy} must not force legacy sleep off`);

    preparationEnabled = true;
    const resumedPlugins = deferredBy === 'section'
      ? [{ ...section, enabled: true, parameters: { enabled: true } }, enabledPlugin]
      : [enabledPlugin];
    await harness.send({
      type: 'updatePlugins',
      plugins: resumedPlugins,
      masterBypass: false
    });
    processBlock(harness.processor);
    processBlock(harness.processor);
    assert.equal(assetState, 3, `${deferredBy} must resume the staged preparation`);
    assert.equal(binding.calls.filter(call => call[0] === 'instanceSetAsset').length, 1,
      `${deferredBy} must not re-stage the asset`);
  }
});

test('worklet admits aggregate asset footprints across replace, clear, and reconcile', async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0,
        assetCapacity: 4096, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig(), pluginConfig({ id: 8 })],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const operationRevisions = new Map();
  const sendAsset = (pluginId, footprintBytes, sample) => {
    const operationRevision = (operationRevisions.get(pluginId) || 0) + 1;
    operationRevisions.set(pluginId, operationRevision);
    return harness.send({
    type: 'setPluginAsset', pluginId, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    footprintBytes, operationRevision, payload: assetPayload(sample)
    });
  };
  const mib = 1024 * 1024;
  await sendAsset(7, 80 * mib, 0.25);
  await harness.send({
    type: 'setPluginAsset', pluginId: 8, slot: 0, formatTag: 1,
    headBlock: 128, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2,
    operationRevision: 1, payload: assetPayload(0.5)
  });
  operationRevisions.set(8, 1);
  await sendAsset(8, 35, 0.5);
  assert.equal(messagesOf(harness.posts, 'assetLoadRejected').at(-1).message.reason,
    'invalid-asset');
  await sendAsset(8, 49 * mib, 0.5);
  let stagingCalls = binding.calls.filter(call => call[0] === 'instanceSetAsset');
  assert.equal(stagingCalls.length, 1);
  assert.equal(stagingCalls[0][1], 100);
  assert.equal(messagesOf(harness.posts, 'assetLoadRejected').at(-1).message.reason,
    'module-budget');
  assert.equal(harness.processor.dspAssetCache.has(8), false);

  await sendAsset(7, 127 * mib, 0.75);
  assert.equal(harness.processor.dspAssetCache.get(7).get(0).footprintBytes, 127 * mib);
  await sendAsset(8, 2 * mib, 1);
  stagingCalls = binding.calls.filter(call => call[0] === 'instanceSetAsset');
  assert.equal(stagingCalls.length, 2);
  assert.equal(harness.processor.dspAssetCache.has(8), false);

  await harness.send({ type: 'clearPluginAsset', pluginId: 7, slot: 0 });
  assert.ok(binding.calls.some(call => call[0] === 'instanceAssetAbort' && call[1] === 100));
  await sendAsset(8, 128 * mib, 0.5);
  assert.equal(harness.processor.dspAssetCache.get(8).get(0).footprintBytes, 128 * mib);
  const acceptedPayload = harness.processor.dspAssetCache.get(8).get(0).payload;
  assert.equal(new Float32Array(acceptedPayload.buffer, acceptedPayload.byteOffset + 32, 1)[0], 0.5);

  await sendAsset(8, 129 * mib, 1);
  await sendAsset(8, -1, 1);
  assert.equal(harness.processor.dspAssetCache.get(8).get(0).footprintBytes, 128 * mib);
  assert.equal(new Float32Array(acceptedPayload.buffer, acceptedPayload.byteOffset + 32, 1)[0], 0.5);
  assert.equal(messagesOf(harness.posts, 'assetLoadRejected').at(-1).message.reason,
    'invalid-asset');

  await harness.send({ type: 'dspEnableTypes', types: [] });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  stagingCalls = binding.calls.filter(call => call[0] === 'instanceSetAsset');
  assert.equal(stagingCalls.length, 4);
  assert.equal(stagingCalls.at(-1)[1], 103);
  assert.equal(new Float32Array(Uint8Array.from(stagingCalls.at(-1)[3]).buffer, 32, 1)[0], 0.5);
});

test('worklet applies a telemetry rate received before DSP initialization', async () => {
  const binding = createBinding();
  const harness = await createWorkletHarness({ binding });

  await harness.send({ type: 'dspSetTelemetryRate', hz: 15 });
  assert.equal(binding.calls.some(call => call[0] === 'setTelemetryRate'), false);

  await harness.send({ type: 'dspModule', module: { compiled: true } });
  assert.deepEqual(
    binding.calls.filter(call => call[0] === 'setTelemetryRate'),
    [['setTelemetryRate', 15]]
  );

  await harness.send({ type: 'dspSetTelemetryRate', hz: 0 });
  await harness.send({ type: 'dspSetTelemetryRate', hz: 60 });
  assert.deepEqual(
    binding.calls.filter(call => call[0] === 'setTelemetryRate'),
    [
      ['setTelemetryRate', 15],
      ['setTelemetryRate', 0],
      ['setTelemetryRate', 60]
    ]
  );
});

test('worklet uses one native pipeline call when every active node is WASM-ready', async () => {
  const binding = createBinding({
    pipelineConfigureStatus: 0,
    pipelineGain: 3
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      pluginConfig(),
      { id: 40, type: 'UnsupportedPlugin', enabled: false, parameters: {}, inputBus: 0, outputBus: 0 }
    ],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const configureCall = binding.calls.find(call => call[0] === 'pipelineConfigure');
  assert.ok(configureCall);
  assert.deepEqual(decodeDspPipelineDescriptor(configureCall[1]), {
    version: 1,
    nodes: [{
      instanceId: 100,
      enabled: 1,
      inputBus: 0,
      outputBus: 0,
      channelSpec: -2,
      sectionGate: 1
    }]
  });

  const output = processBlock(harness.processor);
  assert.equal(output[0][0], 3);
  assert.equal(output[1][0], 3);
  assert.equal(binding.calls.filter(call => call[0] === 'pipelineProcess').length, 1);
  assert.equal(binding.calls.filter(call => call[0] === 'instanceProcess').length, 0);
});

test('worklet invalidates a native descriptor before mutation and falls back when reconciliation throws', async () => {
  const binding = createBinding({
    pipelineConfigureStatus: 0,
    pipelineGain: 3,
    wasmGain: 2
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  assert.equal(processBlock(harness.processor)[0][0], 3);
  assert.equal(binding.calls.filter(call => call[0] === 'pipelineProcess').length, 1);

  binding.createInstance = type => {
    binding.calls.push(['createInstance', type]);
    throw new Error('instance allocation failed');
  };
  await harness.send({ type: 'addPlugin', plugin: pluginConfig({ id: 8 }) });

  assert.deepEqual(harness.processor.plugins.map(plugin => plugin.id), [7, 8]);
  assert.equal(harness.processor.dspPipelineReady, false);
  assert.equal(harness.processor.wasmInstances.has(8), false);
  assert.ok(messagesOf(harness.posts, 'dspFailed').some(
    entry => entry.message.stage === 'reconcile:8' &&
      entry.message.error.includes('instance allocation failed')
  ));

  const output = processBlock(harness.processor);
  assert.equal(output[0][0], 12);
  assert.equal(output[1][0], 12);
  assert.equal(binding.calls.filter(call => call[0] === 'pipelineProcess').length, 1);
  assert.equal(binding.calls.filter(call => call[0] === 'instanceProcess').length, 1);
});

test('worklet adopts grown WASM memory when instance creation returns zero', async () => {
  const binding = createBinding();
  const initialArena = binding.arena;
  let currentArena = initialArena;
  binding.memory = { buffer: initialArena.combined.buffer };
  binding.getArenaViews = () => {
    binding.calls.push(['getArenaViews']);
    return currentArena;
  };
  binding.createInstance = type => {
    binding.calls.push(['createInstance', type]);
    const previousBuffer = currentArena.combined.buffer;
    currentArena = createArena();
    binding.memory = { buffer: currentArena.combined.buffer };
    structuredClone(previousBuffer, { transfer: [previousBuffer] });
    return 0;
  };

  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  assert.equal(initialArena.combined.byteLength, 0);
  assert.equal(harness.processor.bufferPool.combined, currentArena.combined);
  assert.equal(harness.processor.wasmInstances.size, 0);
  const output = processBlock(harness.processor);
  assert.equal(output[0][0], 11);
  assert.equal(output[1][0], 11);
});

test('worklet adopts grown WASM memory when a parameter update resizes an instance', async () => {
  for (const failure of [null, 'throw']) {
    const binding = createBinding();
    const initialArena = binding.arena;
    let currentArena = initialArena;
    binding.memory = { buffer: initialArena.combined.buffer };
    binding.getArenaViews = () => currentArena;
    const harness = await createWorkletHarness({ binding });
    await registerFallback(harness);
    await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
    await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
    await harness.send({ type: 'dspModule', module: { compiled: true } });
    assert.equal(harness.processor.bufferPool.combined, initialArena.combined);

    binding.instanceSetParams = () => {
      const previousBuffer = currentArena.combined.buffer;
      currentArena = createArena();
      binding.memory = { buffer: currentArena.combined.buffer };
      structuredClone(previousBuffer, { transfer: [previousBuffer] });
      if (failure) throw new Error('parameter update failed');
      return 0;
    };
    await harness.send({ type: 'updatePlugin', plugin: pluginConfig({ wasmParams: Float32Array.of(2) }) });

    assert.equal(initialArena.combined.byteLength, 0);
    assert.equal(harness.processor.bufferPool.combined, currentArena.combined);
    // The fake pipeline is unavailable, so this block runs the per-plugin path.
    assert.notEqual(processBlock(harness.processor)[0][0], 0);
  }
});

test('worklet reports the active main-bus latency only when the routed value changes', async () => {
  const binding = createBinding({
    instanceLatency: 96,
    pipelineLatency: 192,
    pipelineConfigureStatus: 0
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      pluginConfig({ id: 7, inputBus: 0, outputBus: 1 }),
      pluginConfig({ id: 8, inputBus: 1, outputBus: 0 }),
      pluginConfig({ id: 9, inputBus: 0, outputBus: 2 })
    ],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  let latencyMessages = messagesOf(harness.posts, 'dspLatency');
  assert.equal(latencyMessages.length, 2);
  assert.equal(latencyMessages[1].message.samples, 192);
  assert.equal(latencyMessages[1].message.sampleRate, 48000);
  assert.equal(latencyMessages[1].message.compensated, true);

  await harness.send({
    type: 'updatePlugin',
    plugin: pluginConfig({ inputBus: 0, outputBus: 1, wasmParams: Float32Array.of(2) })
  });
  assert.equal(messagesOf(harness.posts, 'dspLatency').length, 2);
  await harness.send({ type: 'updatePlugins', plugins: [], masterBypass: false });
  latencyMessages = messagesOf(harness.posts, 'dspLatency');
  assert.equal(latencyMessages.length, 3);
  assert.equal(latencyMessages[2].message.samples, 0);
});

test('asset latency changes rebuild native and fallback plans without metadata-only churn', async () => {
  let liveLatency = 0;
  let assetCommits = 0;
  const bindingOptions = {
    instanceLatency: () => liveLatency,
    pipelineLatency: () => liveLatency,
    pipelineConfigureStatus: 0,
    assetCommitStatus() {
      assetCommits++;
      if (assetCommits === 1) liveLatency = 128;
      return 0;
    },
    assetState: 3
  };
  const binding = createBinding(bindingOptions);
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig()],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  const configureCount = () => binding.calls.filter(call => call[0] === 'pipelineConfigure').length;
  const setAsset = operationRevision => harness.send({
    type: 'setPluginAsset',
    pluginId: 7,
    slot: 0,
    formatTag: 1,
    pathCount: 0,
    processingChannels: 1,
    footprintBytes: 36,
    operationRevision,
    payload: assetPayload(operationRevision)
  });

  assert.equal(configureCount(), 1);
  await setAsset(1);
  assert.equal(configureCount(), 2);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 128);
  assert.equal(messagesOf(harness.posts, 'dspLatency').at(-1).message.samples, 128);

  await setAsset(2);
  assert.equal(configureCount(), 2);

  liveLatency = 0;
  await harness.send({ type: 'clearPluginAsset', pluginId: 7, slot: 0, operationRevision: 3 });
  assert.equal(configureCount(), 3);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 0);
  assert.equal(messagesOf(harness.posts, 'dspLatency').at(-1).message.samples, 0);

  bindingOptions.pipelineConfigureStatus = -6;
  liveLatency = 64;
  await setAsset(4);
  assert.equal(configureCount(), 4);
  assert.equal(harness.processor.dspPipelineReady, false);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 64);

  liveLatency = 96;
  await setAsset(5);
  assert.equal(configureCount(), 4);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 96);
});

test('routing omits channels that disappear when output width shrinks', async () => {
  const binding = createBinding({
    instanceLatency: 64,
    pipelineConfigureStatus: 0
  });
  const harness = await createWorkletHarness({ binding, outputChannels: 8 });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig({ channel: '78' })],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });

  assert.equal(harness.processor.dspPipelineReady, false);
  assert.ok(harness.processor.dspLatencyPlan.outputDelayLine);
  assert.equal(harness.processor.dspPipelineLatencySamples, 64);

  await harness.send({ type: 'updateAudioConfig', outputChannels: 2 });
  const configureCall = binding.calls.filter(call => call[0] === 'pipelineConfigure').at(-1);
  assert.equal(decodeDspPipelineDescriptor(configureCall[1]).nodes.length, 0);
  assert.equal(harness.processor.dspPipelineLatencySamples, 0);
  assert.equal(harness.processor.dspPipelineReady, true);
});

test('dsp-off Frequency Shifter fallback aligns routed merges and reports latency', async () => {
  const harness = await createWorkletHarness();
  await registerIdentityFallback(harness);
  await registerFrequencyShifterFallback(harness);
  await harness.send({
    type: 'updatePlugins',
    plugins: routedLatencyPlugins(),
    masterBypass: false
  });

  assert.equal(harness.processor.dspLive, false);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 114);
  assert.deepEqual(JSON.parse(JSON.stringify(messagesOf(harness.posts, 'dspLatency').at(-1).message)), {
    type: 'dspLatency', samples: 114, sampleRate: 48000, compensated: true,
    taps: { 7: { input: 114, output: 0, execution: 'js', instanceId: 0 }, 8: { input: 114, output: 114, execution: 'js', instanceId: 0 }, 9: { input: 0, output: 0, execution: 'js', instanceId: 0 } }
  });
  processRoutedImpulse(harness.processor, 114);

  await harness.send({ type: 'updateAudioConfig', sampleRate: 96000, outputChannels: 1 });
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 228);
  assert.deepEqual(JSON.parse(JSON.stringify(messagesOf(harness.posts, 'dspLatency').at(-1).message)), {
    type: 'dspLatency', samples: 228, sampleRate: 96000, compensated: true,
    taps: { 7: { input: 228, output: 0, execution: 'js', instanceId: 0 }, 8: { input: 228, output: 228, execution: 'js', instanceId: 0 }, 9: { input: 0, output: 0, execution: 'js', instanceId: 0 } }
  });
});

test('per-instance WASM fallback uses Frequency Shifter JS latency at the active rate', async () => {
  const binding = createBinding({
    paramsStatus: -6,
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'FrequencyShifterPlugin', hash: 0x6e8d666c,
        byteCapacity: 0, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding, sampleRate: 48000 });
  await registerIdentityFallback(harness);
  await registerFrequencyShifterFallback(harness);
  await harness.send({
    type: 'updatePlugins',
    plugins: routedLatencyPlugins(),
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['FrequencyShifterPlugin'] });
  await harness.send({ type: 'dspModule', module: {} });

  assert.equal(harness.processor.dspLive, true);
  assert.equal(harness.processor.wasmInstances.get(7).ready, false);
  assert.equal(harness.processor.dspPipelineReady, false);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 114);
  assert.deepEqual(JSON.parse(JSON.stringify(messagesOf(harness.posts, 'dspLatency').at(-1).message)), {
    type: 'dspLatency', samples: 114, sampleRate: 48000, compensated: true,
    taps: { 7: { input: 114, output: 0, execution: 'js', instanceId: 0 }, 8: { input: 114, output: 114, execution: 'js', instanceId: 0 }, 9: { input: 0, output: 0, execution: 'js', instanceId: 0 } }
  });
  processRoutedImpulse(harness.processor, 114);
});

test('hybrid routing aligns cross-bus merges across render quanta', async () => {
  const latency = 132;
  const length = latency + 1;
  const histories = Array.from({ length: 2 }, () => new Float32Array(length));
  const positions = new Uint32Array(2);
  const binding = createBinding({
    instanceLatency: id => id === 100 ? latency : 0,
    pipelineConfigureStatus: -6,
    instanceProcessImpl(id, view, channels, frames) {
      if (id !== 100) return;
      for (let channel = 0; channel < channels; channel++) {
        let position = positions[channel];
        for (let frame = 0; frame < frames; frame++) {
          histories[channel][position] = view[channel * frames + frame];
          let read = position - latency;
          if (read < 0) read += length;
          view[channel * frames + frame] = histories[channel][read];
          position++;
          if (position === length) position = 0;
        }
        positions[channel] = position;
      }
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      pluginConfig({ id: 7, inputBus: 0, outputBus: 1 }),
      pluginConfig({ id: 8, inputBus: 0, outputBus: 1 }),
      pluginConfig({ id: 9, inputBus: 1, outputBus: 0 })
    ],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });

  const impulse = Array.from({ length: 2 }, () => {
    const channel = new Float32Array(128);
    channel[0] = 1;
    return channel;
  });
  const first = Array.from({ length: 2 }, () => new Float32Array(128));
  assert.equal(harness.processor.process([impulse], [first], {}), true);
  assert.ok(first.every(channel => channel.every(sample => sample === 0)));
  const silence = Array.from({ length: 2 }, () => new Float32Array(128));
  const second = Array.from({ length: 2 }, () => new Float32Array(128));
  assert.equal(harness.processor.process([silence], [second], {}), true);
  assert.equal(second[0][latency - 128], 3);
  assert.equal(second[1][latency - 128], 3);
  assert.equal(harness.processor.dspPipelineLatencySamples, latency);
  assert.equal(messagesOf(harness.posts, 'dspLatency').at(-1).message.compensated, true);
});

test('hybrid final output compensation aligns selected and untouched channels', async () => {
  const latency = 4;
  const history = new Float32Array(latency + 1);
  let position = 0;
  const binding = createBinding({
    instanceLatency: latency,
    pipelineConfigureStatus: -6,
    instanceProcessImpl(_id, view, _channels, frames) {
      for (let frame = 0; frame < frames; frame++) {
        history[position] = view[frame];
        let read = position - latency;
        if (read < 0) read += history.length;
        view[frame] = history[read];
        position++;
        if (position === history.length) position = 0;
      }
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig({ channel: 'L' })],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });

  const input = Array.from({ length: 2 }, () => {
    const channel = new Float32Array(128);
    channel[0] = 1;
    return channel;
  });
  const output = Array.from({ length: 2 }, () => new Float32Array(128));
  assert.equal(harness.processor.process([input], [output], {}), true);
  assert.equal(output[0][latency], 1);
  assert.equal(output[1][latency], 1);
  assert.equal(output[0][0], 0);
  assert.equal(output[1][0], 0);
});

test('JS lookahead and oversampling report latency for routing compensation', async () => {
  const cases = [
    ['BrickwallLimiterPlugin', { la: 3, os: 1 }, 144],
    ['BrickwallLimiterPlugin', { la: 0, os: 1 }, 1],
    ['BrickwallLimiterPlugin', { la: 3, os: 4 }, 208],
    ['SaturationPlugin', { os: 4, mx: 0, gn: 0 }, 64],
    ['DynamicSaturationPlugin', { os: 2 }, 64],
    ['ExciterPlugin', { os: 8 }, 64],
    ['HardClippingPlugin', { os: 16 }, 64],
    ['HarmonicDistortionPlugin', { os: 4 }, 64],
    ['MultibandSaturationPlugin', { os: 2 }, 64]
  ];
  for (const [type, params, latency] of cases) {
    const reference = await createReferenceSession(type, { params });
    const harness = await createWorkletHarness();
    await harness.send({ type: 'registerProcessor', pluginType: type,
      processor: reference.plugin.processorString });
    await harness.send({ type: 'updatePlugins', masterBypass: false, plugins: [
      pluginConfig({ type, channel: 'L', parameters: reference.plugin.getParameters() })
    ] });
    assert.equal(harness.processor.dspPipelineLatencySamples, latency, type);
    const processed = new Float32Array(512);
    for (let block = 0; block < 4; block++) {
      const input = Array.from({ length: 2 }, () => new Float32Array(128));
      if (block === 0) input.forEach(channel => { channel[0] = 0.125; });
      const output = input.map(() => new Float32Array(128));
      harness.processor.process([input], [output], {});
      processed.set(output[0], block * 128);
      for (let frame = 0; frame < 128; frame++) {
        const expected = block * 128 + frame === latency ? 0.125 : 0;
        assert.equal(output[1][frame], expected, `${type} at ${block * 128 + frame}`);
      }
    }
    if (type === 'BrickwallLimiterPlugin' || type === 'SaturationPlugin') {
      let peak = 0;
      for (let frame = 1; frame < processed.length; frame++) {
        if (Math.abs(processed[frame]) > Math.abs(processed[peak])) peak = frame;
      }
      assert.equal(peak, latency, `${type}: actual processor latency`);
    }
    reference.plugin.setParameters({ os: 1, la: 0 });
    await harness.send({ type: 'updatePlugin', plugin: pluginConfig({
      type, channel: 'L', parameters: reference.plugin.getParameters()
    }) });
    assert.equal(harness.processor.dspPipelineLatencySamples,
      type === 'BrickwallLimiterPlugin' ? 1 : 0, `${type}: changed parameters`);
    const output = processBlock(harness.processor);
    for (let frame = 0; frame < 128; frame++) {
      const expected = type === 'BrickwallLimiterPlugin' && frame === 0 ? 0 : 1;
      assert.ok(Math.abs(output[1][frame] - expected) < 1e-6,
        `${type}: updated compensation at ${frame}`);
    }
  }
});

test('channel split and mix align inputs before processing on every bus', async () => {
  for (const wasm of [false, true]) {
    for (const bus of [0, 1, 2, 3, 4]) {
      const harness = await createWorkletHarness({ outputChannels: 4, sampleRate: 96000,
        bindingOptions: { wasmGain: 1 } });
      await registerFrequencyShifterFallback(harness);
      await registerIdentityFallback(harness);
      await harness.send({ type: 'registerProcessor', pluginType: 'MatrixPlugin', processor: `
        const frames = parameters.blockSize;
        for (let frame = 0; frame < frames; frame++) {
          if (parameters.mix) {
            data[frame] += data[2 * frames + frame];
            data[frames + frame] += data[3 * frames + frame];
          }
          data[2 * frames + frame] = data[frame];
          data[3 * frames + frame] = data[frames + frame];
        }
        return data;
      ` });
      const plugins = [
        ...(bus === 0 ? [] : [pluginConfig({ id: 1, outputBus: bus })]),
        pluginConfig({ id: 7, type: 'FrequencyShifterPlugin', inputBus: bus, outputBus: bus, channel: null }),
        pluginConfig({ id: 8, type: 'MatrixPlugin', inputBus: bus, outputBus: bus }),
        pluginConfig({ id: 9, type: 'FrequencyShifterPlugin', inputBus: bus, outputBus: bus, channel: '34' }),
        pluginConfig({ id: 10, type: 'MatrixPlugin', inputBus: bus, outputBus: 0,
          parameters: { enabled: true, mix: true } })
      ];
      await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
      if (wasm) {
        // Keep the routing effects in JS and exercise the hybrid WASM execution path.
        await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
        await harness.send({ type: 'dspModule', module: {} });
      }
      const latency = 456;
      for (let block = 0; block < 6; block++) {
        const input = Array.from({ length: 2 }, () => new Float32Array(128));
        if (block === 0) input.forEach(channel => { channel[0] = 1; });
        const output = Array.from({ length: 4 }, () => new Float32Array(128));
        harness.setContextFrame(block * 128);
        assert.equal(harness.processor.process([input], [output], {}), true);
        for (let channel = 0; channel < 4; channel++) {
          for (let frame = 0; frame < 128; frame++) {
            const expected = block * 128 + frame === latency
              ? (bus !== 0 && channel < 2 ? 3 : 2) : 0;
            assert.ok(Math.abs(output[channel][frame] - expected) < 1e-6,
              `wasm=${wasm} bus=${bus} channel=${channel} frame=${block * 128 + frame}: ${output[channel][frame]} != ${expected}`);
          }
        }
      }
      assert.equal(harness.processor.dspPipelineLatencySamples, latency);
    }
  }
});

test('stereo processing aligns a delayed mono input without delaying its source bus', async () => {
  const harness = await createWorkletHarness();
  await registerFrequencyShifterFallback(harness);
  await harness.send({ type: 'registerProcessor', pluginType: 'VolumePlugin', processor: `
    for (let frame = 0; frame < parameters.blockSize; frame++) {
      data[frame] -= data[parameters.blockSize + frame];
      data[parameters.blockSize + frame] = data[frame];
    }
    return data;
  ` });
  await harness.send({ type: 'updatePlugins', masterBypass: false, plugins: [
    pluginConfig({ id: 7, type: 'FrequencyShifterPlugin', channel: 'L' }),
    pluginConfig({ id: 8, channel: null, outputBus: 1 }),
    pluginConfig({ id: 9, channel: null })
  ] });
  for (let block = 0; block < 3; block++) {
    const input = Array.from({ length: 2 }, () => new Float32Array(128));
    if (block === 0) input.forEach(channel => { channel[0] = 1; });
    const output = input.map(() => new Float32Array(128));
    harness.processor.process([input], [output], {});
    assert.ok(output.every(channel => channel.every(sample => Math.abs(sample) < 1e-6)));
    assert.ok(harness.processor.busBuffers.get(1).every(sample => Math.abs(sample) < 1e-6));
  }
  const pending = [new Float32Array(128), new Float32Array(128)];
  pending[1][127] = 1;
  harness.processor.process([pending], [pending.map(() => new Float32Array(128))], {});
  await harness.send({ type: 'resetProcessingState', requestId: 1 });
  assert.equal(messagesOf(harness.posts, 'processingStateReset').at(-1).message.ok, true);
  for (let block = 0; block < 2; block++) {
    const output = processBlock(harness.processor, 0);
    assert.ok(output.every(channel => channel.every(sample => Math.abs(sample) < 1e-6)));
    assert.ok(harness.processor.busBuffers.get(1).every(sample => Math.abs(sample) < 1e-6));
  }
});

test('worklet answers latency queries and applies ABX-only output delay separately', async () => {
  const harness = await createWorkletHarness();
  await harness.send({ type: 'requestDspLatency', requestId: 17 });
  assert.deepEqual({ ...messagesOf(harness.posts, 'dspLatencyResponse').at(-1).message }, {
    type: 'dspLatencyResponse', requestId: 17, samples: 0, compensated: false
  });

  await harness.send({ type: 'setOutputDelay', requestId: 18, samples: 132 });
  assert.deepEqual({ ...messagesOf(harness.posts, 'outputDelaySet').at(-1).message }, {
    type: 'outputDelaySet', requestId: 18, samples: 132
  });
  const impulse = Array.from({ length: 2 }, () => {
    const channel = new Float32Array(128);
    channel[0] = 1;
    return channel;
  });
  const first = Array.from({ length: 2 }, () => new Float32Array(128));
  harness.processor.process([impulse], [first], {});
  assert.ok(first.every(channel => channel.every(sample => sample === 0)));
  const silence = Array.from({ length: 2 }, () => new Float32Array(128));
  const second = Array.from({ length: 2 }, () => new Float32Array(128));
  harness.processor.process([silence], [second], {});
  assert.equal(second[0][4], 1);
  assert.equal(second[1][4], 1);
  assert.equal(harness.processor.dspPipelineLatencySamples, 0);

  await harness.send({ type: 'setOutputDelay', requestId: 19, samples: 0 });
  const immediate = processBlock(harness.processor, 0.25);
  assert.ok(immediate.every(channel => channel.every(sample => sample === 0.25)));
});

test('worklet output delay follows output channel count changes', async () => {
  const harness = await createWorkletHarness();
  await harness.send({ type: 'setOutputDelay', requestId: 1, samples: 132 });
  for (const channelCount of [8, 2]) {
    await harness.send({ type: 'updateAudioConfig', outputChannels: channelCount });
    const first = processBlock(harness.processor, 1, channelCount);
    assert.ok(first.every(channel => channel.every(sample => sample === 0)), `${channelCount}ch`);
    const second = processBlock(harness.processor, 1, channelCount);
    assert.ok(second.every(channel => channel[3] === 0 && channel[4] === 1), `${channelCount}ch`);
  }
});

test('worklet restores the input block and falls back to hybrid after pipeline failure', async () => {
  const binding = createBinding({
    pipelineConfigureStatus: 0,
    pipelineProcessStatuses: [-7],
    pipelineMutateOnFailure: true,
    pipelineGain: 9,
    wasmGain: 2
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const first = processBlock(harness.processor);
  assert.equal(first[0][0], 2);
  assert.equal(first[1][0], 2);
  assert.equal(harness.processor.dspPipelineReady, false);
  assert.equal(messagesOf(harness.posts, 'dspFailed').filter(
    entry => entry.message.stage === 'pipeline-process'
  ).length, 1);

  const second = processBlock(harness.processor);
  assert.equal(second[0][0], 2);
  assert.equal(second[1][0], 2);
  assert.equal(binding.calls.filter(call => call[0] === 'pipelineProcess').length, 1);
  assert.equal(binding.calls.filter(call => call[0] === 'instanceProcess').length, 2);
});

test('worklet bypasses a pipeline block when WASM memory grows during processing', async () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
  const arena = createWasmArena(memory);
  const binding = createBinding({
    arena,
    memory,
    pipelineConfigureStatus: 0,
    pipelineGain: 9,
    growMemoryOnPipelineProcess: true,
    pipelineProcessError: new Error('pipeline memory growth trap')
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const first = processBlock(harness.processor, 0.25);
  assert.equal(arena.combined.byteLength, 0);
  assert.equal(first[0][0], 0.25);
  assert.equal(first[1][0], 0.25);
  assert.equal(harness.processor.dspLive, false);
  assert.equal(messagesOf(harness.posts, 'dspCleanupNeeded').length, 1);

  await harness.send({ type: 'dspCleanupFailed' });
  const second = processBlock(harness.processor, 0.5);
  assert.equal(second[0][0], 10.5);
  assert.equal(second[1][0], 10.5);
  assert.equal(harness.processor.dspBinding, null);
});

test('worklet restores hybrid input before JavaScript fallback after a partial WASM trap', async () => {
  const binding = createBinding({
    processStatuses: [-7],
    instanceMutateOnFailure: true,
    instanceProcessError: new Error('partial process trap'),
    wasmGain: 9
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  const output = processBlock(harness.processor);
  assert.equal(output[0][0], 11);
  assert.equal(output[1][0], 11);
  assert.ok(messagesOf(harness.posts, 'dspFailed').some(
    entry => entry.message.stage === 'runtime:7' && entry.message.error === 'partial process trap'
  ));
});

test('worklet bypasses a pair block when WASM memory grows during instance processing', async () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
  const arena = createWasmArena(memory);
  const binding = createBinding({
    arena,
    memory,
    processStatuses: [-7],
    instanceMutateOnFailure: true,
    wasmGain: 9,
    growMemoryOnInstanceProcess: true,
    instanceProcessError: new Error('instance memory growth trap')
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig({ channel: null })],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 24,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'stateless' }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true,
    monitoringFastWakeBlockerReason: null
  });
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'full-process',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1
  });
  const beforeFrame = harness.processor.currentFrame;
  const beforeRenderSequence = harness.processor.powerPolicy.renderSequence;
  const beforeRenderQuanta = harness.processor.powerPolicy.counters.renderQuanta;

  const first = processBlock(harness.processor, 0.25);
  assert.equal(arena.scratch.stereo.byteLength, 0);
  assert.equal(first[0][0], 0.25);
  assert.equal(first[1][0], 0.25);
  assert.equal(harness.processor.dspLive, false);
  assert.equal(messagesOf(harness.posts, 'dspCleanupNeeded').length, 1);
  assert.equal(harness.processor.currentFrame, beforeFrame + 128);
  assert.equal(harness.processor.powerPolicy.renderSequence, beforeRenderSequence + 1);
  assert.equal(harness.processor.powerPolicy.counters.renderQuanta, beforeRenderQuanta + 1);
  assert.equal(harness.processor.powerPolicy.counters.fullProcessQuanta, 1);
  assert.ok(harness.processor.powerPolicy.outputPowerEwma > 0);
  assert.equal(messagesOf(harness.posts, 'powerFirstRender').at(-1).message.commandId, 2);

  await harness.send({ type: 'dspCleanupFailed' });
  const second = processBlock(harness.processor, 0.5);
  assert.equal(second[0][0], 10.5);
  assert.equal(second[1][0], 10.5);
  assert.equal(harness.processor.dspBinding, null);
});

test('worklet selects JS fallback for rollout, packing, and process failures then disables a failing type', async () => {
  const binding = createBinding({
    processStatuses: [0, -7, -7, -7],
    instanceMutateOnFailure: true
  });
  const harness = await createWorkletHarness({ binding });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()] });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });

  assert.equal(processBlock(harness.processor)[0][0], 2);

  await harness.send({ type: 'dspEnableTypes', types: [] });
  assert.equal(processBlock(harness.processor)[0][0], 11);

  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({
    type: 'updatePlugin',
    plugin: pluginConfig({ wasmParams: undefined, wasmParamsHash: undefined })
  });
  assert.equal(harness.processor.wasmInstances.get(7).ready, false);
  assert.equal(processBlock(harness.processor)[0][0], 11);

  for (let failure = 0; failure < 3; failure++) {
    await harness.send({ type: 'updatePlugin', plugin: pluginConfig() });
    assert.equal(processBlock(harness.processor)[0][0], 11);
  }
  assert.equal(harness.processor.dspRuntimeFailures.get('VolumePlugin'), 3);
  assert.equal(harness.processor.dspEnabledTypes.has('VolumePlugin'), false);
  assert.equal(harness.processor.wasmInstances.size, 0);
  assert.equal(messagesOf(harness.posts, 'dspFailed').filter(entry => entry.message.stage === 'runtime:7').length, 1);
  assert.ok(harness.processor.dspPendingInstanceDestroy.length > 0);
  await harness.send({ type: 'dspCleanupFailed' });
  assert.equal(harness.processor.dspPendingInstanceDestroy.length, 0);
  assert.ok(binding.calls.some(call => call[0] === 'destroyInstance'));
});

test('worklet applies the declared JavaScript fallback sample-channel capacity', async t => {
  const cases = [
    { name: '48 kHz stereo is safe', sampleRate: 48000, outputChannels: 2, runs: true },
    { name: '96 kHz mono is the safe boundary', sampleRate: 96000, outputChannels: 1, runs: true },
    { name: '96 kHz eight-channel is bypassed', sampleRate: 96000, outputChannels: 8, runs: false },
    { name: '96 kHz sixteen-channel is bypassed', sampleRate: 96000, outputChannels: 16, runs: false },
    { name: '192 kHz stereo is bypassed', sampleRate: 192000, outputChannels: 2, runs: false },
    { name: '192 kHz eight-channel is bypassed', sampleRate: 192000, outputChannels: 8, runs: false },
    { name: '192 kHz sixteen-channel is bypassed', sampleRate: 192000, outputChannels: 16, runs: false },
    ...['AutoFilterPlugin', 'RotarySpeakerPlugin'].map(type => ({ name: `${type} sixteen-channel is bypassed`, type, sampleRate: 96000, outputChannels: 16, runs: false }))
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const capacityPlugin = frequencyShifterPluginConfig({
        ...(testCase.type ? { type: testCase.type } : {}),
        channel: 'A', wasmParams: undefined, wasmParamsHash: undefined
      });
      const harness = await createWorkletHarness(testCase);
      await registerObservedFallback(harness, capacityPlugin.type);
      await harness.send({ type: 'updatePlugins', plugins: [capacityPlugin] });

      const output = processBlock(harness.processor, 1, testCase.outputChannels);
      const expectedSample = testCase.runs ? 101 : 1;
      assert.ok(output.every(channel => channel.every(sample => sample === expectedSample)));
      assert.equal(harness.processor.pluginContexts.get(capacityPlugin.id)?.jsRuns,
        testCase.runs ? 1 : undefined);
      if (!testCase.runs) {
        const state = messagesOf(harness.posts, 'dspExecutionState').filter(
          entry => entry.message.pluginId === capacityPlugin.id
        ).at(-1).message;
        assert.deepEqual({ state: state.state, reason: state.reason }, {
          state: 'bypassed', reason: 'jsFallbackCapacityExceeded'
        });
      }
    });
  }
});

test('capacity-limited JavaScript fallbacks share one ordered stereo budget', async () => {
  const plugins = [7, 8].map(id => frequencyShifterPluginConfig({
    id,
    channel: 'A',
    wasmParams: undefined,
    wasmParamsHash: undefined
  }));
  const harness = await createWorkletHarness({ sampleRate: 48000, outputChannels: 2 });
  await registerObservedFallback(harness, plugins[0].type);
  await harness.send({ type: 'updatePlugins', plugins });

  const output = processBlock(harness.processor, 1, 2);
  assert.ok(output.every(channel => channel.every(sample => sample === 101)));
  assert.equal(harness.processor.pluginContexts.get(7)?.jsRuns, 1);
  assert.equal(harness.processor.pluginContexts.get(8)?.jsRuns, undefined);
  const capacityOwners = messagesOf(harness.posts, 'dspExecutionState')
    .map(entry => entry.message)
    .filter(message => message.reason === 'jsFallbackCapacityExceeded');
  assert.equal(capacityOwners.at(-1).pluginId, 8);
});

test('worklet reports and applies a configured JavaScript fallback capacity limit', async () => {
  const capacityPlugin = frequencyShifterPluginConfig({
    channel: 'A', wasmParams: undefined, wasmParamsHash: undefined
  });
  const harness = await createWorkletHarness({ sampleRate: 48000, outputChannels: 2 });
  await registerObservedFallback(harness, capacityPlugin.type);
  await harness.send({ type: 'updatePlugins', plugins: [capacityPlugin] });

  await harness.send({ type: 'requestJsFallbackBudgetState', requestId: 1 });
  let state = messagesOf(harness.posts, 'jsFallbackBudgetState').at(-1).message;
  assert.deepEqual({
    requestId: state.requestId,
    budget: state.budgetSampleChannels,
    required: state.requiredSampleChannels,
    admitted: state.admittedSampleChannels,
    exceeded: state.capacityExceeded,
    intrinsicExceeded: state.intrinsicCapacityExceeded
  }, {
    requestId: 1,
    budget: 96000,
    required: 96000,
    admitted: 96000,
    exceeded: false,
    intrinsicExceeded: false
  });

  await harness.send({
    type: 'configureJsFallbackBudget', requestId: 2, budgetSampleChannels: 0
  });
  state = messagesOf(harness.posts, 'jsFallbackBudgetState').at(-1).message;
  assert.deepEqual({
    requestId: state.requestId,
    budget: state.budgetSampleChannels,
    required: state.requiredSampleChannels,
    admitted: state.admittedSampleChannels,
    exceeded: state.capacityExceeded
  }, { requestId: 2, budget: 0, required: 96000, admitted: 0, exceeded: true });
  const execution = messagesOf(harness.posts, 'dspExecutionState')
    .map(entry => entry.message)
    .filter(message => message.pluginId === capacityPlugin.id)
    .at(-1);
  assert.deepEqual({
    state: execution.state,
    reason: execution.reason,
    cost: execution.jsFallbackSampleChannels
  }, {
    state: 'bypassed',
    reason: 'jsFallbackCapacityExceeded',
    cost: 96000
  });
});

test('different capacity-limited types share the same JavaScript fallback budget', async () => {
  const first = frequencyShifterPluginConfig({
    id: 7,
    channel: 'A',
    wasmParams: undefined,
    wasmParamsHash: undefined
  });
  const second = frequencyShifterPluginConfig({
    id: 8,
    type: 'PhaserPlugin',
    channel: 'A',
    wasmParams: undefined,
    wasmParamsHash: undefined
  });
  const harness = await createWorkletHarness({ sampleRate: 48000, outputChannels: 2 });
  await registerObservedFallback(harness, first.type, 10);
  await registerObservedFallback(harness, second.type, 20);
  await harness.send({ type: 'updatePlugins', plugins: [first, second] });

  const output = processBlock(harness.processor, 1, 2);
  assert.ok(output.every(channel => channel.every(sample => sample === 11)));
  assert.equal(harness.processor.pluginContexts.get(first.id)?.jsRuns, 1);
  assert.equal(harness.processor.pluginContexts.get(second.id)?.jsRuns, undefined);
});

test('capacity-limited mono fallbacks admit two instances and bypass the third', async () => {
  const plugins = [7, 8, 9].map(id => frequencyShifterPluginConfig({
    id,
    channel: 'L',
    wasmParams: undefined,
    wasmParamsHash: undefined
  }));
  const harness = await createWorkletHarness({ sampleRate: 48000, outputChannels: 2 });
  await registerObservedFallback(harness, plugins[0].type);
  await harness.send({ type: 'updatePlugins', plugins });

  const output = processBlock(harness.processor, 1, 2);
  assert.ok(output[0].every(sample => sample === 201));
  assert.equal(harness.processor.pluginContexts.get(7)?.jsRuns, 1);
  assert.equal(harness.processor.pluginContexts.get(8)?.jsRuns, 1);
  assert.equal(harness.processor.pluginContexts.get(9)?.jsRuns, undefined);
});

test('ready WASM and disabled instances do not consume JavaScript fallback capacity', async () => {
  const type = 'FrequencyShifterPlugin';
  const hash = 0x6e8d666c;
  const plugins = [
    frequencyShifterPluginConfig({
      id: 7,
      enabled: false,
      channel: 'A',
      wasmParams: undefined,
      wasmParamsHash: undefined
    }),
    frequencyShifterPluginConfig({ id: 8, channel: 'A' }),
    frequencyShifterPluginConfig({
      id: 9,
      channel: 'A',
      wasmParams: undefined,
      wasmParamsHash: undefined
    }),
    frequencyShifterPluginConfig({
      id: 10,
      channel: 'A',
      wasmParams: undefined,
      wasmParamsHash: undefined
    })
  ];
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{ name: type, hash, byteCapacity: 0, kernelIndex: 0 }]
    },
    pipelineConfigureStatus: -6,
    wasmGain: 2
  });
  const harness = await createWorkletHarness({
    sampleRate: 48000,
    outputChannels: 2,
    binding
  });
  await registerObservedFallback(harness, type);
  await harness.send({ type: 'updatePlugins', plugins });
  await harness.send({ type: 'dspEnableTypes', types: [type] });
  await harness.send({ type: 'dspModule', module: {} });

  const output = processBlock(harness.processor, 1, 2);
  assert.ok(output.every(channel => channel.every(sample => sample === 102)));
  assert.equal(harness.processor.pluginContexts.get(7)?.jsRuns, undefined);
  assert.equal(harness.processor.pluginContexts.get(9)?.jsRuns, 1);
  assert.equal(harness.processor.pluginContexts.get(10)?.jsRuns, undefined);
});

test('worklet bypasses a same-quantum WASM failure when fallback capacity is exhausted', async () => {
  const type = 'FrequencyShifterPlugin';
  const hash = 0x6e8d666c;
  const first = frequencyShifterPluginConfig({
    id: 7,
    channel: 'A',
    wasmParams: undefined,
    wasmParamsHash: undefined
  });
  const failing = frequencyShifterPluginConfig({ id: 8, channel: 'A' });
  const trailing = pluginConfig({
    id: 9,
    channel: 'A',
    wasmParams: undefined,
    wasmParamsHash: undefined
  });
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{ name: type, hash, byteCapacity: 0, kernelIndex: 0 }]
    },
    pipelineConfigureStatus: -6,
    processStatuses: [-7],
    instanceMutateOnFailure: true,
    wasmGain: 9
  });
  const harness = await createWorkletHarness({
    sampleRate: 48000,
    outputChannels: 2,
    binding
  });
  await registerObservedFallback(harness, type);
  await registerObservedFallback(harness, trailing.type, 10);
  await harness.send({ type: 'updatePlugins', plugins: [first, failing, trailing] });
  await harness.send({ type: 'dspEnableTypes', types: [type] });
  await harness.send({ type: 'dspModule', module: {} });

  const output = processBlock(harness.processor, 1, 2);
  assert.ok(output.every(channel => channel.every(sample => sample === 111)));
  assert.equal(harness.processor.pluginContexts.get(first.id)?.jsRuns, 1);
  assert.equal(harness.processor.pluginContexts.get(failing.id)?.jsRuns, undefined);
  assert.equal(harness.processor.pluginContexts.get(trailing.id)?.jsRuns, 1);
  const state = messagesOf(harness.posts, 'dspExecutionState')
    .map(entry => entry.message)
    .filter(message => message.pluginId === failing.id)
    .at(-1);
  assert.deepEqual({ state: state.state, reason: state.reason }, {
    state: 'bypassed',
    reason: 'jsFallbackCapacityExceeded'
  });
});

test('Frequency Shifter latency follows the shared admission owner after recovery', async () => {
  const first = frequencyShifterPluginConfig({
    id: 7,
    channel: 'A',
    wasmParams: undefined,
    wasmParamsHash: undefined
  });
  const second = frequencyShifterPluginConfig({
    id: 8,
    channel: 'A',
    wasmParams: undefined,
    wasmParamsHash: undefined
  });
  const harness = await createWorkletHarness({ sampleRate: 48000, outputChannels: 2 });
  await registerFrequencyShifterFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [first, second] });
  assert.equal(harness.processor.dspPipelineLatencySamples, 114);

  await harness.send({
    type: 'updatePlugins',
    plugins: [{ ...first, enabled: false }, second]
  });
  assert.equal(harness.processor.dspPipelineLatencySamples, 114);
  const secondState = messagesOf(harness.posts, 'dspExecutionState')
    .map(entry => entry.message)
    .filter(message => message.pluginId === second.id)
    .at(-1);
  assert.notEqual(secondState.reason, 'jsFallbackCapacityExceeded');
  const output = processBlock(harness.processor, 0.25, 2);
  assert.equal(harness.processor.pluginContexts.has(first.id), false);
  assert.equal(harness.processor.pluginContexts.get(second.id)?.delay, 114);
  assert.ok(output.every(channel => channel[0] === 0));
});

test('capacity-limited fallbacks remain pending during WASM initialization', async () => {
  const capacityPlugin = frequencyShifterPluginConfig({
    channel: 'A', wasmParams: undefined, wasmParamsHash: undefined
  });
  const harness = await createWorkletHarness({ sampleRate: 96000, outputChannels: 8 });
  await registerObservedFallback(harness, capacityPlugin.type);
  await registerObservedFallback(harness, 'VolumePlugin', 10);
  await harness.send({
    type: 'updatePlugins',
    plugins: [capacityPlugin, pluginConfig({ id: 8, channel: 'A', wasmParams: undefined })]
  });

  harness.processor.dspExecutionInitializing = true;
  harness.processor.publishWasmOnlyExecutionStates(true);
  const output = processBlock(harness.processor, 0.25, 8);
  assert.ok(output.every(channel => channel.every(sample => sample === 10.25)));
  assert.equal(harness.processor.pluginContexts.get(capacityPlugin.id)?.jsRuns, undefined);
  const state = messagesOf(harness.posts, 'dspExecutionState').filter(
    entry => entry.message.pluginId === capacityPlugin.id
  ).at(-1).message;
  assert.deepEqual({ state: state.state, reason: state.reason }, { state: 'pending', reason: null });
});

test('ordinary Auto Pan JavaScript fallback has no sample-channel capacity gate', async () => {
  const autoPan = await createWorkletHarness({ sampleRate: 192000, outputChannels: 8 });
  await registerObservedFallback(autoPan, 'AutoPanPlugin');
  await autoPan.send({
    type: 'updatePlugins',
    plugins: [pluginConfig({
      type: 'AutoPanPlugin', channel: 'A', wasmParams: undefined, wasmParamsHash: undefined
    })]
  });
  const output = processBlock(autoPan.processor, 1, 8);
  assert.ok(output.every(channel => channel.every(sample => sample === 101)));
});

test('worklet keeps over-capacity fallbacks bypassed across WASM startup failures', async t => {
  const capacityPlugin = frequencyShifterPluginConfig({ channel: 'A' });
  const kernel = {
    name: capacityPlugin.type,
    hash: capacityPlugin.wasmParamsHash,
    byteCapacity: 0,
    kernelIndex: 0
  };
  const cases = [
    { name: 'instantiate', harnessOptions: { instantiateError: new Error('test instantiate failure') } },
    { name: 'create', bindingOptions: { createInstanceResult: 0 } },
    { name: 'set_params', bindingOptions: { paramsStatus: -4 } }
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const binding = createBinding({
        capabilities: { abiVersion: 1, simd: false, kernels: [kernel] },
        ...testCase.bindingOptions
      });
      const harness = await createWorkletHarness({
        sampleRate: 192000,
        outputChannels: 8,
        binding,
        ...testCase.harnessOptions
      });
      await registerObservedFallback(harness, capacityPlugin.type);
      await harness.send({ type: 'updatePlugins', plugins: [capacityPlugin] });
      await harness.send({ type: 'dspEnableTypes', types: [capacityPlugin.type] });
      await harness.send({ type: 'dspModule', module: {} });

      const output = processBlock(harness.processor, 0.5, 8);
      assert.ok(output.every(channel => channel.every(sample => sample === 0.5)));
      assert.equal(harness.processor.pluginContexts.get(capacityPlugin.id)?.jsRuns, undefined);
      const state = messagesOf(harness.posts, 'dspExecutionState').filter(
        entry => entry.message.pluginId === capacityPlugin.id
      ).at(-1).message;
      assert.deepEqual({ state: state.state, reason: state.reason }, {
        state: 'bypassed', reason: 'jsFallbackCapacityExceeded'
      });
    });
  }
});

test('worklet uses ready over-capacity WASM and bypasses the same block after failure',
  async t => {
  for (const failure of [null, -7, new Error('test process failure')]) {
    await t.test(failure === null ? 'active' : failure instanceof Error ? 'throw' : 'status',
      async () => {
      const capacityPlugin = frequencyShifterPluginConfig({ channel: 'A' });
      const binding = createBinding({
        capabilities: {
          abiVersion: 1,
          simd: false,
          kernels: [{
            name: capacityPlugin.type,
            hash: capacityPlugin.wasmParamsHash,
            byteCapacity: 0,
            kernelIndex: 0
          }]
        },
        pipelineConfigureStatus: -6,
        processStatuses: typeof failure === 'number' ? [failure] : [],
        instanceProcessError: failure instanceof Error ? failure : undefined,
        instanceMutateOnFailure: failure !== null,
        wasmGain: 2
      });
      const harness = await createWorkletHarness({
        sampleRate: 192000, outputChannels: 8, binding
      });
      await registerObservedFallback(harness, capacityPlugin.type);
      await harness.send({ type: 'updatePlugins', plugins: [capacityPlugin] });
      await harness.send({ type: 'dspEnableTypes', types: [capacityPlugin.type] });
      await harness.send({ type: 'dspModule', module: {} });

      const output = processBlock(harness.processor, 1, 8);
      const expected = failure === null ? 2 : 1;
      assert.ok(output.every(channel => channel.every(sample => sample === expected)));
      assert.equal(harness.processor.pluginContexts.get(capacityPlugin.id)?.jsRuns, undefined);
      const state = messagesOf(harness.posts, 'dspExecutionState').filter(
        entry => entry.message.pluginId === capacityPlugin.id
      ).at(-1).message;
      assert.deepEqual({ state: state.state, reason: state.reason }, failure === null
        ? { state: 'active', reason: null }
        : { state: 'bypassed', reason: 'jsFallbackCapacityExceeded' });
    });
  }
});

test('Frequency Shifter capacity bypass reports zero latency and restores it on recovery',
  async () => {
  const capacityPlugin = frequencyShifterPluginConfig({ channel: 'A' });
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: capacityPlugin.type,
        hash: capacityPlugin.wasmParamsHash,
        byteCapacity: 0,
        kernelIndex: 0
      }]
    },
    instanceLatency: 321,
    pipelineConfigureStatus: -6
  });
  const harness = await createWorkletHarness({
    sampleRate: 192000, outputChannels: 8, binding
  });
  await registerFrequencyShifterFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [capacityPlugin] });
  assert.equal(harness.processor.dspPipelineLatencySamples, 0);

  await harness.send({ type: 'updateAudioConfig', sampleRate: 48000, outputChannels: 2 });
  assert.equal(harness.processor.dspPipelineLatencySamples, 114);

  await harness.send({ type: 'updateAudioConfig', sampleRate: 192000, outputChannels: 8 });
  assert.equal(harness.processor.dspPipelineLatencySamples, 0);
  await harness.send({ type: 'dspEnableTypes', types: [capacityPlugin.type] });
  await harness.send({ type: 'dspModule', module: {} });
  assert.equal(harness.processor.dspPipelineLatencySamples, 321);
});

test('worklet transfers telemetry packets, accepts pool returns, and falls back after memory growth', async () => {
  const binding = createBinding({ telemetryBytes: [32], telemetryDroppedFrames: 4 });
  const harness = await createWorkletHarness({ binding });
  // Establish the initial network route first; a route change drains queued telemetry.
  harness.processor.updateNetworkRoute();
  await harness.send({ type: 'dspModule', bytes: new ArrayBuffer(16) });
  assert.equal(harness.factories[0].payload.byteLength, 16);
  assert.equal(harness.processor.dspPacketPool.length, 3);
  assert.ok(harness.processor.dspPacketPool.every(packet => packet instanceof Uint8Array));
  const firstPacketView = harness.processor.dspPacketPool.at(-1);
  harness.setContextFrame(48000);

  processBlock(harness.processor);
  const firstTelemetryRead = binding.calls.find(call => call[0] === 'telemetryRead');
  assert.equal(firstTelemetryRead[1], firstPacketView);
  const telemetry = messagesOf(harness.posts, 'dspTelemetry');
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0].message.bytes, 32);
  assert.equal(telemetry[0].message.contextFrameOffset, 48000);
  assert.equal(telemetry[0].message.droppedFrames, 4);
  assert.equal(telemetry[0].transfer.length, 1);
  assert.equal(telemetry[0].transfer[0], telemetry[0].message.packet);
  assert.equal(harness.processor.dspPacketPool.length, 2);
  await harness.send({ type: 'dspTelemetryReturn', packet: telemetry[0].message.packet });
  assert.equal(harness.processor.dspPacketPool.length, 3);
  assert.ok(harness.processor.dspPacketPool.at(-1) instanceof Uint8Array);

  const readCount = binding.calls.filter(call => call[0] === 'telemetryRead').length;
  processBlock(harness.processor);
  processBlock(harness.processor);
  const emptyReads = binding.calls.filter(call => call[0] === 'telemetryRead').slice(readCount);
  assert.equal(emptyReads.length, 2);
  assert.equal(emptyReads[0][1], emptyReads[1][1]);

  binding.makeMemoryUnexpected();
  const output = processBlock(harness.processor, 0.25);
  assert.equal(output[0][0], 0.25);
  assert.equal(harness.processor.dspLive, false);
  assert.equal(messagesOf(harness.posts, 'dspFailed').filter(entry => entry.message.stage === 'runtime').length, 1);
  processBlock(harness.processor, 0.5);
  assert.equal(messagesOf(harness.posts, 'dspFailed').filter(entry => entry.message.stage === 'runtime').length, 1);
  await harness.send({ type: 'dspCleanupFailed' });
  assert.equal(harness.processor.dspBinding, null);
  assert.ok(binding.calls.some(call => call[0] === 'close'));
});

test('worklet requests engine cleanup again when an identical failure repeats after reinitialization', async () => {
  const binding = createBinding();
  const harness = await createWorkletHarness({ binding });

  for (let attempt = 0; attempt < 2; attempt++) {
    await harness.send({ type: 'dspModule', module: { compiled: true } });
    binding.makeMemoryUnexpected();
    processBlock(harness.processor);
    assert.equal(harness.processor.dspEngineNeedsCleanup, true);
    await harness.send({ type: 'dspCleanupFailed' });
    assert.equal(harness.processor.dspBinding, null);
  }

  assert.equal(messagesOf(harness.posts, 'dspFailed').filter(
    entry => entry.message.stage === 'runtime' && entry.message.error === 'memory.buffer identity changed'
  ).length, 1);
  assert.equal(messagesOf(harness.posts, 'dspCleanupNeeded').length, 2);
  assert.equal(binding.calls.filter(call => call[0] === 'close').length, 2);
});

test('worklet reports a repeated instantiation failure once and accepts module or byte payloads', async () => {
  const harness = await createWorkletHarness({ instantiateError: new Error('bad artifact') });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  await harness.send({ type: 'dspModule', bytes: new ArrayBuffer(4) });
  assert.equal(harness.factories.length, 2);
  assert.equal(messagesOf(harness.posts, 'dspReady').length, 0);
  const failures = messagesOf(harness.posts, 'dspFailed');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].message.type, 'dspFailed');
  assert.equal(failures[0].message.stage, 'instantiate');
  assert.equal(failures[0].message.error, 'bad artifact');
});

test('explicit power protocol arms once, monitors, and processes the wake block in the same quantum', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 24,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true,
    monitoringFastWakeBlockerReason: null
  });
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 11,
    skipEpoch: 101,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });

  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');
  assert.equal(harness.processor.powerPolicy.arm.state, 'consumed');
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 0);

  const amplitude = 10 ** (-85 / 20);
  const input = [
    Float32Array.from({ length: 128 }, (_, index) => index % 2 ? amplitude : -amplitude),
    new Float32Array(128)
  ];
  const output = [new Float32Array(128), new Float32Array(128)];
  harness.processor.process([input], [output], {});
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.arm.state, 'disarmed');
  assert.notEqual(output[0][0], 0);
  assert.equal(harness.processor.powerPolicy.counters.fullProcessQuanta, 3);

  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 12,
    skipEpoch: 102,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });
  assert.equal(harness.processor.powerPolicy.arm.state, 'armed');
  assert.equal(harness.processor.powerPolicy.arm.commandId, 12);
  assert.equal(harness.processor.powerPolicy.inputSilentFrames, 0);
  assert.equal(harness.processor.powerPolicy.outputSilentFrames, 0);

  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');
  const secondWakeOutput = processBlock(harness.processor, amplitude);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.arm.state, 'disarmed');
  assert.notEqual(secondWakeOutput[0][0], 0);

  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 12,
    skipEpoch: 102,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });
  assert.equal(harness.processor.powerPolicy.arm.state, 'disarmed');
  const replayAck = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(replayAck.automaticArmAccepted, false);
  assert.equal(replayAck.commandAccepted, false);
  assert.equal(replayAck.commandRejectedReason, 'stale-power-command');
});

test('finite gain wakes and processes a sub-threshold input in its first quantum', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'VolumePlugin',
    processor: 'for (let i = 0; i < data.length; i++) data[i] *= 16; return data;'
  });
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 24,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'stateless' }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });
  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');

  const amplitude = 10 ** (-100 / 20);
  const input = [
    Float32Array.from({ length: 128 }, (_, index) => index % 2 ? amplitude : -amplitude),
    new Float32Array(128)
  ];
  const output = [new Float32Array(128), new Float32Array(128)];
  harness.processor.process([input], [output], {});
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.ok(Math.abs(output[0][0] + amplitude * 16) < 1e-10);
});

for (const scenario of [
  {
    name: 'finite input',
    wakeOnAnyInput: false,
    process(processor) { return processBlock(processor, 0.25); },
    verify(output) { assert.equal(output[0][0], 0.25); }
  },
  {
    name: 'wake-on-any input',
    wakeOnAnyInput: true,
    process(processor) { return processBlock(processor, 1e-8); },
    verify(output) { assert.ok(Math.abs(output[0][0] - 1e-8) < 1e-14); }
  },
  {
    name: 'nonfinite input',
    wakeOnAnyInput: false,
    process(processor) {
      const input = [
        Float32Array.of(NaN, ...new Array(127).fill(0)),
        new Float32Array(128)
      ];
      const output = [new Float32Array(128), new Float32Array(128)];
      processor.process([input], [output], {});
      return output;
    },
    verify(output) { assert.ok(Number.isNaN(output[0][0])); }
  }
]) {
  test(`force-monitoring keeps ${scenario.name} dry for host resume`, async () => {
    const harness = await createWorkletHarness();
    await harness.send({
      type: 'registerProcessor',
      pluginType: 'VolumePlugin',
      processor: 'for (let i = 0; i < data.length; i++) data[i] *= 5; return data;'
    });
    await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
    await harness.send({
      type: 'configurePowerPolicy',
      enabled: true,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 1,
      silenceThresholdDb: -80,
      silenceDurationSeconds: 60,
      wakeOnAnyInput: scenario.wakeOnAnyInput,
      enabledPluginCount: 1,
      monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'stateless' }],
      temporalSkipEligible: true,
      monitoringFastWakeEligible: false
    });
    processBlock(harness.processor, 0);
    await harness.send({
      type: 'setPowerProcessingState',
      state: 'monitoring',
      processingDirective: 'force-monitoring',
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 2,
      skipEpoch: 1
    });
    const fullProcessBeforeWake = harness.processor.powerPolicy.counters.fullProcessQuanta;

    const output = scenario.process(harness.processor);
    scenario.verify(output);
    assert.equal(harness.processor.powerPolicy.state, 'monitoring');
    assert.equal(harness.processor.powerPolicy.processingDirective, 'force-monitoring');
    assert.equal(harness.processor.powerPolicy.skipEpoch, 1);
    assert.equal(
      harness.processor.powerPolicy.counters.fullProcessQuanta,
      fullProcessBeforeWake
    );
    assert.equal(harness.processor.powerPolicy.counters.monitoringRuntimeFailures, 0);
    const observation = messagesOf(harness.posts, 'powerObservation').at(-1).message;
    assert.equal(observation.reason, 'host-temporal-resume-required');
    assert.notEqual(
      observation.monitoringFastWakeBlockerReason,
      'temporal-preparation-runtime-failed'
    );
  });
}

test('force-monitoring never resets state locally on signal', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'ResetWakePlugin',
    processor: `
      this.calls = (this.calls || 0) + 1;
      for (let index = 0; index < data.length; index++) data[index] *= this.calls;
      return data;
    `
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [{ id: 31, type: 'ResetWakePlugin', enabled: true, parameters: {} }],
    masterBypass: false
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{
      pluginId: 31,
      capability: 'reset-on-resume',
      descriptor: { primitive: 'canonical-reset', fixedOperations: 1 }
    }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: false
  });
  processBlock(harness.processor, 0);
  harness.processor.pluginContexts.get(31).calls = 9;
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1
  });
  processBlock(harness.processor, 0);
  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 256);

  const output = processBlock(harness.processor, 0.25);
  assert.equal(output[0][0], 0.25);
  assert.equal(harness.processor.pluginContexts.get(31).calls, 9);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 384);
  assert.equal(harness.processor.powerPolicy.skipEpoch, 1);
});

test('force-monitoring never ages state locally on signal', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'AgeWakePlugin',
    processor: 'data.fill(this.phase ?? -1); return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [{ id: 32, type: 'AgeWakePlugin', enabled: true, parameters: {} }],
    masterBypass: false
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{
      pluginId: 32,
      capability: 'age-by-skipped-frames',
      descriptor: {
        primitive: 'analytic-age',
        allocationFree: true,
        fixedOperations: 1,
        parameterTimeline: 'topology-invalidates-skip',
        resetFallback: 'canonical-reset',
        stateFields: [{ key: 'phase', incrementPerFrame: 1 / 48000, modulo: 1 }]
      }
    }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: false
  });
  processBlock(harness.processor, 0);
  harness.processor.pluginContexts.set(32, { phase: 0.25 });
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1
  });
  processBlock(harness.processor, 0);
  processBlock(harness.processor, 0);
  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 384);

  const output = processBlock(harness.processor, 0.25);
  assert.equal(output[0][0], 0.25);
  assert.equal(harness.processor.pluginContexts.get(32).phase, 0.25);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 512);
  assert.equal(harness.processor.powerPolicy.skipEpoch, 1);
});

test('atomic host resume resets state and consumes force ownership', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'HostResetPlugin',
    processor: `
      this.calls = (this.calls || 0) + 1;
      for (let index = 0; index < data.length; index++) data[index] *= this.calls;
      return data;
    `
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [{ id: 34, type: 'HostResetPlugin', enabled: true, parameters: {} }],
    masterBypass: false
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{
      pluginId: 34,
      capability: 'reset-on-resume',
      descriptor: { primitive: 'canonical-reset', fixedOperations: 1 }
    }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: false
  });
  processBlock(harness.processor, 0);
  harness.processor.pluginContexts.get(34).calls = 9;
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1
  });

  assert.equal(processBlock(harness.processor, 0.25)[0][0], 0.25);
  assert.equal(processBlock(harness.processor, 0.25)[0][0], 0.25);
  assert.equal(harness.processor.pluginContexts.get(34).calls, 9);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 256);
  const activity = messagesOf(harness.posts, 'powerObservation').at(-1).message;
  assert.equal(activity.reason, 'host-temporal-resume-required');
  assert.equal(activity.inputActive, true);

  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'full-process',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 3,
    skipEpoch: 1
  });
  let acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.commandAccepted, false);
  assert.equal(acknowledgement.commandRejectedReason, 'atomic-temporal-resume-required');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'force-monitoring');
  assert.equal(harness.processor.powerPolicy.commandId, 2);

  await harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: 'host-reset-resume',
    commandId: 2,
    resumeCommandId: 5,
    ackCommandId: 4,
    skipEpoch: 1,
    skippedFrameCount: 256,
    suspendedElapsedMs: 1000,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 3,
    topologyRevision: 7
  });
  const preparation = messagesOf(harness.posts, 'temporalStateResumed').at(-1).message;
  assert.equal(preparation.state, 'acknowledged');
  assert.equal(preparation.skippedFrameCount, 48256);
  assert.equal(harness.processor.pluginContexts.has(34), false);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
  assert.equal(harness.processor.powerPolicy.commandId, null);
  assert.equal(harness.processor.powerPolicy.skipEpoch, null);
  assert.equal(processBlock(harness.processor, 0.25)[0][0], 0.25);
  assert.equal(harness.processor.pluginContexts.get(34).calls, 1);
});

test('atomic host resume ages the complete skipped interval before full processing', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'HostAgePlugin',
    processor: 'data.fill(this.phase ?? -1); return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [{ id: 35, type: 'HostAgePlugin', enabled: true, parameters: {} }],
    masterBypass: false
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{
      pluginId: 35,
      capability: 'age-by-skipped-frames',
      descriptor: {
        primitive: 'analytic-age',
        allocationFree: true,
        fixedOperations: 1,
        parameterTimeline: 'topology-invalidates-skip',
        resetFallback: 'canonical-reset',
        stateFields: [{ key: 'phase', incrementPerFrame: 1 / 48000, modulo: 1 }]
      }
    }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: false
  });
  processBlock(harness.processor, 0);
  harness.processor.pluginContexts.set(35, { phase: 0.25 });
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1
  });

  assert.equal(processBlock(harness.processor, 0.5)[0][0], 0.5);
  assert.equal(processBlock(harness.processor, 0.5)[0][0], 0.5);
  assert.equal(harness.processor.pluginContexts.get(35).phase, 0.25);
  await harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: 'host-age-resume',
    commandId: 2,
    resumeCommandId: 3,
    ackCommandId: 4,
    skipEpoch: 1,
    skippedFrameCount: 256,
    suspendedElapsedMs: 1000,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 3,
    topologyRevision: 7
  });
  const expectedPhase = (0.25 + 48256 / 48000) % 1;
  assert.ok(Math.abs(harness.processor.pluginContexts.get(35).phase - expectedPhase) < 1e-12);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
  const output = processBlock(harness.processor, 0.5);
  assert.ok(Math.abs(output[0][0] - expectedPhase) < 1e-7);
  assert.ok(Math.abs(harness.processor.pluginContexts.get(35).phase - expectedPhase) < 1e-12);
});

test('maximum external-input bridge keeps fresh guards through release and reacquire', async () => {
  const harness = await createWorkletHarness();
  const ageDescriptor = {
    primitive: 'analytic-age',
    allocationFree: true,
    fixedOperations: 1,
    parameterTimeline: 'topology-invalidates-skip',
    resetFallback: 'canonical-reset',
    stateFields: [{ key: 'phase', incrementPerFrame: 1 / 48000, modulo: 1 }]
  };
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'BridgeResetPlugin',
    processor: 'this.calls = (this.calls || 0) + 1; return data;'
  });
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'BridgeAgePlugin',
    processor: 'data.fill(this.phase ?? -1); return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      { id: 41, type: 'BridgeResetPlugin', enabled: true, parameters: {} },
      { id: 42, type: 'BridgeAgePlugin', enabled: true, parameters: {} }
    ],
    masterBypass: false
  });

  const pipeline = [
    {
      id: 41,
      enabled: true,
      temporalCapability: 'reset-on-resume',
      monitoringPreparationDescriptor: {
        primitive: 'canonical-reset',
        allocationFree: true,
        fixedOperations: 1
      }
    },
    {
      id: 42,
      enabled: true,
      temporalCapability: 'age-by-skipped-frames',
      monitoringPreparationDescriptor: ageDescriptor
    }
  ];
  const context = { state: 'running', sampleRate: 48000, destination: { channelCount: 2 } };
  const controllerMessages = [];
  const workletMessages = [];
  const timeline = [];
  let monotonicNow = 0;
  let holdAtomicResume = false;
  let pendingAtomicResume = null;
  let inputSourceNode = { id: 'bridge-input-1' };
  let controller;
  const workletNode = {
    port: {
      postMessage(message) {
        controllerMessages.push(message);
        timeline.push(`host:${message.type}`);
        if (holdAtomicResume && message.type === 'prepareTemporalStateAndResume') {
          pendingAtomicResume = message;
          return;
        }
        harness.processor.port.onmessage({ data: message });
      }
    }
  };
  const inputSnapshot = {
    state: 'live',
    inputAvailability: 'available',
    inputAvailabilityRevision: 1,
    inputGeneration: 1,
    inputResourceId: 'bridge-input-1',
    inputConfigured: true,
    inputSourcePresent: true,
    trackState: 'live'
  };
  const audioManager = {
    pipeline,
    pipelineA: pipeline,
    pipelineB: null,
    masterBypass: false,
    workletNode,
    contextManager: {
      audioContext: context,
      async suspendForPowerPolicy() { context.state = 'suspended'; return true; },
      async resumeForPowerPolicy() { context.state = 'running'; return true; }
    },
    ioManager: {
      inputGeneration: 1,
      audioElement: null,
      inputSourceNode,
      sourceNode: inputSourceNode,
      getInputSnapshot() { return inputSnapshot; },
      async beginReacquireAudioInput() {
        inputSourceNode = { id: 'bridge-input-2' };
        this.inputSourceNode = inputSourceNode;
        this.sourceNode = inputSourceNode;
        this.inputGeneration = 2;
        Object.assign(inputSnapshot, {
          state: 'live',
          inputAvailability: 'available',
          inputAvailabilityRevision: 2,
          inputGeneration: 2,
          inputResourceId: 'bridge-input-2',
          inputSourcePresent: true,
          trackState: 'live'
        });
        return inputSnapshot;
      },
      async playOutputBridgeForGesture() { return true; },
      pauseOutputBridge() {}
    },
    ensureSourceConnectedToPipeline() { return true; },
    isSourceConnectedToPipeline(source) { return source === inputSourceNode; },
    getCurrentPipeline() { return pipeline; },
    getActivePowerWorklets() { return [workletNode]; },
    getPowerWorkletGraphGeneration() { return 0; },
    getPowerTopologyRevision() { return 0; },
    broadcastToActiveWorklets(message) { workletNode.port.postMessage(message); },
    powerDiagnostics: { recordEffectiveCommit() {}, mergeWorkletCounters() {} },
    setPlayerPowerUiEnabled() {},
    dispatchEvent() {}
  };
  controller = new PowerPolicyController(audioManager, {
    enabled: true,
    settings: { mode: 'maximum', silenceThresholdDb: -80, fullSuspendDelaySeconds: 300 },
    windowRef: {
      location: { search: '' },
      localStorage: { getItem() { return null; } },
      sessionStorage: { getItem() { return null; }, setItem() {} },
      crypto: { randomUUID: () => 'bridge-test' },
      audioPreferences: { inputDeviceId: 'bridge-device' }
    },
    documentRef: { hidden: false },
    now: () => monotonicNow,
    monotonicNow: () => monotonicNow
  });
  controller._emitSnapshot = () => {};
  controller.requestReconcile = () => Promise.resolve();
  controller.started = true;
  harness.processor.port.postMessage = message => {
    workletMessages.push(message);
    timeline.push(`worklet:${message.type}`);
    controller.handleWorkletPowerEvent(message, workletNode);
  };
  const sendToWorklet = async message => {
    workletNode.port.postMessage(message);
    await flushAsyncWork();
  };
  await sendToWorklet({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 0,
    topologyRevision: 0,
    commandId: 100,
    silenceThresholdDb: -80,
    enabledPluginCount: 2,
    monitoringPreparationCapabilities: [
      {
        pluginId: 41,
        capability: 'reset-on-resume',
        descriptor: { primitive: 'canonical-reset', fixedOperations: 1 }
      },
      { pluginId: 42, capability: 'age-by-skipped-frames', descriptor: ageDescriptor }
    ],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: false
  });
  processBlock(harness.processor, 0);
  harness.processor.pluginContexts.get(41).calls = 9;
  harness.processor.pluginContexts.set(42, { phase: 0.25 });

  const enterMonitoring = controller._applyWorkletState('MONITORING', 'force-monitoring');
  await flushAsyncWork();
  processBlock(harness.processor, 0);
  await flushAsyncWork();
  assert.equal(await enterMonitoring, true);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 128);

  await audioManager.contextManager.suspendForPowerPolicy();
  controller.effectiveState = 'SUSPENDED';
  controller.processingDirective = 'suspended';
  controller.suspendedTemporalTiming = {
    completedElapsedMs: 0,
    startedAtMonotonicMs: 0,
    endedAtMonotonicMs: null,
    sampleRate: 48000,
    skipEpoch: controller.skipEpoch,
    topologyRevision: 0,
    workletGraphGeneration: 0
  };
  controller.suspendedTemporalContinuity = true;
  const oldOwnerCommandId = controller.lastSkipCommandId;
  const oldOwnerSkipEpoch = controller.skipEpoch;
  Object.assign(inputSnapshot, {
    state: 'released',
    inputAvailability: 'unknown',
    inputGeneration: 1,
    inputResourceId: null,
    inputSourcePresent: false,
    trackState: 'ended'
  });
  inputSourceNode = null;
  audioManager.ioManager.inputSourceNode = null;
  audioManager.ioManager.sourceNode = null;
  controller.notifyTopologyChanged('deferred-input-release');
  await flushAsyncWork();
  const releaseGuard = controllerMessages.findLast(message =>
    message.type === 'configurePowerPolicy' && message.hostGuardDirective);
  assert.ok(releaseGuard);
  assert.equal(releaseGuard.hostGuardDirective, 'force-monitoring');
  assert.notEqual(releaseGuard.commandId, oldOwnerCommandId);
  assert.ok(releaseGuard.hostGuardSkipEpoch > oldOwnerSkipEpoch);
  const acknowledgementsBeforeOldOwner = workletMessages.filter(message =>
    message.type === 'powerStateAck').length;
  await sendToWorklet({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    commandId: oldOwnerCommandId,
    skipEpoch: oldOwnerSkipEpoch,
    workletGraphGeneration: 0,
    topologyRevision: 0
  });
  assert.equal(workletMessages.filter(message =>
    message.type === 'powerStateAck').length, acknowledgementsBeforeOldOwner);
  assert.equal(harness.processor.powerPolicy.commandId, releaseGuard.commandId);

  monotonicNow = 1000;
  const gestureStartIndex = timeline.length;
  holdAtomicResume = true;
  const resume = controller.beginUserGestureResume('dedicated-input');
  await flushAsyncWork();
  assert.equal(context.state, 'running');
  assert.equal(controller.suspendedTemporalTiming.endedAtMonotonicMs, 1000);
  assert.equal(controller.suspendedTemporalTiming.completedElapsedMs, 1000);
  const reacquireGuard = controllerMessages.findLast(message =>
    message.type === 'configurePowerPolicy' && message.hostGuardDirective);
  assert.ok(reacquireGuard);
  assert.ok(reacquireGuard.topologyRevision > releaseGuard.topologyRevision);
  assert.equal(pendingAtomicResume, null);

  const resumeSignal = processBlock(harness.processor, 0.5);
  assert.equal(resumeSignal[0][0], 0.5);
  await flushAsyncWork();
  assert.ok(pendingAtomicResume);
  monotonicNow = 1250;
  const extraDryQuantum = processBlock(harness.processor, 0.25);
  assert.equal(extraDryQuantum[0][0], 0.25);
  assert.equal(harness.processor.powerPolicy.processingDirective, 'force-monitoring');
  assert.equal(harness.processor.powerPolicy.commandId, controller.lastSkipCommandId);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 384);

  const atomicCommand = pendingAtomicResume;
  pendingAtomicResume = null;
  holdAtomicResume = false;
  harness.processor.port.onmessage({ data: atomicCommand });
  await flushAsyncWork();
  assert.equal(Object.hasOwn(atomicCommand, 'skippedFrameCount'), false);
  assert.equal(atomicCommand.suspendedElapsedMs, 1000);
  const atomicResult = workletMessages.filter(message =>
    message.type === 'temporalStateResumed').at(-1);
  assert.equal(atomicResult.skippedFrameCount, 48384);
  const expectedPhase = (0.25 + (384 + 48000) / 48000) % 1;
  assert.equal(harness.processor.pluginContexts.has(41), false);
  assert.ok(Math.abs(harness.processor.pluginContexts.get(42).phase - expectedPhase) < 1e-12);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
  assert.equal(harness.processor.powerPolicy.commandId, null);
  assert.notEqual(controller.getEffectiveState(), 'ACTIVE');
  assert.equal(controller.processingDirective, 'force-monitoring');

  const emptyOutput = [new Float32Array(128), new Float32Array(128)];
  assert.equal(harness.processor.process([[]], [emptyOutput], {}), true);
  await flushAsyncWork();
  assert.notEqual(controller.getEffectiveState(), 'ACTIVE');
  assert.equal(harness.processor.powerPolicy.pendingFirstRenderCommandId,
    atomicCommand.resumeCommandId);

  const duplicate = {
    ...atomicCommand,
    ownerOperationId: 'duplicate-resume',
    ackCommandId: 'duplicate-ack'
  };
  await sendToWorklet(duplicate);
  assert.equal(harness.processor.pluginContexts.has(41), false);
  assert.ok(Math.abs(harness.processor.pluginContexts.get(42).phase - expectedPhase) < 1e-12);
  const duplicateResult = workletMessages.filter(message =>
    message.type === 'temporalStateResumed').at(-1);
  assert.equal(duplicateResult.state, 'acknowledged');
  assert.equal(duplicateResult.ackCommandId, 'duplicate-ack');

  const fullOutput = processBlock(harness.processor, 0.5);
  await flushAsyncWork();
  assert.ok(Math.abs(fullOutput[0][0] - expectedPhase) < 1e-7);
  assert.equal(harness.processor.pluginContexts.get(41).calls, 1);
  assert.equal(await resume, true);
  assert.equal(controller.getEffectiveState(), 'ACTIVE');
  assert.equal(controller.processingDirective, 'full-process');
  assert.equal(controller.lastSkipCommandId, null);
  assert.equal(harness.processor.powerPolicy.lastPowerCommandId, atomicCommand.resumeCommandId);
  assert.equal(harness.processor.powerPolicy.lastAcceptedSkipEpoch, atomicCommand.skipEpoch);
  const gestureTimeline = timeline.slice(gestureStartIndex);
  const firstRenderIndex = gestureTimeline.lastIndexOf('worklet:powerFirstRender');
  const configureIndex = gestureTimeline.lastIndexOf('host:configurePowerPolicy');
  assert.ok(firstRenderIndex >= 0);
  assert.ok(configureIndex > firstRenderIndex);
});

test('public player resume preserves a bypass guard and ages its complete live skip', async () => {
  const harness = await createWorkletHarness();
  const ageDescriptor = {
    primitive: 'analytic-age',
    allocationFree: true,
    fixedOperations: 1,
    parameterTimeline: 'topology-invalidates-skip',
    resetFallback: 'canonical-reset',
    stateFields: [{ key: 'phase', incrementPerFrame: 1 / 48000, modulo: 1 }]
  };
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'BypassAgePlugin',
    processor: 'data.fill(this.phase ?? -1); return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [{ id: 61, type: 'BypassAgePlugin', enabled: true, parameters: {} }],
    masterBypass: false
  });

  const pipeline = [{
    id: 61,
    enabled: true,
    temporalCapability: 'age-by-skipped-frames',
    monitoringPreparationDescriptor: ageDescriptor
  }];
  const context = { state: 'running', sampleRate: 48000, destination: { channelCount: 2 } };
  const controllerMessages = [];
  const workletMessages = [];
  let controller;
  const workletNode = {
    port: {
      postMessage(message) {
        controllerMessages.push(message);
        harness.processor.port.onmessage({ data: message });
      }
    }
  };
  const audioManager = {
    pipeline,
    pipelineA: pipeline,
    pipelineB: null,
    masterBypass: false,
    workletNode,
    contextManager: {
      audioContext: context,
      async resumeForPowerPolicy() { return true; }
    },
    ioManager: {
      audioElement: null,
      async playOutputBridgeForGesture() { return true; },
      pauseOutputBridge() {},
      getInputSnapshot() {
        return {
          state: 'not-configured',
          inputAvailability: 'unknown',
          inputAvailabilityRevision: 0,
          inputGeneration: 0,
          inputResourceId: null,
          inputConfigured: false,
          inputSourcePresent: false,
          trackState: 'absent'
        };
      }
    },
    getCurrentPipeline() { return pipeline; },
    getActivePowerWorklets() { return [workletNode]; },
    getPowerWorkletGraphGeneration() { return 0; },
    getPowerTopologyRevision() { return 0; },
    broadcastToActiveWorklets(message) { workletNode.port.postMessage(message); },
    powerDiagnostics: { recordEffectiveCommit() {}, mergeWorkletCounters() {} },
    setPlayerPowerUiEnabled() {},
    dispatchEvent() {}
  };
  controller = new PowerPolicyController(audioManager, {
    enabled: true,
    windowRef: {
      location: { search: '' },
      localStorage: { getItem() { return null; } },
      sessionStorage: { getItem() { return null; }, setItem() {} },
      crypto: { randomUUID: () => 'bypass-resume-test' },
      audioPreferences: { inputDeviceId: 'none' }
    },
    documentRef: { hidden: false }
  });
  controller._emitSnapshot = () => {};
  controller.requestReconcile = () => Promise.resolve();
  controller.started = true;
  harness.processor.port.postMessage = message => {
    workletMessages.push(message);
    controller.handleWorkletPowerEvent(message, workletNode);
  };

  controller._configureWorklets();
  await flushAsyncWork();
  processBlock(harness.processor, 0);
  harness.processor.pluginContexts.set(61, { phase: 0.25 });

  const enterBypass = controller._applyWorkletState('ACTIVE', 'bypass-transport');
  await flushAsyncWork();
  assert.equal(processBlock(harness.processor, 0.5)[0][0], 0.5);
  await flushAsyncWork();
  assert.equal(await enterBypass, true);
  processBlock(harness.processor, 0.5);
  processBlock(harness.processor, 0.5);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 384);
  harness.processor.powerPolicy.skippedFrameRemainder = 0.5;

  controller.workletObservation = null;
  controller.workletObservations.clear();
  const gestureMessageStart = controllerMessages.length;
  const resume = controller.beginUserGestureResume('player-only-play');
  await flushAsyncWork();
  const guard = controllerMessages.slice(gestureMessageStart).find(message =>
    message.type === 'setPowerProcessingState' &&
    message.preserveHostSkipState === true);
  assert.ok(guard);
  assert.equal(guard.processingDirective, 'bypass-transport');

  assert.equal(processBlock(harness.processor, 0.5)[0][0], 0.5);
  assert.equal(harness.processor.powerPolicy.processingDirective, 'bypass-transport');
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 512);
  assert.equal(harness.processor.powerPolicy.skippedFrameRemainder, 0.5);
  await flushAsyncWork();

  const atomic = controllerMessages.findLast(message =>
    message.type === 'prepareTemporalStateAndResume');
  assert.ok(atomic);
  const result = workletMessages.filter(message =>
    message.type === 'temporalStateResumed').at(-1);
  assert.equal(result.skippedFrameCount, 512);
  assert.equal(result.appliedPolicyCounts.agedBySkippedFrames, 1);
  const expectedPhase = (0.25 + 512 / 48000) % 1;
  assert.ok(Math.abs(harness.processor.pluginContexts.get(61).phase - expectedPhase) < 1e-12);

  processBlock(harness.processor, 0.5);
  await flushAsyncWork();
  assert.equal(await resume, true);
});

for (const failure of [
  {
    name: 'coverage mismatch',
    errorCode: 'temporal-prevalidated-coverage-mismatch',
    inject(processor) { processor.powerPolicy.enabledPluginCount = 2; }
  },
  {
    name: 'runtime reset failure',
    errorCode: 'temporal-preparation-runtime-failed',
    inject(processor) { processor._resetTemporalPlugin = () => false; }
  }
]) {
  test(`atomic host resume keeps ownership dry after ${failure.name}`, async () => {
    const harness = await createWorkletHarness();
    await harness.send({
      type: 'registerProcessor',
      pluginType: 'FailWakePlugin',
      processor: 'for (let i = 0; i < data.length; i++) data[i] *= 5; return data;'
    });
    await harness.send({
      type: 'updatePlugins',
      plugins: [{ id: 33, type: 'FailWakePlugin', enabled: true, parameters: {} }],
      masterBypass: false
    });
    await harness.send({
      type: 'configurePowerPolicy',
      enabled: true,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 1,
      silenceThresholdDb: -80,
      enabledPluginCount: 1,
      monitoringPreparationCapabilities: [{
        pluginId: 33,
        capability: 'reset-on-resume',
        descriptor: { primitive: 'canonical-reset', fixedOperations: 1 }
      }],
      temporalSkipEligible: true,
      monitoringFastWakeEligible: false
    });
    processBlock(harness.processor, 0);
    await harness.send({
      type: 'setPowerProcessingState',
      state: 'monitoring',
      processingDirective: 'force-monitoring',
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 2,
      skipEpoch: 1
    });
    processBlock(harness.processor, 0);
    assert.equal(harness.processor.powerPolicy.skippedFrameCount, 128);
    failure.inject(harness.processor);

    const fullProcessBeforeWake = harness.processor.powerPolicy.counters.fullProcessQuanta;
    await harness.send({
      type: 'prepareTemporalStateAndResume',
      origin: 'deliberate',
      ownerOperationId: 'failed-resume',
      commandId: 2,
      resumeCommandId: 3,
      ackCommandId: 4,
      skipEpoch: 1,
      skippedFrameCount: 128,
      suspendedElapsedMs: 0,
      elapsedContinuity: 'verified',
      resumeSampleRate: 48000,
      workletGraphGeneration: 3,
      topologyRevision: 7
    });
    const failureResult = messagesOf(harness.posts, 'temporalStateResumed').at(-1).message;
    assert.equal(failureResult.state, 'error');
    assert.equal(failureResult.errorCode, failure.errorCode);
    assert.equal(failureResult.monitoringFastWakeEligible, false);
    assert.equal(
      failureResult.monitoringFastWakeBlockerReason,
      'temporal-preparation-runtime-failed'
    );
    assert.equal(
      harness.processor.powerPolicy.counters.fullProcessQuanta,
      fullProcessBeforeWake
    );
    assert.equal(harness.processor.powerPolicy.counters.monitoringRuntimeFailures, 1);
    assert.equal(harness.processor.powerPolicy.monitoringFastWakeEligible, false);
    assert.equal(
      harness.processor.powerPolicy.monitoringFastWakeBlockerReason,
      'temporal-preparation-runtime-failed'
    );
    assert.equal(harness.processor.powerPolicy.state, 'monitoring');
    assert.equal(harness.processor.powerPolicy.processingDirective, 'force-monitoring');
    assert.equal(harness.processor.powerPolicy.skipEpoch, 1);

    const nextOutput = processBlock(harness.processor, 0.25);
    assert.equal(nextOutput[0][0], 0.25);
    assert.equal(
      harness.processor.powerPolicy.counters.fullProcessQuanta,
      fullProcessBeforeWake
    );
    assert.equal(harness.processor.powerPolicy.counters.monitoringRuntimeFailures, 1);
    assert.equal(harness.processor.powerPolicy.skippedFrameCount, 256);
    const heldObservation = messagesOf(harness.posts, 'powerObservation').at(-1).message;
    assert.equal(heldObservation.reason, 'host-temporal-resume-required');
    assert.equal(heldObservation.inputActive, true);

    await harness.send({
      type: 'prepareTemporalStateAndResume',
      origin: 'deliberate',
      ownerOperationId: 'failed-resume-retry',
      commandId: 2,
      resumeCommandId: 4,
      ackCommandId: 5,
      skipEpoch: 1,
      suspendedElapsedMs: 0,
      elapsedContinuity: 'verified',
      resumeSampleRate: 48000,
      workletGraphGeneration: 3,
      topologyRevision: 7
    });
    const duplicateResult = messagesOf(harness.posts, 'temporalStateResumed').at(-1).message;
    assert.equal(duplicateResult.state, 'error');
    assert.equal(duplicateResult.ackCommandId, 5);
    assert.equal(duplicateResult.monitoringFastWakeEligible, false);
    assert.equal(
      duplicateResult.monitoringFastWakeBlockerReason,
      'temporal-preparation-runtime-failed'
    );
    assert.equal(harness.processor.powerPolicy.counters.monitoringRuntimeFailures, 1);
  });
}

test('partial temporal failure is cached without applying analytic age twice', async () => {
  const harness = await createWorkletHarness();
  const ageDescriptor = {
    primitive: 'analytic-age',
    allocationFree: true,
    fixedOperations: 1,
    parameterTimeline: 'topology-invalidates-skip',
    resetFallback: 'canonical-reset',
    stateFields: [{ key: 'phase', incrementPerFrame: 1 / 48000, modulo: 1 }]
  };
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'PartialAgePlugin',
    processor: 'return data;'
  });
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'PartialFailPlugin',
    processor: 'return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      { id: 51, type: 'PartialAgePlugin', enabled: true, parameters: {} },
      { id: 52, type: 'PartialFailPlugin', enabled: true, parameters: {} }
    ],
    masterBypass: false
  });
  const configure = (topologyRevision, commandId, guard = null) => harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision,
    commandId,
    silenceThresholdDb: -80,
    enabledPluginCount: 2,
    monitoringPreparationCapabilities: [
      { pluginId: 51, capability: 'age-by-skipped-frames', descriptor: ageDescriptor },
      {
        pluginId: 52,
        capability: 'reset-on-resume',
        descriptor: { primitive: 'canonical-reset', fixedOperations: 1 }
      }
    ],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: false,
    ...(guard && {
      hostGuardDirective: 'force-monitoring',
      hostGuardSkipEpoch: guard.skipEpoch
    })
  });
  await configure(7, 1);
  processBlock(harness.processor, 0);
  harness.processor.pluginContexts.set(51, { phase: 0.25 });
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1
  });
  processBlock(harness.processor, 0.5);
  const originalReset = harness.processor._resetTemporalPlugin.bind(harness.processor);
  harness.processor._resetTemporalPlugin = pluginId =>
    pluginId === 52 ? false : originalReset(pluginId);
  const sendAtomic = (resumeCommandId, ackCommandId) => harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: `partial-${ackCommandId}`,
    commandId: 2,
    resumeCommandId,
    ackCommandId,
    skipEpoch: 1,
    suspendedElapsedMs: 0,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 3,
    topologyRevision: 7
  });

  await sendAtomic(3, 4);
  const phaseAfterFailure = (0.25 + 128 / 48000) % 1;
  assert.ok(Math.abs(harness.processor.pluginContexts.get(51).phase - phaseAfterFailure) < 1e-12);
  assert.equal(harness.processor.powerPolicy.counters.monitoringRuntimeFailures, 1);
  const cachedTerminal = harness.processor.powerPolicy.hostResumeTerminal;
  assert.equal(cachedTerminal.state, 'error');

  await sendAtomic(5, 6);
  assert.ok(Math.abs(harness.processor.pluginContexts.get(51).phase - phaseAfterFailure) < 1e-12);
  assert.equal(harness.processor.powerPolicy.counters.monitoringRuntimeFailures, 1);
  assert.equal(harness.processor.powerPolicy.hostResumeTerminal, cachedTerminal);

  await configure(7, 7);
  await sendAtomic(8, 9);
  assert.ok(Math.abs(harness.processor.pluginContexts.get(51).phase - phaseAfterFailure) < 1e-12);
  assert.equal(harness.processor.powerPolicy.counters.monitoringRuntimeFailures, 1);

  await configure(8, 10, { skipEpoch: 2 });
  assert.equal(harness.processor.powerPolicy.hostResumeTerminal, null);
  assert.equal(harness.processor.powerPolicy.commandId, 10);
  assert.equal(harness.processor.powerPolicy.skipEpoch, 2);
});

test('configuration clears automatic ownership and preserves a same-identity host guard', async () => {
  const harness = await createWorkletHarness();
  const configure = commandId => harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  await configure(1);
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });
  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');

  await configure(3);
  let acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.state, 'active');
  assert.equal(acknowledgement.processingDirective, 'full-process');
  assert.equal(harness.processor.powerPolicy.arm.state, 'disarmed');
  processBlock(harness.processor, 0);
  const configObservation = messagesOf(harness.posts, 'powerObservation').at(-1).message;
  assert.equal(configObservation.reason, 'config-wake');
  assert.equal(configObservation.state, 'active');
  assert.equal(configObservation.processingDirective, 'full-process');

  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 4,
    skipEpoch: 2
  });
  await configure(5);
  acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.state, 'monitoring');
  assert.equal(acknowledgement.processingDirective, 'force-monitoring');
  assert.equal(harness.processor.powerPolicy.commandId, 4);
  assert.equal(harness.processor.powerPolicy.skipEpoch, 2);
  assert.equal(harness.processor.powerPolicy.hostResumeTerminal, null);
  assert.equal(harness.processor.powerPolicy.temporalSkipEligible, true);
});

test('new power identities adopt the configured UI telemetry gate directly', async () => {
  const harness = await createWorkletHarness();
  const configure = (workletGraphGeneration, topologyRevision, uiTelemetryEnabled) =>
    harness.send({
      type: 'configurePowerPolicy',
      enabled: true,
      workletGraphGeneration,
      topologyRevision,
      commandId: workletGraphGeneration,
      uiTelemetryEnabled,
      silenceThresholdDb: -80,
      enabledPluginCount: 0,
      monitoringPreparationCapabilities: [],
      temporalSkipEligible: true,
      monitoringFastWakeEligible: true
    });

  await configure(3, 7, false);
  assert.equal(harness.processor.powerPolicy.uiTelemetryEnabled, false);
  await harness.send({
    type: 'setUiTelemetryEnabled',
    enabled: true,
    commandId: 4,
    workletGraphGeneration: 2,
    topologyRevision: 7
  });
  assert.equal(harness.processor.powerPolicy.uiTelemetryEnabled, false);

  await configure(4, 8, true);
  assert.equal(harness.processor.powerPolicy.uiTelemetryEnabled, true);
});

test('parameter and display changes preserve warmed compensation in JS and WASM graphs', async () => {
  for (const execution of ['js', 'wasm']) {
    for (const routing of ['output', 'merge', 'input']) {
      const binding = createBinding({
        pipelineConfigureStatus: 0,
        instanceLatency: id => id === 100 ? 114 : 0,
        instanceProcessImpl() {}
      });
      const harness = await createWorkletHarness({ binding });
      await registerIdentityFallback(harness);
      await registerFrequencyShifterFallback(harness);
      await harness.send({ type: 'registerProcessor', pluginType: 'SpectrumAnalyzerPlugin', processor: 'return data;' });
      const delayed = pluginConfig({ id: 7, type: execution === 'js' ? 'FrequencyShifterPlugin' : 'VolumePlugin',
        channel: routing === 'merge' ? 'A' : 'L', outputBus: routing === 'merge' ? 1 : 0 });
      const plugins = routing === 'merge'
        ? [delayed, pluginConfig({ id: 8, outputBus: 1 }), pluginConfig({ id: 9, inputBus: 1 })]
        : routing === 'input' ? [delayed, pluginConfig({ id: 8 })] : [delayed];
      if (execution === 'js') plugins.push(pluginConfig({ id: 10, type: 'SpectrumAnalyzerPlugin',
        channel: routing === 'output' ? 'L' : 'A', wasmParams: undefined }));
      await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
      if (execution === 'wasm') {
        await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
        await harness.send({ type: 'dspModule', module: {} });
      }
      assert.equal(harness.processor.dspPipelineReady, false);
      processBlock(harness.processor);
      const expected = routing === 'merge' ? 3 : 1;
      const assertContinuous = () => {
        const output = processBlock(harness.processor);
        assert.ok(output[1].every(sample => sample === expected), `${execution} ${routing}`);
      };
      assertContinuous();
      const originalPlan = harness.processor.dspLatencyPlan;
      const delayLine = plan => routing === 'merge' ? plan.nodeActions.get(8).delayLine
        : routing === 'input' ? plan.nodeActions.get(8).inputDelayLine : plan.outputDelayLine;
      const originalLine = delayLine(originalPlan);
      assert.ok(originalLine);
      for (const type of ['updatePlugin', 'batchUpdatePlugins', 'updatePlugins']) {
        for (let change = 1; change <= 3; change++) {
          // Ordinary effect parameters leave the routing and latency unchanged.
          delayed.parameters = { enabled: true, gain: change };
          delayed.wasmParams = Float32Array.of(change);
          await harness.send({ type, plugin: delayed,
            plugins: type === 'updatePlugins' ? plugins : [delayed], masterBypass: false });
          assertContinuous();
          assert.equal(delayLine(harness.processor.dspLatencyPlan), originalLine);
        }
      }
      if (execution === 'wasm') await harness.send({ type: 'setSpectrumTapRoute', pluginId: 7, enabled: true });
      for (const type of ['setDisplayDspBypassed', 'configurePowerPolicy']) {
        for (const bypassed of [true, false]) {
          await harness.send({ type, bypassed, displayDspBypassed: bypassed, enabled: true,
            workletGraphGeneration: 0, topologyRevision: 0 });
          assert.equal(harness.processor.dspPipelineReady, false);
          const plan = harness.processor.dspLatencyPlan;
          assert.equal(delayLine(plan), originalLine);
          assertContinuous();
        }
      }
      await harness.send({ type: 'setSpectrumTapRoute', pluginId: 7, enabled: false });
      assertContinuous();
      assert.equal(binding.calls.filter(call => call[0] === 'pipelineConfigure').length, 0);
    }
  }
});

test('routing changes discard compensation audio from the previous source bus', async () => {
  for (const type of ['updatePlugin', 'updatePlugins']) {
    const harness = await createWorkletHarness();
    await registerIdentityFallback(harness);
    await registerFrequencyShifterFallback(harness);
    const plugins = routedLatencyPlugins();
    await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
    processBlock(harness.processor);
    assert.ok(processBlock(harness.processor)[1].every(sample => sample === 3));

    // Both routes need the same delay, but bus 2 has no audio. Reusing bus 0's
    // queued samples would mix audio from the disconnected source into bus 1.
    const previousAction = harness.processor.dspLatencyPlan.nodeActions.get(8);
    plugins[1] = { ...plugins[1], inputBus: 2 };
    await harness.send({ type, plugin: plugins[1], plugins, masterBypass: false });
    const action = harness.processor.dspLatencyPlan.nodeActions.get(8);
    assert.deepEqual([...action.delays], [...previousAction.delays]);
    processBlock(harness.processor);
    assert.ok(harness.processor.busBuffers.get(1).subarray(0, 256).every(sample => sample === 1), type);
    assert.ok(processBlock(harness.processor)[1].every(sample => sample === 2), type);
  }
});

test('display bypass without display routing leaves the native pipeline configured', async () => {
  const binding = createBinding({ pipelineConfigureStatus: 0 });
  const harness = await createWorkletHarness({ binding });
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  const configureCount = binding.calls.filter(call => call[0] === 'pipelineConfigure').length;
  for (const type of ['setDisplayDspBypassed', 'configurePowerPolicy']) {
    for (const bypassed of [true, false]) {
      await harness.send({ type, bypassed, displayDspBypassed: bypassed, enabled: true,
        workletGraphGeneration: 0, topologyRevision: 0 });
      assert.equal(harness.processor.dspPipelineReady, true);
      assert.equal(binding.calls.filter(call => call[0] === 'pipelineConfigure').length, configureCount);
      assert.ok(processBlock(harness.processor)[1].every(sample => sample === 2));
    }
  }
});

test('background display DSP bypass skips analyzer JavaScript while preserving routed audio', async () => {
  const harness = await createWorkletHarness();
  await registerObservedFallback(harness, 'SpectrumAnalyzerPlugin', 100);
  await registerObservedFallback(harness, 'VolumePlugin', 10);
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      pluginConfig({
        id: 7,
        type: 'SpectrumAnalyzerPlugin',
        inputBus: 0,
        outputBus: 1,
        wasmParams: undefined
      }),
      pluginConfig({ id: 8, inputBus: 1, outputBus: 0, wasmParams: undefined })
    ],
    masterBypass: false
  });

  await harness.send({
    type: 'setDisplayDspBypassed',
    bypassed: true,
    commandId: 1,
    workletGraphGeneration: 0,
    topologyRevision: 0
  });
  const backgroundOutput = processBlock(harness.processor);
  assert.equal(backgroundOutput[0][0], 12);
  assert.equal(harness.processor.pluginContexts.get(7)?.jsRuns, undefined);
  assert.equal(harness.processor.pluginContexts.get(8)?.jsRuns, 1);

  await harness.send({
    type: 'setDisplayDspBypassed',
    bypassed: false,
    commandId: 2,
    workletGraphGeneration: 0,
    topologyRevision: 0
  });
  const foregroundOutput = processBlock(harness.processor);
  assert.equal(foregroundOutput[0][0], 112);
  assert.equal(harness.processor.pluginContexts.get(7)?.jsRuns, 1);
});

test('background display DSP bypass keeps normal WASM active and leaves the native pipeline safely', async () => {
  const binding = createBinding({
    pipelineConfigureStatus: 0,
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [
        { name: 'SpectrumAnalyzerPlugin', hash: 0x2345, byteCapacity: 0, kernelIndex: 0 },
        { name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0, kernelIndex: 1 }
      ]
    }
  });
  const harness = await createWorkletHarness({ binding });
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      pluginConfig({ id: 7, type: 'SpectrumAnalyzerPlugin', wasmParamsHash: 0x2345 }),
      pluginConfig({ id: 8 })
    ],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['SpectrumAnalyzerPlugin', 'VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  assert.equal(harness.processor.dspPipelineReady, true);

  await harness.send({
    type: 'setDisplayDspBypassed',
    bypassed: true,
    commandId: 1,
    workletGraphGeneration: 0,
    topologyRevision: 0
  });
  assert.equal(harness.processor.dspPipelineReady, false);
  const analyzerTypes = [
    'AnalogMeterPlugin',
    'ChromaSpiralPlugin',
    'LevelMeterPlugin',
    'NoteSpectrogramPlugin',
    'OscilloscopePlugin',
    'PitchMeterPlugin',
    'RhythmAnalyzerPlugin',
    'SpectrogramPlugin',
    'SpectrumAnalyzerPlugin',
    'StereoMeterPlugin',
    'TuningMeterPlugin'
  ];
  assert.deepEqual(
    analyzerTypes.map(type => harness.processor.isDisplayDspExecutionBypassed({ type })),
    analyzerTypes.map(() => true)
  );
  binding.calls.length = 0;
  const output = processBlock(harness.processor);
  const instanceCalls = binding.calls.filter(call => call[0] === 'instanceProcess');
  assert.equal(instanceCalls.length, 1);
  assert.equal(instanceCalls[0][1], 101);
  assert.equal(output[0][0], 2);

  await harness.send({
    type: 'setDisplayDspBypassed',
    bypassed: false,
    commandId: 2,
    workletGraphGeneration: 0,
    topologyRevision: 0
  });
  assert.equal(harness.processor.dspPipelineReady, true);
  assert.deepEqual(
    analyzerTypes.map(type => harness.processor.isDisplayDspExecutionBypassed({ type })),
    analyzerTypes.map(() => false)
  );
});

test('background display DSP bypass pauses Spectrum Overlay acquisition and restores its route', async () => {
  const binding = createBinding({ pipelineConfigureStatus: 0 });
  const harness = await createWorkletHarness({ binding, multiresSpectrum: true });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig({ id: 7 })],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  assert.equal(harness.processor.dspPipelineReady, true);

  await harness.send({ type: 'setSpectrumTap', pluginId: 7, enabled: true, mode: 'compare' });
  await harness.send({ type: 'setSpectrumTapRoute', pluginId: 7, enabled: true });
  assert.equal(harness.processor.dspPipelineReady, false);
  const tapState = harness.processor.spectrumTapState.get(7);
  tapState.position = 2040;
  tapState.inputBuffer.fill(0.25);
  tapState.outputBuffer.fill(0.5);

  await harness.send({
    type: 'setDisplayDspBypassed',
    bypassed: true,
    commandId: 1,
    workletGraphGeneration: 0,
    topologyRevision: 0
  });
  assert.equal(harness.processor.dspPipelineReady, true);
  const inputBefore = tapState.inputBuffer.slice();
  const outputBefore = tapState.outputBuffer.slice();
  processBlock(harness.processor);
  assert.equal(tapState.position, 2040);
  assert.deepEqual(tapState.inputBuffer, inputBefore);
  assert.deepEqual(tapState.outputBuffer, outputBefore);
  assert.equal(messagesOf(harness.posts, 'spectrumOverlay').length, 0);

  await harness.send({
    type: 'setDisplayDspBypassed',
    bypassed: false,
    commandId: 2,
    workletGraphGeneration: 0,
    topologyRevision: 0
  });
  assert.equal(harness.processor.dspPipelineReady, false);
  processBlock(harness.processor);
  // The paused capture restarts and stays silent until its window is refilled.
  assert.equal(tapState.position, 128);
  assert.equal(messagesOf(harness.posts, 'spectrumOverlay').length, 0);
  tapState.position = 2040;
  tapState.primed = true;
  processBlock(harness.processor);
  assert.equal(tapState.position, 2168);
  assert.equal(messagesOf(harness.posts, 'spectrumOverlay').length, 1);

  harness.posts.length = 0;
  harness.setContextFrame(128);
  tapState.position = 2040;
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 1,
    topologyRevision: 1,
    commandId: 3,
    uiTelemetryEnabled: false,
    displayDspBypassed: false,
    silenceThresholdDb: -80,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  processBlock(harness.processor);
  assert.equal(tapState.position, 2168);
  assert.equal(messagesOf(harness.posts, 'spectrumOverlay').length, 0);
});

test('guarded configuration preserves deliberate transport counters without a zero-output leak', async () => {
  for (const directive of ['zero-output-transport', 'bypass-transport']) {
    const harness = await createWorkletHarness();
    await harness.send({
      type: 'configurePowerPolicy',
      enabled: true,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 1,
      uiTelemetryEnabled: true,
      silenceThresholdDb: -80,
      enabledPluginCount: 0,
      monitoringPreparationCapabilities: [],
      temporalSkipEligible: true,
      monitoringFastWakeEligible: true
    });
    await harness.send({
      type: 'setPowerProcessingState',
      state: 'active',
      processingDirective: directive,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 2,
      skipEpoch: 1
    });
    const firstOutput = processBlock(harness.processor, 0.5);
    assert.equal(firstOutput[0][0], directive === 'zero-output-transport' ? 0 : 0.5);
    assert.equal(harness.processor.powerPolicy.skippedFrameCount, 128);
    harness.processor.powerPolicy.skippedFrameRemainder = 0.75;

    await harness.send({
      type: 'configurePowerPolicy',
      enabled: true,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 3,
      uiTelemetryEnabled: true,
      hostGuardDirective: directive,
      hostGuardSkipEpoch: 2,
      preserveHostSkipState: true,
      silenceThresholdDb: -80,
      enabledPluginCount: 0,
      monitoringPreparationCapabilities: [],
      temporalSkipEligible: true,
      monitoringFastWakeEligible: true
    });
    assert.equal(harness.processor.powerPolicy.processingDirective, directive);
    assert.equal(harness.processor.powerPolicy.skippedFrameCount, 128);
    assert.equal(harness.processor.powerPolicy.skippedFrameRemainder, 0.75);

    const secondOutput = processBlock(harness.processor, 0.5);
    assert.equal(secondOutput[0][0], directive === 'zero-output-transport' ? 0 : 0.5);
    assert.equal(harness.processor.powerPolicy.skippedFrameCount, 256);
    assert.equal(harness.processor.powerPolicy.skippedFrameRemainder, 0.75);
  }
});

test('disabling power policy clears skip ownership without reopening replay', async () => {
  const harness = await createWorkletHarness();
  const configure = enabled => harness.send({
    type: 'configurePowerPolicy',
    enabled,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  await configure(true);
  processBlock(harness.processor, 0);
  const forceCommand = {
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 4
  };
  await harness.send(forceCommand);
  assert.equal(harness.processor.powerPolicy.commandId, 2);
  assert.equal(harness.processor.powerPolicy.skipEpoch, 4);

  await configure(false);
  assert.equal(harness.processor.powerPolicy.commandId, null);
  assert.equal(harness.processor.powerPolicy.skipEpoch, null);
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');

  await configure(true);
  await harness.send(forceCommand);
  const acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.commandAccepted, false);
  assert.equal(acknowledgement.commandRejectedReason, 'stale-power-command');
  assert.equal(harness.processor.powerPolicy.commandId, null);
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
});

test('configuration exits force-monitoring when the power identity changes', async () => {
  const harness = await createWorkletHarness();
  const configure = (topologyRevision, commandId) => harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision,
    commandId,
    silenceThresholdDb: -80,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  await configure(7, 1);
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 4
  });

  await configure(8, 3);
  const acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.state, 'active');
  assert.equal(acknowledgement.processingDirective, 'full-process');
  assert.equal(harness.processor.powerPolicy.skipEpoch, null);
  assert.equal(harness.processor.powerPolicy.arm.state, 'disarmed');
});

test('configuration keeps an established host guard when temporal skipping becomes unsafe', async () => {
  const harness = await createWorkletHarness();
  const configure = (temporalSkipEligible, commandId) => harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId,
    silenceThresholdDb: -80,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible,
    monitoringFastWakeEligible: true
  });
  await configure(true, 1);
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 4
  });

  await configure(false, 3);
  const acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.state, 'monitoring');
  assert.equal(acknowledgement.processingDirective, 'force-monitoring');
  assert.equal(harness.processor.powerPolicy.skipEpoch, 4);
  assert.equal(harness.processor.powerPolicy.temporalSkipEligible, false);
});

test('a worklet mutation rejects stale temporal skip commands until fresh configuration', async () => {
  const harness = await createWorkletHarness();
  const configure = commandId => harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId,
    silenceThresholdDb: -80,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  await configure(1);
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 4
  });

  await harness.send({ type: 'updateAudioConfig', outputChannels: 2 });
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
  assert.equal(harness.processor.powerPolicy.temporalSkipEligible, false);
  assert.equal(harness.processor.powerPolicy.temporalCapabilities.length, 0);
  assert.equal(harness.processor.powerPolicy.skipEpoch, null);

  for (const [index, processingDirective] of [
    'force-monitoring',
    'zero-output-transport',
    'bypass-transport'
  ].entries()) {
    await harness.send({
      type: 'setPowerProcessingState',
      state: processingDirective === 'force-monitoring' ? 'monitoring' : 'active',
      processingDirective,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 3 + index,
      skipEpoch: 5 + index
    });
    assert.equal(harness.processor.powerPolicy.state, 'active');
    assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
    assert.equal(harness.processor.powerPolicy.skipEpoch, null);
  }

  await configure(6);
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 7,
    skipEpoch: 8
  });
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'force-monitoring');
});

for (const directive of [
  'force-monitoring',
  'zero-output-transport',
  'bypass-transport'
]) {
  test(`${directive} rejects an exact command and epoch replay`, async () => {
    const harness = await createWorkletHarness();
    await harness.send({
      type: 'configurePowerPolicy',
      enabled: true,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 1,
      silenceThresholdDb: -80,
      enabledPluginCount: 0,
      monitoringPreparationCapabilities: [],
      temporalSkipEligible: true,
      monitoringFastWakeEligible: true
    });
    processBlock(harness.processor, 0);
    const command = {
      type: 'setPowerProcessingState',
      state: directive === 'force-monitoring' ? 'monitoring' : 'active',
      processingDirective: directive,
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId: 2,
      skipEpoch: 1
    };
    await harness.send(command);
    let acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
    assert.equal(acknowledgement.commandAccepted, true);

    await harness.send(command);
    acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
    assert.equal(acknowledgement.commandAccepted, false);
    assert.equal(acknowledgement.commandRejectedReason, 'stale-power-command');
    assert.equal(harness.processor.powerPolicy.processingDirective, directive);
    assert.equal(harness.processor.powerPolicy.skipEpoch, 1);
  });
}

test('a rollback command needs a fresh skip epoch as well as a fresh command id', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  processBlock(harness.processor, 0);
  const sendState = (processingDirective, commandId, skipEpoch) => harness.send({
    type: 'setPowerProcessingState',
    state: processingDirective === 'force-monitoring' ? 'monitoring' : 'active',
    processingDirective,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId,
    skipEpoch
  });
  await sendState('force-monitoring', 2, 5);
  await harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: 'resume-before-rollback',
    commandId: 2,
    resumeCommandId: 3,
    ackCommandId: 4,
    skipEpoch: 5,
    skippedFrameCount: 0,
    suspendedElapsedMs: 0,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 3,
    topologyRevision: 7
  });
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');

  await sendState('force-monitoring', 4, 5);
  let acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.commandAccepted, false);
  assert.equal(acknowledgement.commandRejectedReason, 'stale-power-command');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
  assert.equal(harness.processor.powerPolicy.skipEpoch, null);

  await sendState('force-monitoring', 5, 6);
  acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
  assert.equal(acknowledgement.commandAccepted, true);
  assert.equal(harness.processor.powerPolicy.processingDirective, 'force-monitoring');
  assert.equal(harness.processor.powerPolicy.skipEpoch, 6);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 0);
});

test('a pre-preparation rollback preserves the worklet live skipped-frame count', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    preserveHostSkipState: false,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1
  });
  processBlock(harness.processor, 0.5);
  processBlock(harness.processor, 0.5);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 256);

  await harness.send({
    type: 'setPowerProcessingState',
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    preserveHostSkipState: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 3,
    skipEpoch: 2
  });
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 256);
  processBlock(harness.processor, 0.5);
  assert.equal(harness.processor.powerPolicy.skippedFrameCount, 384);
});

test('deliberate skips reject non-integer command and epoch identities', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  processBlock(harness.processor, 0);
  for (const [commandId, skipEpoch] of [[1.5, 1], [2, 1.5]]) {
    await harness.send({
      type: 'setPowerProcessingState',
      state: 'monitoring',
      processingDirective: 'force-monitoring',
      workletGraphGeneration: 3,
      topologyRevision: 7,
      commandId,
      skipEpoch
    });
    const acknowledgement = messagesOf(harness.posts, 'powerStateAck').at(-1).message;
    assert.equal(acknowledgement.commandAccepted, false);
    assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
    assert.equal(harness.processor.powerPolicy.skipEpoch, null);
  }
});

test('a monitoring wake identity failure processes the current block and reports the latch', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'VolumePlugin',
    processor: 'for (let i = 0; i < data.length; i++) data[i] *= 5; return data;'
  });
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'stateless' }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 2,
    skipEpoch: 1,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });
  processBlock(harness.processor, 0);
  harness.processor.powerPolicy.skipEpoch = 2;

  const output = processBlock(harness.processor, 0.25);
  assert.equal(output[0][0], 1.25);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
  const observation = messagesOf(harness.posts, 'powerObservation').at(-1).message;
  assert.equal(observation.reason, 'temporal-preparation-runtime-failed');
  assert.equal(observation.monitoringFastWakeEligible, false);
  assert.equal(
    observation.monitoringFastWakeBlockerReason,
    'temporal-preparation-runtime-failed'
  );
});

test('automatic monitoring resets and warms stateful plugins before same-quantum wake', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'StatefulPlugin',
    processor: `
      this.calls = (this.calls || 0) + 1;
      for (let index = 0; index < data.length; index++) data[index] *= this.calls;
      return data;
    `
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [{
      id: 21,
      type: 'StatefulPlugin',
      enabled: true,
      parameters: {},
      inputBus: 0,
      outputBus: 0,
      channel: 'A'
    }],
    masterBypass: false
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 12,
    topologyRevision: 15,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 0,
    wakeOnAnyInput: true,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{
      pluginId: 21,
      capability: 'reset-on-resume',
      descriptor: {
        primitive: 'canonical-reset',
        allocationFree: false,
        fixedOperations: 1
      }
    }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true,
    monitoringFastWakeBlockerReason: null
  });
  assert.equal(harness.processor.powerPolicy.monitoringStaticCoverageValid, true);
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 12,
    topologyRevision: 15,
    commandId: 2,
    skipEpoch: 1,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });

  const processEmptyBlock = () => {
    const emptyOutput = [new Float32Array(128), new Float32Array(128)];
    assert.equal(harness.processor.process([[]], [emptyOutput], {}), true);
  };
  const firstRenderCount = messagesOf(harness.posts, 'powerFirstRender').length;
  processEmptyBlock();
  assert.equal(messagesOf(harness.posts, 'powerFirstRender').length, firstRenderCount);
  assert.equal(harness.processor.powerPolicy.pendingFirstRenderCommandId, 2);

  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.monitoringPreparationPending, true);
  assert.equal(harness.processor.pluginContexts.has(21), false);

  processEmptyBlock();
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.monitoringPreparationPending, true);
  assert.equal(harness.processor.pluginContexts.has(21), false);

  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');
  assert.equal(harness.processor.powerPolicy.monitoringPreparationPending, false);
  assert.equal(harness.processor.pluginContexts.get(21).calls, 1);

  const output = processBlock(harness.processor, 1e-8);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.arm.state, 'disarmed');
  assert.equal(harness.processor.pluginContexts.get(21).calls, 2);
  assert.ok(Math.abs(output[0][0] - 2e-8) < 1e-12);
  assert.ok(Math.abs(output[1][0] - 2e-8) < 1e-12);
});

test('power policy publishes empty-input once per episode and rides the heartbeat afterwards', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 24,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true,
    monitoringFastWakeBlockerReason: null
  });
  processBlock(harness.processor, 0);

  const processEmptyBlock = () => {
    const output = [new Float32Array(128), new Float32Array(128)];
    assert.equal(harness.processor.process([[]], [output], {}), true);
  };
  const powerPosts = () => harness.posts.filter(entry =>
    entry.message.type === 'powerObservation' || entry.message.type === 'powerHeartbeat');

  const baselineCount = powerPosts().length;
  processEmptyBlock();
  let posts = powerPosts();
  assert.equal(posts.length, baselineCount + 1);
  assert.equal(posts.at(-1).message.type, 'powerObservation');
  assert.equal(posts.at(-1).message.reason, 'empty-input');
  assert.equal(posts.at(-1).message.monitoringFastWakeEligible, true);
  assert.equal(posts.at(-1).message.monitoringFastWakeBlockerReason, null);

  const afterEmptyEdgeCount = posts.length;
  for (let index = 0; index < 100; index++) processEmptyBlock();
  assert.equal(powerPosts().length, afterEmptyEdgeCount);

  for (let index = 0; index < 300; index++) processEmptyBlock();
  posts = powerPosts();
  assert.equal(posts.length, afterEmptyEdgeCount + 1);
  assert.equal(posts.at(-1).message.type, 'powerHeartbeat');
  assert.equal(posts.at(-1).message.monitoringFastWakeEligible, true);
  assert.equal(posts.at(-1).message.monitoringFastWakeBlockerReason, null);

  processBlock(harness.processor, 0.5);
  processEmptyBlock();
  assert.equal(powerPosts().filter(entry => entry.message.reason === 'empty-input').length, 2);
});

test('master bypass keeps the monitoring wake block dry under power policy', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'VolumePlugin',
    processor: 'for (let i = 0; i < data.length; i++) data[i] *= 5; return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig()],
    masterBypass: true
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 24,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'stateless' }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true,
    monitoringFastWakeBlockerReason: null
  });
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 11,
    skipEpoch: 101,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });

  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');

  const wakeOutput = processBlock(harness.processor, 0.25);
  assert.equal(harness.processor.powerPolicy.state, 'active');
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
  assert.equal(wakeOutput[0][0], 0.25);
  assert.ok(harness.processor.powerPolicy.counters.fullProcessQuanta > 0);
});

test('master bypass measures final dry output instead of an internal generator', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'GeneratorPlugin',
    processor: 'data.fill(0.5); return data;'
  });
  await harness.send({
    type: 'updatePlugins',
    plugins: [pluginConfig({ type: 'GeneratorPlugin' })],
    masterBypass: true
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 24,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'stateless' }],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true,
    monitoringFastWakeBlockerReason: null
  });
  processBlock(harness.processor, 0);
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 3,
    topologyRevision: 7,
    commandId: 11,
    skipEpoch: 101,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });

  const output = processBlock(harness.processor, 0);
  assert.equal(output[0][0], 0);
  assert.ok(harness.processor.powerPolicy.outputPowerEwma > 0);
  assert.ok(harness.processor.powerPolicy.outputPowerEwma <= 1e-30);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');
});

test('explicit power protocol rejects stale identities and skips DSP for bypass and structural zero', async () => {
  const harness = await createWorkletHarness();
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 2,
    topologyRevision: 4,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'stateless' }],
    monitoringFastWakeEligible: true,
    temporalSkipEligible: true
  });
  await harness.send({
    type: 'setPowerProcessingState',
    processingDirective: 'zero-output-transport',
    workletGraphGeneration: 1,
    topologyRevision: 4,
    commandId: 2
  });
  assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');

  await harness.send({
    type: 'setPowerProcessingState',
    processingDirective: 'zero-output-transport',
    workletGraphGeneration: 2,
    topologyRevision: 4,
    commandId: 3,
    skipEpoch: 9
  });
  const zeroOutput = processBlock(harness.processor, 1);
  assert.equal(zeroOutput[0][0], 0);
  assert.equal(harness.processor.powerPolicy.counters.fullProcessQuanta, 0);

  await harness.send({
    type: 'setPowerProcessingState',
    processingDirective: 'bypass-transport',
    workletGraphGeneration: 2,
    topologyRevision: 4,
    commandId: 4,
    skipEpoch: 10
  });
  const dryOutput = processBlock(harness.processor, 0.25);
  assert.equal(dryOutput[0][0], 0.25);
  assert.equal(harness.processor.powerPolicy.counters.fullProcessQuanta, 0);
  assert.ok(messagesOf(harness.posts, 'powerFirstRender').length >= 2);
});

test('deliberate temporal preparation resets every enabled instance before full processing', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      { id: 1, type: 'StatelessPlugin', enabled: true, parameters: {} },
      { id: 2, type: 'StatefulPlugin', enabled: true, parameters: {} }
    ],
    masterBypass: false
  });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 9,
    topologyRevision: 12,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 2,
    monitoringPreparationCapabilities: [
      { pluginId: 1, capability: 'stateless' },
      { pluginId: 2, capability: 'reset-on-resume' }
    ],
    monitoringFastWakeEligible: false,
    temporalSkipEligible: true
  });
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'zero-output-transport',
    commandId: 7,
    skipEpoch: 4,
    workletGraphGeneration: 9,
    topologyRevision: 12
  });
  harness.processor.pluginContexts.set(1, { value: 10 });
  harness.processor.pluginContexts.set(2, { value: 1 });
  await harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: 'resume-1',
    commandId: 7,
    resumeCommandId: 8,
    ackCommandId: 9,
    skipEpoch: 4,
    skippedFrameCount: 0,
    suspendedElapsedMs: 0,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 9,
    topologyRevision: 12
  });

  assert.deepEqual(harness.processor.pluginContexts.get(1), { value: 10 });
  assert.equal(harness.processor.pluginContexts.has(2), false);
  const prepared = messagesOf(harness.posts, 'temporalStateResumed').at(-1).message;
  assert.deepEqual({ ...prepared.appliedPolicyCounts }, {
    stateless: 1,
    resetOnResume: 1,
    agedBySkippedFrames: 0,
    mustProcess: 0
  });
  assert.equal(prepared.state, 'acknowledged');
  assert.equal(prepared.enabledPluginCount, 2);
  assert.equal(prepared.coveredPluginCount, 2);
  assert.equal(prepared.ackCommandId, 9);
});

test('mixed temporal preparation ages only explicit bounded state and rejects stale owners', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'updatePlugins',
    plugins: [
      { id: 1, type: 'StatelessPlugin', enabled: true, parameters: {} },
      { id: 2, type: 'ResetPlugin', enabled: true, parameters: {} },
      { id: 3, type: 'PhasePlugin', enabled: true, parameters: {} }
    ],
    masterBypass: false
  });
  const ageDescriptor = {
    primitive: 'analytic-age',
    allocationFree: true,
    fixedOperations: 1,
    parameterTimeline: 'topology-invalidates-skip',
    resetFallback: 'canonical-reset',
    stateFields: [{ key: 'phase', incrementPerFrame: 1 / 48000, modulo: 1 }]
  };
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 4,
    topologyRevision: 5,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 3,
    monitoringPreparationCapabilities: [
      { pluginId: 1, capability: 'stateless', descriptor: null },
      { pluginId: 2, capability: 'reset-on-resume', descriptor: null },
      { pluginId: 3, capability: 'age-by-skipped-frames', descriptor: ageDescriptor }
    ],
    monitoringFastWakeEligible: false,
    temporalSkipEligible: true
  });
  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'zero-output-transport',
    commandId: 9,
    skipEpoch: 6,
    workletGraphGeneration: 4,
    topologyRevision: 5
  });
  processBlock(harness.processor, 0.5);
  processBlock(harness.processor, 0.5);
  harness.processor.pluginContexts.set(2, { tail: 1 });
  harness.processor.pluginContexts.set(3, { phase: 0.25 });

  const beforeStale = messagesOf(harness.posts, 'temporalStateResumed').length;
  await harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: 'old-owner',
    commandId: 8,
    resumeCommandId: 10,
    ackCommandId: 10,
    skipEpoch: 6,
    skippedFrameCount: 256,
    suspendedElapsedMs: 1000,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 4,
    topologyRevision: 5
  });
  assert.equal(messagesOf(harness.posts, 'temporalStateResumed').length, beforeStale);

  await harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: 'resume-owner',
    commandId: 9,
    resumeCommandId: 10,
    ackCommandId: 11,
    skipEpoch: 6,
    skippedFrameCount: 256,
    suspendedElapsedMs: 1000,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 4,
    topologyRevision: 5
  });
  const prepared = messagesOf(harness.posts, 'temporalStateResumed').at(-1).message;
  assert.equal(prepared.state, 'acknowledged');
  assert.deepEqual({ ...prepared.appliedPolicyCounts }, {
    stateless: 1,
    resetOnResume: 1,
    agedBySkippedFrames: 1,
    mustProcess: 0
  });
  assert.equal(prepared.skippedFrameCount, 48256);
  assert.equal(harness.processor.pluginContexts.has(2), false);
  assert.ok(Math.abs(harness.processor.pluginContexts.get(3).phase -
    (0.25 + 48256 / 48000) % 1) < 1e-12);
});

test('temporal preparation retries acknowledge once-applied state without aging twice', async () => {
  const primary = await createWorkletHarness();
  const secondary = await createWorkletHarness();
  const descriptor = {
    primitive: 'analytic-age',
    allocationFree: true,
    fixedOperations: 1,
    parameterTimeline: 'topology-invalidates-skip',
    resetFallback: 'canonical-reset',
    stateFields: [{ key: 'phase', incrementPerFrame: 1 / 48000, modulo: 1 }]
  };
  const configure = async harness => {
    await harness.send({
      type: 'updatePlugins',
      plugins: [{ id: 3, type: 'PhasePlugin', enabled: true, parameters: {} }],
      masterBypass: false
    });
    await harness.send({
      type: 'configurePowerPolicy',
      enabled: true,
      workletGraphGeneration: 4,
      topologyRevision: 5,
      commandId: 1,
      silenceThresholdDb: -80,
      enabledPluginCount: 1,
      monitoringPreparationCapabilities: [{
        pluginId: 3,
        capability: 'age-by-skipped-frames',
        descriptor
      }],
      monitoringFastWakeEligible: false,
      temporalSkipEligible: true
    });
    await harness.send({
      type: 'setPowerProcessingState',
      state: 'active',
      processingDirective: 'zero-output-transport',
      commandId: 9,
      skipEpoch: 6,
      workletGraphGeneration: 4,
      topologyRevision: 5
    });
    processBlock(harness.processor, 0.5);
    processBlock(harness.processor, 0.5);
    harness.processor.pluginContexts.set(3, { phase: 0.25 });
  };
  await configure(primary);
  await configure(secondary);
  const prepare = (harness, ownerOperationId, ackCommandId) => harness.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId,
    commandId: 9,
    resumeCommandId: 10,
    ackCommandId,
    skipEpoch: 6,
    skippedFrameCount: 256,
    suspendedElapsedMs: 1000,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 4,
    topologyRevision: 5
  });

  await prepare(primary, 'resume-attempt-1', 10);
  const expectedPhase = (0.25 + 48256 / 48000) % 1;
  assert.ok(Math.abs(primary.processor.pluginContexts.get(3).phase - expectedPhase) < 1e-12);
  assert.equal(secondary.processor.pluginContexts.get(3).phase, 0.25);

  await prepare(primary, 'resume-attempt-2', 11);
  await prepare(secondary, 'resume-attempt-2', 11);
  assert.ok(Math.abs(primary.processor.pluginContexts.get(3).phase - expectedPhase) < 1e-12);
  assert.ok(Math.abs(secondary.processor.pluginContexts.get(3).phase - expectedPhase) < 1e-12);
  for (const harness of [primary, secondary]) {
    const acknowledgement = messagesOf(harness.posts, 'temporalStateResumed').at(-1).message;
    assert.equal(acknowledgement.state, 'acknowledged');
    assert.equal(acknowledgement.ownerOperationId, 'resume-attempt-2');
    assert.equal(acknowledgement.ackCommandId, 11);
    assert.equal(acknowledgement.skippedFrameCount, 48256);
  }

  await primary.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'zero-output-transport',
    commandId: 11,
    skipEpoch: 7,
    workletGraphGeneration: 4,
    topologyRevision: 5
  });
  processBlock(primary.processor, 0.5);
  await primary.send({
    type: 'prepareTemporalStateAndResume',
    origin: 'deliberate',
    ownerOperationId: 'new-epoch',
    commandId: 11,
    resumeCommandId: 12,
    ackCommandId: 13,
    skipEpoch: 7,
    skippedFrameCount: 128,
    suspendedElapsedMs: 0,
    elapsedContinuity: 'verified',
    resumeSampleRate: 48000,
    workletGraphGeneration: 4,
    topologyRevision: 5
  });
  const nextPhase = (expectedPhase + 128 / 48000) % 1;
  assert.ok(Math.abs(primary.processor.pluginContexts.get(3).phase - nextPhase) < 1e-12);
});

test('power detector uses channel maxima and wakes immediately for nonfinite or finite input', async () => {
  const harness = await createWorkletHarness();
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 5,
    topologyRevision: 8,
    commandId: 1,
    silenceThresholdDb: -80,
    silenceDurationSeconds: 0,
    wakeGainMarginDb: 0,
    enabledPluginCount: 0,
    monitoringPreparationCapabilities: [],
    temporalSkipEligible: true,
    monitoringFastWakeEligible: true
  });

  const detector = harness.processor.powerPolicy.inputDetectorResult;
  const loud = 10 ** (-79 / 20);
  harness.processor._measurePowerWithDcBlock(
    [Float32Array.from([loud, -loud]), new Float32Array(2)],
    new Float64Array(harness.processor.powerPolicy.inputDcX.length),
    new Float64Array(harness.processor.powerPolicy.inputDcY.length),
    2,
    0,
    detector
  );
  assert.ok(detector[0] > 10 ** (-80 / 10));

  processBlock(harness.processor, 0);

  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 5,
    topologyRevision: 8,
    commandId: 2,
    skipEpoch: 1,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });
  processBlock(harness.processor, 0);
  assert.equal(harness.processor.powerPolicy.state, 'monitoring');

  const nonfiniteInput = [Float32Array.of(NaN, ...new Array(127).fill(0)), new Float32Array(128)];
  const nonfiniteOutput = [new Float32Array(128), new Float32Array(128)];
  harness.processor.process([nonfiniteInput], [nonfiniteOutput], {});
  assert.equal(harness.processor.powerPolicy.state, 'active');

  await harness.send({
    type: 'setPowerProcessingState',
    state: 'active',
    processingDirective: 'allow-automatic',
    workletGraphGeneration: 5,
    topologyRevision: 8,
    commandId: 3,
    skipEpoch: 2,
    armAfterRenderSequence: harness.processor.powerPolicy.renderSequence
  });
  processBlock(harness.processor, 0);
  const lowLevel = 10 ** (-75 / 20);
  processBlock(harness.processor, lowLevel);
  assert.equal(harness.processor.powerPolicy.state, 'active');
});

test('power protocol refuses zero and bypass skip when temporal processing is unsafe', async () => {
  const harness = await createWorkletHarness();
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  await harness.send({
    type: 'configurePowerPolicy',
    enabled: true,
    workletGraphGeneration: 6,
    topologyRevision: 9,
    commandId: 1,
    silenceThresholdDb: -80,
    enabledPluginCount: 1,
    monitoringPreparationCapabilities: [{ pluginId: 7, capability: 'must-process' }],
    monitoringFastWakeEligible: false,
    temporalSkipEligible: false
  });
  for (const directive of ['zero-output-transport', 'bypass-transport']) {
    await harness.send({
      type: 'setPowerProcessingState',
      state: 'active',
      processingDirective: directive,
      workletGraphGeneration: 6,
      topologyRevision: 9,
      commandId: directive === 'zero-output-transport' ? 2 : 3,
      skipEpoch: directive === 'zero-output-transport' ? 1 : 2
    });
    assert.equal(harness.processor.powerPolicy.processingDirective, 'full-process');
    processBlock(harness.processor, 0.25);
  }
  assert.ok(harness.processor.powerPolicy.counters.fullJsProcessQuanta > 0);
  assert.equal(harness.processor.powerPolicy.counters.zeroOutputQuanta, 0);
  assert.equal(harness.processor.powerPolicy.counters.bypassQuanta, 0);
});

test('worklet publishes Room EQ WASM availability and runtime fallback states', async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'RoomEqPlugin', hash: 0x6b4d1234, byteCapacity: 0, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  const roomEq = roomEqPluginConfig({
    wasmParams: new Float32Array(4),
    wasmParamsHash: 0x6b4d1234
  });
  const executionMessages = () => messagesOf(harness.posts, 'dspExecutionState')
    .map(entry => entry.message)
    .filter(message => message.pluginType === 'RoomEqPlugin');

  await harness.send({ type: 'updatePlugins', plugins: [roomEq], masterBypass: false });
  assert.equal(executionMessages().at(-1).state, 'pending');
  await harness.send({ type: 'dspEnableTypes', types: [] });
  assert.equal(executionMessages().at(-1).reason, 'rolloutDisabled');
  await harness.send({ type: 'dspEnableTypes', types: ['RoomEqPlugin'] });
  assert.equal(executionMessages().at(-1).reason, 'wasmUnavailable');

  await harness.send({ type: 'dspModule', module: {} });
  assert.deepEqual(
    { state: executionMessages().at(-1).state, reason: executionMessages().at(-1).reason },
    { state: 'active', reason: null }
  );
  harness.processor.runtimeFallback(harness.processor.plugins[0], 'trap');
  assert.equal(executionMessages().at(-1).reason, 'runtimeFallback');
});

test('worklet reports runtime fallback for every instance after a type failure fuse', async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'RoomEqPlugin', hash: 0x6b4d1234, byteCapacity: 0, kernelIndex: 0
      }]
    }
  });
  const harness = await createWorkletHarness({ binding });
  const roomEq = id => roomEqPluginConfig({
    id,
    wasmParams: new Float32Array(4),
    wasmParamsHash: 0x6b4d1234
  });
  const latestState = id => {
    const latest = messagesOf(harness.posts, 'dspExecutionState')
      .map(entry => entry.message)
      .filter(message => message.pluginId === id)
      .at(-1);
    return { state: latest.state, reason: latest.reason };
  };

  await harness.send({
    type: 'updatePlugins',
    plugins: [roomEq(7), roomEq(8)],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['RoomEqPlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  assert.deepEqual(latestState(7), { state: 'active', reason: null });
  assert.deepEqual(latestState(8), { state: 'active', reason: null });

  harness.processor.runtimeFallback(harness.processor.plugins[0], 'trap 1');
  harness.processor.runtimeFallback(harness.processor.plugins[0], 'trap 2');
  assert.deepEqual(latestState(7), { state: 'bypassed', reason: 'runtimeFallback' });
  assert.deepEqual(latestState(8), { state: 'active', reason: null });

  harness.processor.runtimeFallback(harness.processor.plugins[0], 'trap 3');
  assert.equal(harness.processor.dspRuntimeFailures.get('RoomEqPlugin'), 3);
  assert.ok(harness.processor.dspFailedTypes.has('RoomEqPlugin'));
  assert.deepEqual(latestState(7), { state: 'bypassed', reason: 'runtimeFallback' });
  assert.deepEqual(latestState(8), { state: 'bypassed', reason: 'runtimeFallback' });
});

test('worklet terminal Tube Simulator setup failures become explicit pass-through bypasses',
  async t => {
    const cases = [
      {
        name: 'createInstance returned zero',
        bindingOptions: { createInstanceResult: 0 },
        hasInstance: false
      },
      {
        name: 'set_params failed',
        bindingOptions: { paramsStatus: -4 },
        hasInstance: true
      }
    ];

    for (const testCase of cases) {
      await t.test(testCase.name, async () => {
        const binding = createBinding({
          capabilities: {
            abiVersion: 1,
            simd: false,
            kernels: [{
              name: 'TubeSimulatorPlugin',
              hash: 0x5e01129f,
              byteCapacity: 0,
              kernelIndex: 0
            }]
          },
          pipelineConfigureStatus: 0,
          pipelineGain: 2,
          ...testCase.bindingOptions
        });
        const harness = await createWorkletHarness({ binding });
        await harness.send({
          type: 'registerProcessor',
          pluginType: 'TubeSimulatorPlugin',
          processor: 'if (parameters.fr === true) data.fill(0); return data;'
        });
        const tube = stereoPairWasmPluginConfig();
        const executionStates = () => messagesOf(harness.posts, 'dspExecutionState')
          .map(entry => entry.message)
          .filter(message => message.pluginId === tube.id)
          .map(({ state, reason }) => ({ state, reason }));

        await harness.send({ type: 'updateAudioConfig', sampleRate: 96000 });
        await harness.send({ type: 'updatePlugins', plugins: [tube], masterBypass: false });
        await harness.send({ type: 'dspEnableTypes', types: ['TubeSimulatorPlugin'] });
        await harness.send({ type: 'dspModule', module: {} });

        assert.deepEqual(executionStates().slice(-2), [
          { state: 'pending', reason: null },
          { state: 'bypassed', reason: 'runtimeFallback' }
        ]);
        assert.equal(
          harness.processor.dspExecutionRuntimeFallbacks.has(tube.id),
          true
        );
        assert.equal(harness.processor.wasmInstances.has(tube.id), testCase.hasInstance);
        assert.equal(harness.processor.dspPipelinePluginCount, 0);

        const output = processBlock(harness.processor, 0.25);
        assert.ok(output.every(channel => channel.every(sample => sample === 0.25)));
        assert.equal(
          binding.calls.filter(call => call[0] === 'instanceProcess').length,
          0
        );
      });
    }
  });

test('worklet type fuse overrides mixed Tube Simulator support reasons', async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'TubeSimulatorPlugin',
        hash: 0x5e01129f,
        byteCapacity: 0,
        kernelIndex: 0
      }]
    },
    pipelineConfigureStatus: 0
  });
  const harness = await createWorkletHarness({ binding });
  const tube = (id, channel) => stereoPairWasmPluginConfig({
    id,
    channel
  });
  const latestState = id => {
    const latest = messagesOf(harness.posts, 'dspExecutionState')
      .map(entry => entry.message)
      .filter(message => message.pluginId === id)
      .at(-1);
    return { state: latest.state, reason: latest.reason };
  };

  await harness.send({ type: 'updateAudioConfig', sampleRate: 96000 });
  await harness.send({
    type: 'updatePlugins',
    plugins: [tube(7, null), tube(8, 'A')],
    masterBypass: false
  });
  await harness.send({ type: 'dspEnableTypes', types: ['TubeSimulatorPlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  assert.deepEqual(latestState(7), { state: 'active', reason: null });
  assert.deepEqual(latestState(8), {
    state: 'bypassed',
    reason: 'unsupportedChannelMode'
  });

  for (let failure = 1; failure <= 3; failure++) {
    harness.processor.runtimeFallback(
      harness.processor.plugins[0],
      `trap ${failure}`
    );
  }
  assert.equal(harness.processor.dspFailedTypes.has('TubeSimulatorPlugin'), true);
  assert.deepEqual(latestState(7), { state: 'bypassed', reason: 'runtimeFallback' });
  assert.deepEqual(latestState(8), { state: 'bypassed', reason: 'runtimeFallback' });

  await harness.send({ type: 'updateAudioConfig', sampleRate: 48000 });
  assert.deepEqual(latestState(7), { state: 'bypassed', reason: 'runtimeFallback' });
  assert.deepEqual(latestState(8), { state: 'bypassed', reason: 'runtimeFallback' });
});

test('Swing processes six rates and passes unsupported audio through unchanged', async () => {
  const context = { PluginBase: class {}, window: {} };
  vm.runInNewContext(await fs.readFile(
    path.join(repoRoot, 'plugins/modulation/swing.js'), 'utf8'), context);
  const type = 'SwingPlugin';
  const packer = DSP_PARAM_PACKERS.get(type);
  const parameters = { enabled: true, am4: 7, am8: 4, am16: 2 };
  const swing = pluginConfig({ type, channel: null, parameters,
    executionCapabilities: context.window.SwingPlugin.executionCapabilities,
    wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash });
  const wasm = await fs.readFile(path.join(repoRoot, 'plugins/dsp/effetune-dsp.wasm'));
  for (const sampleRate of [32000, 44100, 48000, 88200, 96000, 176400, 192000]) {
    const binding = await instantiateDspBinding(wasm);
    const harness = await createWorkletHarness({ binding, sampleRate });
    await harness.send({ type: 'updatePlugins', plugins: [swing] });
    await harness.send({ type: 'dspEnableTypes', types: [type] });
    await harness.send({ type: 'dspModule', module: {} });
    const output = processBlock(harness.processor, 0.25);
    const status = messagesOf(harness.posts, 'dspExecutionState').at(-1).message;
    if (sampleRate === 32000) {
      assert.equal(status.state, 'bypassed');
      assert.equal(status.reason, 'unsupportedSampleRate');
      assert.ok(output.every(channel => channel.every(sample => sample === 0.25)));
    } else {
      assert.equal(status.state, 'active');
      assert.equal(harness.processor.dspPipelineLatencySamples, sampleRate * 280 / 1000);
      if (sampleRate === 48000) {
        for (let i = 0; i < 32; i++) processBlock(harness.processor, 0.25);
        const readings = [];
        for (const { message } of messagesOf(harness.posts, 'dspTelemetry')) {
          parseTelemetryPacket(message.packet, message.bytes, ({ tapId, frameType, payload }) => {
            if (frameType !== TelemetryFrameType.TAP_SWING) return;
            assert.equal(tapId, swing.id);
            assert.equal(payload.getUint32(0, true), sampleRate);
            assert.equal(payload.getUint32(4, true), 13440);
            readings.push(payload.getFloat32(8, true));
          });
        }
        assert.ok(readings.length && readings.every(value => value === 0));
      }
    }
  }
});

test('worklet skips the native Just Intonation instance on unsupported audio configurations', async t => {
  const type = 'JustIntonationPlugin';
  const packer = DSP_PARAM_PACKERS.get(type);
  const parameters = { enabled: true, ky: 'C', md: 'Major' };
  const retune = pluginConfig({ type, channel: null, parameters,
    executionCapabilities: { requiresWasm: true, supportedSampleRates: [48000, 96000],
      supportedChannelModes: ['mono', 'stereo-pair'] },
    wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash });
  const wasm = await fs.readFile(path.join(repoRoot, 'plugins/dsp/effetune-dsp.wasm'));
  const initialize = async (sampleRate, channel, gate = false) => {
    const binding = await instantiateDspBinding(wasm);
    const harness = await createWorkletHarness({ binding, sampleRate, gate });
    await harness.send({ type: 'updatePlugins', plugins: [{ ...retune, channel }] });
    await harness.send({ type: 'dspEnableTypes', types: [type] });
    await harness.send({ type: 'dspModule', module: {} });
    return harness;
  };
  const latest = harness => messagesOf(harness.posts, 'dspExecutionState').at(-1).message;
  const checkBypass = (harness, reason) => {
    assert.deepEqual(messagesOf(harness.posts, 'dspFailed').map(entry => entry.message), []);
    assert.equal(latest(harness).state, 'bypassed');
    assert.equal(latest(harness).reason, reason);
    assert.equal(harness.processor.wasmInstances.has(retune.id), false);
    assert.equal(harness.processor.dspPipelineLatencySamples, 0);
    assert.ok(processBlock(harness.processor, 0.25).every(channel =>
      channel.every(sample => sample === 0.25)));
  };

  await t.test('44.1 kHz is an ordinary dry bypass', async () => {
    const harness = await initialize(44100, null);
    checkBypass(harness, 'unsupportedSampleRate');
  });

  await t.test('48 kHz routing returns from bypass to native processing', async () => {
    const harness = await initialize(48000, 'A', true);
    const source = { process: processor => processBlock(processor, 0.25) };
    runUntilOpen(harness.processor, source);
    checkBypass(harness, 'unsupportedChannelMode');
    await harness.send({ type: 'updatePlugin', plugin: retune });
    assert.equal(harness.processor.transition.phase, 'closing');
    runUntilOpen(harness.processor, source);
    assert.equal(latest(harness).state, 'active');
    const activeInstance = harness.processor.wasmInstances.get(retune.id);
    assert.equal(activeInstance?.ready, true);
    assert.equal(harness.processor.dspPipelineLatencySamples, 5963);
    await harness.send({ type: 'updatePlugin', plugin: {
      ...retune, channel: 'L', wasmParams: packer.pack(parameters)
    } });
    assert.equal(harness.processor.transition.phase, 'closing');
    assert.equal(harness.processor.wasmInstances.get(retune.id), activeInstance);
    runUntilOpen(harness.processor, source);
    checkBypass(harness, 'unsupportedChannelMode');
  });
});

test('worklet preserves routing for declaratively unsupported execution modes', async t => {
  const cases = [
    {
      name: 'unsupported 32 kHz stereo',
      sampleRate: 32000,
      channel: null,
      reason: 'unsupportedSampleRate',
      expectedOutput: [0.5, 0.5]
    },
    {
      name: '96 kHz all channels',
      sampleRate: 96000,
      channel: 'A',
      reason: 'unsupportedChannelMode',
      expectedOutput: [0.5, 0.5]
    },
    {
      name: '96 kHz all channels with insufficient layout width',
      sampleRate: 96000,
      channel: 'A',
      executionCapabilities: { ...TEST_STEREO_PAIR_WASM_CAPABILITIES,
        supportedChannelModes: ['all'], minimumChannelCount: 6 },
      reason: 'unsupportedChannelMode',
      expectedOutput: [0.5, 0.5]
    },
    {
      name: '96 kHz mono stereo target on different buses',
      sampleRate: 96000,
      outputChannels: 1,
      channel: null,
      reason: 'unsupportedChannelMode',
      expectedOutput: [0.5]
    },
    {
      name: '96 kHz incomplete 3/4 pair on different buses',
      sampleRate: 96000,
      outputChannels: 3,
      channel: '34',
      reason: 'unsupportedChannelMode',
      expectedOutput: [0, 0, 0.5],
      settledOutput: [0.25, 0.25, 0.75]
    }
  ];

  for (const testCase of cases) {
    await t.test(testCase.name, async () => {
      const binding = createBinding({
        capabilities: {
          abiVersion: 1,
          simd: false,
          kernels: [
            {
              name: 'VolumePlugin',
              hash: 0x1234,
              byteCapacity: 0,
              kernelIndex: 0
            },
            {
              name: 'StereoPairWasmTestPlugin',
              hash: 0x5e01129f,
              byteCapacity: 0,
              kernelIndex: 1
            }
          ]
        },
        instanceLatency: 64,
        pipelineConfigureStatus: 0,
        pipelineGain: 5,
        wasmGain: 2
      });
      const harness = await createWorkletHarness({
        binding,
        outputChannels: testCase.outputChannels
      });
      await harness.send({
        type: 'registerProcessor',
        pluginType: 'StereoPairWasmTestPlugin',
        processor: 'data.fill(0); return data;'
      });
      const constrainedPlugin = stereoPairWasmPluginConfig({
        id: 8,
        type: 'StereoPairWasmTestPlugin',
        inputBus: 1,
        outputBus: 0,
        channel: testCase.channel,
        ...(testCase.executionCapabilities && { executionCapabilities: testCase.executionCapabilities })
      });
      const latestState = () => {
        const latest = messagesOf(harness.posts, 'dspExecutionState')
          .map(entry => entry.message)
          .filter(message => message.pluginId === constrainedPlugin.id)
          .at(-1);
        return { state: latest.state, reason: latest.reason };
      };

      await harness.send({
        type: 'updateAudioConfig',
        sampleRate: testCase.sampleRate,
        ...(testCase.outputChannels !== undefined && {
          outputChannels: testCase.outputChannels
        })
      });
      await harness.send({
        type: 'updatePlugins',
        plugins: [
          pluginConfig({ inputBus: 0, outputBus: 1, channel: 'A' }),
          constrainedPlugin
        ],
        masterBypass: false
      });
      await harness.send({
        type: 'dspEnableTypes',
        types: ['VolumePlugin', 'StereoPairWasmTestPlugin']
      });
      await harness.send({ type: 'dspModule', module: {} });

      assert.deepEqual(latestState(), {
        state: 'bypassed',
        reason: testCase.reason
      });
      assert.equal(harness.processor.dspPipelineReady, false);
      assert.equal(harness.processor.dspPipelinePluginCount, 0);
      assert.equal(harness.processor.dspPipelineLatencySamples, 64);

      const output = processBlock(
        harness.processor,
        0.25,
        testCase.outputChannels ?? 2
      );
      const expectedOutput = testCase.expectedOutput ?? output.map(() => 0.75);
      assert.deepEqual(
        output.map(channel => channel[0]),
        expectedOutput
      );
      assert.deepEqual(output.map(channel => channel[63]), expectedOutput);
      assert.deepEqual(
        output.map(channel => channel[64]),
        testCase.settledOutput ?? output.map(() => 0.75)
      );
      assert.equal(
        binding.calls.filter(call => call[0] === 'pipelineProcess').length,
        0
      );
      assert.equal(
        binding.calls.filter(call => call[0] === 'instanceProcess').length,
        1
      );
      assert.deepEqual(latestState(), {
        state: 'bypassed',
        reason: testCase.reason
      });
      assert.equal(harness.processor.dspPipelineLatencySamples, 64);
    });
  }
});

test('worklet never runs Tube JavaScript while WASM-only execution is inactive',
  async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'TubeSimulatorPlugin',
        hash: 0x5e01129f,
        byteCapacity: 0,
        kernelIndex: 0
      }]
    },
    pipelineConfigureStatus: -6,
    wasmGain: 2
  });
  const harness = await createWorkletHarness({ binding });
  const tube = stereoPairWasmPluginConfig();
  await harness.send({
    type: 'registerProcessor',
    pluginType: 'TubeSimulatorPlugin',
    processor: 'context.jsRuns = (context.jsRuns || 0) + 1; data.fill(-9); return data;'
  });
  const latestState = () => {
    const latest = messagesOf(harness.posts, 'dspExecutionState')
      .map(entry => entry.message)
      .filter(message => message.pluginId === tube.id)
      .at(-1);
    return { state: latest.state, reason: latest.reason };
  };
  const assertDryWithoutJavascript = value => {
    const output = processBlock(harness.processor, value);
    assert.ok(output.every(channel =>
      channel.every(sample => sample === value)));
    assert.equal(
      harness.processor.pluginContexts.get(tube.id)?.jsRuns,
      undefined
    );
  };

  await harness.send({ type: 'updateAudioConfig', sampleRate: 96000 });
  await harness.send({
    type: 'updatePlugins',
    plugins: [tube],
    masterBypass: false
  });
  assert.deepEqual(latestState(), { state: 'pending', reason: null });
  assertDryWithoutJavascript(0.125);

  await harness.send({ type: 'dspEnableTypes', types: [] });
  assert.deepEqual(latestState(), {
    state: 'bypassed',
    reason: 'rolloutDisabled'
  });
  assertDryWithoutJavascript(0.25);

  await harness.send({
    type: 'dspEnableTypes',
    types: ['TubeSimulatorPlugin']
  });
  assert.deepEqual(latestState(), {
    state: 'bypassed',
    reason: 'wasmUnavailable'
  });
  assertDryWithoutJavascript(0.375);

  await harness.send({ type: 'dspModule', module: {} });
  assert.deepEqual(latestState(), { state: 'active', reason: null });
  const activeOutput = processBlock(harness.processor, 0.5);
  assert.ok(activeOutput.every(channel =>
    channel.every(sample => sample === 1)));
  assert.equal(harness.processor.pluginContexts.get(tube.id)?.jsRuns, undefined);

  harness.processor.runtimeFallback(harness.processor.plugins[0], 'test trap');
  assert.deepEqual(latestState(), {
    state: 'bypassed',
    reason: 'runtimeFallback'
  });
  assertDryWithoutJavascript(0.625);

  await harness.send({ type: 'updatePlugin', plugin: tube });
  assert.deepEqual(latestState(), { state: 'active', reason: null });
  const recoveredOutput = processBlock(harness.processor, 0.75);
  assert.ok(recoveredOutput.every(channel =>
    channel.every(sample => sample === 1.5)));
  assert.equal(harness.processor.pluginContexts.get(tube.id)?.jsRuns, undefined);
});

test('worklet keeps in-block Tube WASM failures out of JavaScript fallback',
  async t => {
  for (const testCase of [
    { name: 'nonzero return', bindingOptions: { processStatuses: [-7] } },
    {
      name: 'throw',
      bindingOptions: { instanceProcessError: new Error('test trap') }
    }
  ]) {
    await t.test(testCase.name, async () => {
      const binding = createBinding({
        capabilities: {
          abiVersion: 1,
          simd: false,
          kernels: [{
            name: 'TubeSimulatorPlugin',
            hash: 0x5e01129f,
            byteCapacity: 0,
            kernelIndex: 0
          }]
        },
        pipelineConfigureStatus: -6,
        instanceMutateOnFailure: true,
        ...testCase.bindingOptions
      });
      const harness = await createWorkletHarness({ binding });
      const tube = stereoPairWasmPluginConfig();
      await harness.send({
        type: 'registerProcessor',
        pluginType: 'TubeSimulatorPlugin',
        processor:
          'context.jsRuns = (context.jsRuns || 0) + 1; data.fill(-9); return data;'
      });
      const latestState = () => {
        const latest = messagesOf(harness.posts, 'dspExecutionState')
          .map(entry => entry.message)
          .filter(message => message.pluginId === tube.id)
          .at(-1);
        return { state: latest.state, reason: latest.reason };
      };

      await harness.send({ type: 'updateAudioConfig', sampleRate: 96000 });
      await harness.send({
        type: 'updatePlugins',
        plugins: [tube],
        masterBypass: false
      });
      await harness.send({
        type: 'dspEnableTypes',
        types: ['TubeSimulatorPlugin']
      });
      await harness.send({ type: 'dspModule', module: {} });
      assert.deepEqual(latestState(), { state: 'active', reason: null });

      const failedBlock = processBlock(harness.processor, 0.25);
      assert.ok(failedBlock.every(channel =>
        channel.every(sample => sample === 0.25)));
      assert.deepEqual(latestState(), {
        state: 'bypassed',
        reason: 'runtimeFallback'
      });
      assert.equal(
        harness.processor.pluginContexts.get(tube.id)?.jsRuns,
        undefined
      );

      const nextBlock = processBlock(harness.processor, 0.5);
      assert.ok(nextBlock.every(channel =>
        channel.every(sample => sample === 0.5)));
      assert.equal(
        harness.processor.pluginContexts.get(tube.id)?.jsRuns,
        undefined
      );
    });
  }
});

test('worklet keeps Tube Simulator WASM-only at supported rates with enough output channels',
  async () => {
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'TubeSimulatorPlugin', hash: 0x5e01129f, byteCapacity: 0, kernelIndex: 0
      }]
    },
    instanceLatency: 64,
    pipelineConfigureStatus: 0,
    pipelineGain: 1,
    wasmGain: 1
  });
  const harness = await createWorkletHarness({ binding });
  const tube = stereoPairWasmPluginConfig();
  const executionMessages = () => messagesOf(harness.posts, 'dspExecutionState')
    .map(entry => entry.message)
    .filter(message => message.pluginType === 'TubeSimulatorPlugin');
  const latestState = () => {
    const latest = executionMessages().at(-1);
    return { state: latest.state, reason: latest.reason };
  };

  await harness.send({ type: 'updateAudioConfig', sampleRate: 32000 });
  await harness.send({ type: 'updatePlugins', plugins: [tube], masterBypass: false });
  assert.deepEqual(latestState(), {
    state: 'bypassed',
    reason: 'unsupportedSampleRate'
  });
  assert.equal(harness.processor.dspPipelinePluginCount, 0);
  await harness.send({ type: 'updateAudioConfig', sampleRate: 96000 });
  assert.deepEqual(latestState(), { state: 'pending', reason: null });
  await harness.send({ type: 'dspEnableTypes', types: [] });
  assert.deepEqual(latestState(), { state: 'bypassed', reason: 'rolloutDisabled' });
  await harness.send({ type: 'dspEnableTypes', types: ['TubeSimulatorPlugin'] });
  assert.deepEqual(latestState(), { state: 'bypassed', reason: 'wasmUnavailable' });
  await harness.send({ type: 'dspModule', module: {} });
  assert.deepEqual(latestState(), { state: 'active', reason: null });
  assert.equal(harness.processor.dspPipelinePluginCount, 1);
  assert.equal(harness.processor.dspPipelineLatencySamples, 64);

  let generation = executionMessages().at(-1).generation;
  await harness.send({ type: 'updateAudioConfig', outputChannels: 1 });
  assert.deepEqual(latestState(), {
    state: 'bypassed',
    reason: 'unsupportedChannelMode'
  });
  assert.equal(executionMessages().at(-1).generation, generation + 1);
  assert.equal(harness.processor.dspPipelinePluginCount, 0);
  assert.equal(harness.processor.dspPipelineLatencySamples, 0);
  const monoInstanceProcessCalls =
    binding.calls.filter(call => call[0] === 'instanceProcess').length;
  const monoOutput = processBlock(harness.processor, 0.25, 1);
  assert.ok(monoOutput.every(channel => channel.every(sample => sample === 0.25)));
  assert.equal(
    binding.calls.filter(call => call[0] === 'instanceProcess').length,
    monoInstanceProcessCalls
  );

  generation = executionMessages().at(-1).generation;
  await harness.send({ type: 'updateAudioConfig', outputChannels: 2 });
  assert.deepEqual(latestState(), { state: 'active', reason: null });
  assert.equal(executionMessages().at(-1).generation, generation + 1);
  assert.equal(harness.processor.dspPipelinePluginCount, 1);
  assert.equal(harness.processor.dspPipelineLatencySamples, 64);

  await harness.send({
    type: 'updatePlugin',
    plugin: { ...tube, channel: 'A' }
  });
  assert.deepEqual(latestState(), {
    state: 'bypassed',
    reason: 'unsupportedChannelMode'
  });
  assert.equal(harness.processor.dspPipelinePluginCount, 0);
  assert.equal(harness.processor.dspPipelineLatencySamples, 0);
  const instanceProcessCalls = binding.calls.filter(call => call[0] === 'instanceProcess').length;
  const bypassedOutput = processBlock(harness.processor, 0.25);
  assert.ok(bypassedOutput.every(channel => channel.every(sample => sample === 0.25)));
  assert.equal(
    binding.calls.filter(call => call[0] === 'instanceProcess').length,
    instanceProcessCalls
  );

  await harness.send({
    type: 'updatePlugin',
    plugin: { ...tube, channel: '34' }
  });
  assert.deepEqual(latestState(), {
    state: 'bypassed',
    reason: 'unsupportedChannelMode'
  });
  assert.equal(harness.processor.dspPipelinePluginCount, 0);
  assert.equal(harness.processor.dspPipelineLatencySamples, 0);
  const pairOutput = processBlock(harness.processor, 0.5);
  assert.ok(pairOutput.every(channel => channel.every(sample => sample === 0.5)));

  generation = executionMessages().at(-1).generation;
  const pipelineConfigureCalls = binding.calls
    .filter(call => call[0] === 'pipelineConfigure').length;
  await harness.send({ type: 'updateAudioConfig', outputChannels: 4 });
  assert.deepEqual(latestState(), { state: 'active', reason: null });
  assert.equal(harness.processor.dspPipelineReady, false);
  assert.equal(harness.processor.dspPipelineLatencySamples, 64);
  assert.equal(executionMessages().at(-1).generation, generation + 1);
  assert.equal(
    binding.calls.filter(call => call[0] === 'pipelineConfigure').length,
    pipelineConfigureCalls
  );
  processBlock(harness.processor, 0.75, 4);
  const fourChannelOutput = processBlock(harness.processor, 0.75, 4);
  assert.ok(fourChannelOutput.every(
    channel => channel.every(sample => sample === 0.75)
  ));
  harness.processor.runtimeFallback(harness.processor.plugins[0], 'trap');
  assert.deepEqual(latestState(), { state: 'bypassed', reason: 'runtimeFallback' });
  harness.processor.publishWasmOnlyExecutionStates(true, true);
  assert.deepEqual(latestState(), { state: 'bypassed', reason: 'engineStopped' });
});

test('worklet delivers Tube Simulator runtime events per instance epoch without telemetry',
  async () => {
  let runtimeEvent = { generation: 0, latched: false, cause: 0 };
  const binding = createBinding({
    capabilities: {
      abiVersion: 1,
      simd: false,
      kernels: [{
        name: 'TubeSimulatorPlugin', hash: 0x5e01129f, byteCapacity: 0, kernelIndex: 0
      }]
    },
    instanceLatency: 64,
    pipelineConfigureStatus: 0,
    pipelineGain: 1,
    runtimeEvent: () => runtimeEvent
  });
  const harness = await createWorkletHarness({ binding });
  const tube = stereoPairWasmPluginConfig();
  const runtimeMessages = () => messagesOf(
    harness.posts,
    'tubeSimulatorCircuitFault'
  ).map(entry => entry.message);

  await harness.send({ type: 'updateAudioConfig', sampleRate: 96000 });
  await harness.send({ type: 'updatePlugins', plugins: [tube], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['TubeSimulatorPlugin'] });
  await harness.send({ type: 'dspModule', module: {} });

  assert.equal(runtimeMessages().length, 1);
  assert.deepEqual(
    {
      generation: runtimeMessages()[0].generation,
      latched: runtimeMessages()[0].latched,
      cause: runtimeMessages()[0].cause
    },
    { generation: 0, latched: false, cause: 'none' }
  );
  const firstEpoch = runtimeMessages()[0].instanceEpoch;

  runtimeEvent = { generation: 1, latched: true, cause: 1 };
  processBlock(harness.processor, 0.25);
  processBlock(harness.processor, 0.25);
  assert.equal(runtimeMessages().length, 2);
  assert.equal(runtimeMessages()[1].instanceEpoch, firstEpoch);
  assert.deepEqual(
    {
      generation: runtimeMessages()[1].generation,
      latched: runtimeMessages()[1].latched,
      cause: runtimeMessages()[1].cause
    },
    { generation: 1, latched: true, cause: 'feedbackOscillation' }
  );

  runtimeEvent = { generation: 0, latched: false, cause: 0 };
  harness.processor.destroyDspInstance(tube.id);
  assert.equal(harness.processor.reconcileDspInstances(), true);
  assert.equal(runtimeMessages().length, 3);
  assert.ok(runtimeMessages()[2].instanceEpoch > firstEpoch);
  assert.deepEqual(
    {
      generation: runtimeMessages()[2].generation,
      latched: runtimeMessages()[2].latched,
      cause: runtimeMessages()[2].cause
    },
    { generation: 0, latched: false, cause: 'none' }
  );
  assert.equal(messagesOf(harness.posts, 'dspTelemetry').length, 0);
  assert.ok(
    binding.calls.filter(call => call[0] === 'instanceRuntimeEvent').length >= 3
  );
});

test('worklet delivers APE numerical faults and confirmed Reset recovery without telemetry', async () => {
  let runtimeEvent = { generation: 0, latched: false, cause: 0 };
  const binding = createBinding({ capabilities: { abiVersion: 1, simd: false,
    kernels: [{ name: 'AdaptivePredictionEffectPlugin', hash: 0xebd8a6f0,
      byteCapacity: 0, kernelIndex: 0 }] },
    runtimeEvent: () => runtimeEvent, pipelineConfigureStatus: 0, pipelineGain: 1 });
  const harness = await createWorkletHarness({ binding });
  const plugin = stereoPairWasmPluginConfig({ type: 'AdaptivePredictionEffectPlugin',
    executionCapabilities: { requiresWasm: true,
      supportedChannelModes: ['mono', 'single', 'stereo-pair'] },
    wasmParams: Float32Array.of(1, 0.02, 0, 0, 0, 1, 0, 0, 0, 0),
    wasmParamsHash: 0xebd8a6f0 });
  await harness.send({ type: 'updateAudioConfig', sampleRate: 48000 });
  await harness.send({ type: 'updatePlugins', plugins: [plugin], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['AdaptivePredictionEffectPlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  runtimeEvent = { generation: 1, latched: true, cause: 1 };
  processBlock(harness.processor, 0.25);
  processBlock(harness.processor, 0.25);
  runtimeEvent = { generation: 2, latched: false, cause: 0 };
  processBlock(harness.processor, 0.25);
  const events = messagesOf(harness.posts, 'adaptivePredictionFault').map(entry => entry.message);
  assert.deepEqual(events.map(event => [event.generation, event.latched, event.cause]),
    [[0, false, 'none'], [1, true, 'numericalFailure'], [2, false, 'none']]);
  assert.ok(events.every(event => event.instanceEpoch === events[0].instanceEpoch));
});

test('worklet keeps APE active at low, high, and nonstandard sample rates', async () => {
  const context = { PluginBase: class {}, window: {} };
  vm.runInNewContext(await fs.readFile(
    path.join(repoRoot, 'plugins/resonator/adaptive_prediction_effect.js'), 'utf8'), context);
  const binding = createBinding({ capabilities: { abiVersion: 1, simd: false,
    kernels: [{ name: 'AdaptivePredictionEffectPlugin', hash: 0xebd8a6f0,
      byteCapacity: 0, kernelIndex: 0 }] }, pipelineConfigureStatus: 0, pipelineGain: 2 });
  const harness = await createWorkletHarness({ binding });
  const plugin = stereoPairWasmPluginConfig({ type: 'AdaptivePredictionEffectPlugin',
    executionCapabilities: context.window.AdaptivePredictionEffectPlugin.executionCapabilities,
    wasmParams: Float32Array.of(1, 0.02, 0, 0, 0, 1, 0, 0, 0, 0),
    wasmParamsHash: 0xebd8a6f0 });
  await harness.send({ type: 'updatePlugins', plugins: [plugin], masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: ['AdaptivePredictionEffectPlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  for (const sampleRate of [8000, 32000, 44100, 48000, 50000, 96000, 192000, 352800, 384000]) {
    await harness.send({ type: 'updateAudioConfig', sampleRate });
    const state = messagesOf(harness.posts, 'dspExecutionState').at(-1).message;
    assert.equal(state.state, 'active', String(sampleRate) + ' Hz');
    assert.equal(state.reason, null);
    assert.ok(processBlock(harness.processor, 0.25).every(
      channel => channel.every(sample => sample === 0.5)), String(sampleRate) + ' Hz');
  }
});

test('worklet shares mono and first-pair routing for high-rate compressed codecs', async () => {
  for (const codec of [
    {
      type: 'G726ADPCMSimulatorPlugin', hash: 0xee385372,
      plugin: g726WasmPluginConfig,
      latency: sampleRate => sampleRate === 352800 ? 10887 : 11606
    },
    {
      type: 'GSMFullRateSimulatorPlugin', hash: 0x645dea59,
      plugin: gsmWasmPluginConfig,
      latency: sampleRate => sampleRate === 352800 ? 18641 : 20030
    },
    {
      type: 'BluetoothSBCSimulatorPlugin', hash: 0x8408320d,
      plugin: sbcWasmPluginConfig,
      latency: () => 2560
    },
    {
      type: 'MP3CodecSimulatorPlugin', hash: 0xce4e5811,
      plugin: mp3WasmPluginConfig,
      latency: sampleRate => sampleRate === 352800 ? 50034 : 54256
    }
  ]) for (const testCase of [
    { sampleRate: 352800, outputChannels: 1, pipelineConfigureStatus: 0, fullPipeline: true },
    { sampleRate: 384000, outputChannels: 4, pipelineConfigureStatus: -6, fullPipeline: false }
  ]) {
    const binding = createBinding({
      capabilities: {
        abiVersion: 1,
        simd: false,
        kernels: [{
          name: codec.type,
          hash: codec.hash,
          byteCapacity: 0,
          kernelIndex: 0
        }]
      },
      instanceLatency: codec.latency(testCase.sampleRate),
      pipelineConfigureStatus: testCase.pipelineConfigureStatus,
      pipelineGain: 2,
      wasmGain: 2
    });
    const harness = await createWorkletHarness({ binding });
    const plugin = codec.plugin();
    await harness.send({
      type: 'registerProcessor',
      pluginType: codec.type,
      processor: 'return data;'
    });
    const states = () => messagesOf(harness.posts, 'dspExecutionState')
      .map(entry => entry.message)
      .filter(message => message.pluginType === codec.type);
    const latestState = () => {
      const latest = states().at(-1);
      return { state: latest.state, reason: latest.reason };
    };

    await harness.send({
      type: 'updateAudioConfig',
      sampleRate: testCase.sampleRate,
      outputChannels: testCase.outputChannels
    });
    await harness.send({ type: 'updatePlugins', plugins: [plugin], masterBypass: false });
    await harness.send({ type: 'dspEnableTypes', types: [] });
    assert.deepEqual(latestState(), { state: 'bypassed', reason: 'rolloutDisabled' });
    const rolloutDry = processBlock(harness.processor, 0.25, testCase.outputChannels);
    assert.ok(rolloutDry.every(channel => channel.every(sample => sample === 0.25)));

    await harness.send({ type: 'dspEnableTypes', types: [codec.type] });
    assert.deepEqual(latestState(), { state: 'bypassed', reason: 'wasmUnavailable' });
    const unavailableDry = processBlock(harness.processor, 0.5, testCase.outputChannels);
    assert.ok(unavailableDry.every(channel => channel.every(sample => sample === 0.5)));

    await harness.send({ type: 'dspModule', module: {} });
    assert.deepEqual(latestState(), { state: 'active', reason: null });
    const active = processBlock(harness.processor, 0.75, testCase.outputChannels);
    const processedChannels = testCase.outputChannels === 1 ? 1 : 2;
    assert.ok(active.slice(0, processedChannels)
      .every(channel => channel.every(sample => sample === 1.5)));
    assert.ok(active.slice(processedChannels).every(channel => channel.every(
      sample => sample === (testCase.fullPipeline ? 0.75 : 0)
    )), `${codec.type} ${testCase.sampleRate}: ${active.map(channel => channel[0]).join(',')}`);
    assert.equal(harness.processor.dspPipelineReady, testCase.fullPipeline);
    // Both the full-pipeline descriptor and the per-instance fallback must
    // surface the codec's wet latency to the host.
    assert.equal(
      harness.processor.dspPipelineLatencySamples,
      codec.latency(testCase.sampleRate)
    );
    assert.equal(
      binding.calls.filter(call => call[0] === 'pipelineProcess').length,
      testCase.fullPipeline ? 1 : 0
    );
    assert.equal(
      binding.calls.filter(call => call[0] === 'instanceProcess').length,
      testCase.fullPipeline ? 0 : 1
    );
    if (testCase.fullPipeline) {
      const configureCall = binding.calls.find(call => call[0] === 'pipelineConfigure');
      assert.equal(decodeDspPipelineDescriptor(configureCall[1]).nodes[0].channelSpec, 0);
    }

    harness.processor.runtimeFallback(harness.processor.plugins[0], `${codec.type} test trap`);
    assert.deepEqual(latestState(), { state: 'bypassed', reason: 'runtimeFallback' });
    const fallbackDry = processBlock(harness.processor, 0.125, testCase.outputChannels);
    assert.ok(fallbackDry.every(channel => channel.every(sample => sample === 0.125)));
  }
});

test('worklet skips a plugin whose channel specifier cannot be resolved', async () => {
  for (const spec of ['0', '', 'left', '-3', {}]) {
    const harness = await createWorkletHarness();
    await registerFallback(harness);
    await harness.send({
      type: 'updatePlugins',
      plugins: [pluginConfig({ channel: spec })],
      masterBypass: false
    });

    // An unresolvable specifier must not throw out of process(): an exception
    // here permanently disables the AudioWorkletProcessor for the session.
    const output = processBlock(harness.processor, 0.25);
    assert.ok(output.every(channel => channel.every(sample => sample === 0.25)));
    assert.ok(harness.warnings.some(entry => entry.includes('Invalid channel specifier')));
  }
});

test('terminal shipped enable types keep a later-added WASM-only plugin at wasmUnavailable',
  async () => {
    const latestState = (harness, id) => {
      const latest = messagesOf(harness.posts, 'dspExecutionState')
        .map(entry => entry.message)
        .filter(message => message.pluginId === id)
        .at(-1);
      return latest ? { state: latest.state, reason: latest.reason } : null;
    };
    const addLater = async types => {
      const harness = await createWorkletHarness();
      await harness.send({
        type: 'registerProcessor',
        pluginType: 'MP3CodecSimulatorPlugin',
        processor: 'return data;'
      });
      // The module never loaded, so only the terminal enable-types message arrives.
      await harness.send({ type: 'dspEnableTypes', types });
      // The MP3 plugin is added afterwards; no further dspEnableTypes is sent.
      await harness.send({
        type: 'updatePlugins',
        plugins: [mp3WasmPluginConfig({ id: 11 })],
        masterBypass: false
      });
      return latestState(harness, 11);
    };

    // Snapshotting the pipeline at failure time (the defect) leaves MP3 out of the
    // allow-list and misreports the cause as a rollout setting.
    assert.deepEqual(await addLater(['RoomEqPlugin']), {
      state: 'bypassed', reason: 'rolloutDisabled'
    });
    // The shipped allow-list reports the real cause.
    assert.deepEqual(await addLater([...SHIPPED_ENABLED_TYPES]), {
      state: 'bypassed', reason: 'wasmUnavailable'
    });
  });

test('worklet accepts 16-channel asset headers and rejects 17 without replacing the asset', async () => {
  const binding = createBinding({ capabilities: { abiVersion: 1, simd: false,
    kernels: [{ name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0, assetCapacity: 4096, kernelIndex: 0 }] } });
  const harness = await createWorkletHarness({ binding, outputChannels: 16 });
  await registerFallback(harness);
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig()] });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: { compiled: true } });
  for (const channels of [16, 17]) {
    const payload = new ArrayBuffer(32 + channels * 4);
    const header = new DataView(payload);
    [0x31415445, channels, 1, 96000, 1].forEach((value, index) => header.setUint32(index * 4, value, true));
    new Float32Array(payload, 32).fill(1);
    await harness.send({ type: 'setPluginAsset', pluginId: 7, slot: 0, formatTag: 1,
      headBlock: 0, rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 16,
      footprintBytes: payload.byteLength, payload });
  }
  assert.equal(binding.calls.filter(call => call[0] === 'instanceSetAsset').length, 1);
});

test('sixteen-channel hybrid routing reuses the preallocated buses and processing buffers', async () => {
  const harness = await createWorkletHarness({ outputChannels: 16 });
  await harness.send({ type: 'registerProcessor', pluginType: 'VolumePlugin', processor: `
    context.buffer = data.buffer;
    return data;
  ` });
  await harness.send({ type: 'updatePlugins', plugins: [
    pluginConfig({ id: 7, channel: 'A', inputBus: 0, outputBus: 1, wasmParams: undefined }),
    pluginConfig({ id: 8, channel: 'A', inputBus: 1, outputBus: 0, wasmParams: undefined })
  ] });
  const pool = harness.processor.bufferPool;
  for (let block = 0; block < 3; block++) {
    processBlock(harness.processor, 0.25, 16);
    assert.equal(harness.processor.busBuffers.get(0), pool.combined);
    assert.equal(harness.processor.busBuffers.get(1), pool.buses.get(1));
    assert.equal(harness.processor.pluginContexts.get(7).buffer, pool.allChannels.buffer);
    assert.equal(harness.processor.pluginContexts.get(8).buffer, pool.allChannels.buffer);
  }
});

test('real WASM Matrix preserves third-channel mixing across power resume and processing resets', async () => {
  const { plugin: matrix } = await createReferenceSession('MatrixPlugin', { params: { mx: '00021112' } });
  matrix.id = 7;
  matrix.channel = 'A';
  const temporal = analyzeTemporalCapabilities([matrix]);
  const packer = DSP_PARAM_PACKERS.get('MatrixPlugin');
  for (const artifact of ['effetune-dsp.wasm', 'effetune-dsp.simd.wasm']) {
    const binding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot, 'plugins/dsp', artifact)));
    const harness = await createWorkletHarness({ binding });
    const parameters = matrix.getParameters();
    const plugin = pluginConfig({
      type: 'MatrixPlugin',
      parameters,
      wasmParams: packer.pack(parameters),
      wasmParamBytes: packer.packBytes(parameters),
      wasmParamsHash: packer.hash
    });
    const render = channels => {
      const input = [new Float32Array(128).fill(0.25), new Float32Array(128).fill(0.125)];
      const output = Array.from({ length: channels }, () => new Float32Array(128));
      assert.equal(harness.processor.process([input], [output], {}), true);
      return output;
    };
    const checkRouting = output => {
      for (let channel = 0; channel < output.length; channel++) {
        const expected = [0.25, 0.125, 0.375][channel] ?? 0;
        assert.ok(output[channel].every(value => Math.abs(value - expected) < 1e-7),
          `${artifact}: channel ${channel + 1} must remain routed`);
      }
    };
    try {
      await harness.send({ type: 'registerProcessor', pluginType: plugin.type, processor: matrix.processorString });
      await harness.send({ type: 'updatePlugins', plugins: [plugin], masterBypass: false });
      await harness.send({ type: 'dspEnableTypes', types: [plugin.type] });
      await harness.send({ type: 'dspModule', module: {} });
      assert.equal(harness.processor.dspPipelineReady, true);
      checkRouting(render(2));
      await harness.send({ type: 'updateAudioConfig', outputChannels: 8 });
      checkRouting(render(8));
      await harness.send({
        type: 'configurePowerPolicy',
        enabled: true,
        workletGraphGeneration: 3,
        topologyRevision: 7,
        commandId: 1,
        silenceThresholdDb: -80,
        enabledPluginCount: 1,
        monitoringPreparationCapabilities: temporal.capabilities,
        temporalSkipEligible: temporal.temporalSkipEligible,
        monitoringFastWakeEligible: temporal.monitoringFastWakeEligible
      });
      await harness.send({
        type: 'setPowerProcessingState',
        state: 'monitoring',
        processingDirective: 'force-monitoring',
        workletGraphGeneration: 3,
        topologyRevision: 7,
        commandId: 2,
        skipEpoch: 1
      });
      render(8);
      await harness.send({
        type: 'prepareTemporalStateAndResume',
        origin: 'deliberate',
        ownerOperationId: 'matrix-resume',
        commandId: 2,
        resumeCommandId: 3,
        ackCommandId: 4,
        skipEpoch: 1,
        suspendedElapsedMs: 1000,
        elapsedContinuity: 'verified',
        resumeSampleRate: 48000,
        workletGraphGeneration: 3,
        topologyRevision: 7
      });
      const resumed = messagesOf(harness.posts, 'temporalStateResumed').at(-1).message;
      assert.equal(resumed.state, 'acknowledged');
      const afterResume = render(8);
      const nextBlock = render(8);
      // The reported workaround resends the unchanged routing with the enabled flag.
      await harness.send({ type: 'updatePlugin', plugin: { ...plugin, enabled: false } });
      render(8);
      await harness.send({ type: 'updatePlugin', plugin: { ...plugin, enabled: true } });
      checkRouting(render(8));
      checkRouting(afterResume);
      checkRouting(nextBlock);
      await harness.send({ type: 'resetProcessingState', requestId: 1 });
      assert.equal(messagesOf(harness.posts, 'processingStateReset').at(-1).message.ok, true);
      checkRouting(render(8));
    } finally {
      harness.processor.disableDspEngine();
    }
  }
});

test('variable render quanta preserve real WASM Volume and SBC processing without resetting state', async () => {
  const bytes = await fs.readFile(path.join(repoRoot, 'plugins/dsp/effetune-dsp.simd.wasm'));
  const meta = JSON.parse(await fs.readFile(path.join(repoRoot, 'plugins/dsp/effetune-dsp.meta.json')));
  const frames = 12288;
  const input = Array.from({ length: 2 }, (_, channel) => Float32Array.from(
    { length: frames }, (_, frame) => 0.25 * Math.sin(2 * Math.PI * (997 + channel * 73) * frame / 48000)
  ));
  const render = async (type, sizes, nativePipeline) => {
    const binding = await instantiateDspBinding(bytes);
    const calls = [];
    for (const name of ['prepare', 'pipelineProcess', 'instanceProcess']) {
      const original = binding[name].bind(binding);
      binding[name] = (...args) => {
        calls.push([name, ...args]);
        return original(...args);
      };
    }
    const harness = await createWorkletHarness({ binding, processorOptions: { maxFrameCount: 512 } });
    try {
      const hash = meta.kernels.find(kernel => kernel.name === type).hash;
      const plugin = type === 'VolumePlugin'
        ? pluginConfig({ parameters: { enabled: true, vl: -6 }, wasmParams: Float32Array.of(-6), wasmParamsHash: hash })
        : sbcWasmPluginConfig({
          parameters: { enabled: true, bp: 35, cm: 'Joint Stereo', bl: '16', og: -6, mx: 100, pl: 0 },
          wasmParams: Float32Array.of(35, 0, 3, -6, 100, 0), wasmParamsHash: hash
        });
      await harness.send({ type: 'registerProcessor', pluginType: type, processor: 'return data;' });
      await harness.send({ type: 'updatePlugins', plugins: [plugin], masterBypass: false });
      await harness.send({ type: 'dspEnableTypes', types: [type] });
      await harness.send({ type: 'dspModule', module: { compiled: true } });
      assert.equal(harness.processor.dspPipelineReady, true);
      harness.processor.dspPipelineReady = nativePipeline;
      const output = [new Float32Array(frames), new Float32Array(frames)];
      let block = 0;
      for (let offset = 0; offset < frames; block++) {
        const count = Math.min(sizes[block % sizes.length], frames - offset);
        const blockInput = input.map(channel => channel.subarray(offset, offset + count));
        const blockOutput = output.map(channel => channel.subarray(offset, offset + count));
        assert.equal(harness.processor.process([blockInput], [blockOutput], {}), true);
        offset += count;
      }
      assert.equal(calls.filter(call => call[0] === 'prepare').length, 1);
      assert.equal(calls.find(call => call[0] === 'prepare')[3], 512);
      assert.equal(calls.filter(call => call[0] === (nativePipeline ? 'pipelineProcess' : 'instanceProcess')).length, block);
      assert.equal(harness.processor.currentFrame, frames);
      assert.equal(messagesOf(harness.posts, 'dspExecutionState').at(-1).message.state, 'active');
      return output;
    } finally {
      harness.processor.disableDspEngine();
    }
  };
  for (const type of ['VolumePlugin', 'BluetoothSBCSimulatorPlugin']) {
    const reference = await render(type, [128], true);
    for (const nativePipeline of [true, false]) {
      const output = await render(type, [128, 192, 256, 512, 17, 129], nativePipeline);
      for (let channel = 0; channel < 2; channel++) {
        assert.deepEqual(output[channel], reference[channel], `${type}: block boundaries must preserve DSP state`);
        assert.ok(output[channel].every(Number.isFinite));
        if (type === 'VolumePlugin') {
          const gain = 10 ** (-6 / 20);
          assert.ok(output[channel].every((value, frame) => Math.abs(value - input[channel][frame] * gain) < 1e-7));
        } else {
          assert.ok(output[channel].some((value, frame) => Math.abs(value - input[channel][frame]) > 0.01),
            'an active WASM-only SBC must not silently bypass');
        }
      }
    }
  }
});

test('variable render quanta reuse JS routing storage and expose only the active samples', async () => {
  const allocations = [];
  class TrackedFloat32Array extends Float32Array {
    constructor(...args) {
      super(...args);
      if (typeof args[0] === 'number') allocations.push(args[0]);
    }
  }
  const harness = await createWorkletHarness({
    Float32Array: TrackedFloat32Array,
    outputChannels: 4,
    processorOptions: { maxFrameCount: 512 }
  });
  await harness.send({ type: 'registerProcessor', pluginType: 'VolumePlugin', processor: `
    context.buffer = data.buffer;
    context.length = data.length;
    for (let sample = 0; sample < data.length; sample++) data[sample] *= 0.5;
    return data;
  ` });
  await harness.send({ type: 'updatePlugins', plugins: [
    pluginConfig({ id: 7, channel: 'A', inputBus: 0, outputBus: 1, wasmParams: undefined }),
    pluginConfig({ id: 8, channel: '34', inputBus: 1, outputBus: 0, wasmParams: undefined }),
    pluginConfig({ id: 9, channel: 'L', inputBus: 1, outputBus: 0, wasmParams: undefined })
  ] });
  const pool = harness.processor.bufferPool;
  allocations.length = 0;
  for (const size of [128, 192, 256, 512, 17, 129, 512]) {
    const output = processBlock(harness.processor, 0.25, 4, size);
    assert.equal(harness.processor.busBuffers.get(0).buffer, pool.combined.buffer);
    assert.equal(harness.processor.busBuffers.get(1).buffer, pool.buses.get(1).buffer);
    for (const [id, key, channels] of [[7, 'allChannels', 4], [8, 'stereo', 2], [9, 'mono', 1]]) {
      const context = harness.processor.pluginContexts.get(id);
      assert.equal(context.buffer, pool[key].buffer);
      assert.equal(context.length, channels * size);
    }
    assert.ok(output.every(channel => channel.every(Number.isFinite)));
  }
  assert.deepEqual(allocations, [], 'render callbacks must not allocate audio backing arrays');
});

test('power EWMA keeps its two-second response across variable render quanta', async () => {
  for (const sizes of [[128], [192], [256], [512], [128, 192, 256, 512, 17, 129]]) {
    const { processor } = await createWorkletHarness({ processorOptions: { maxFrameCount: 512 } });
    let block = 0;
    for (let frames = 0; frames < 48000;) {
      const count = Math.min(sizes[block++ % sizes.length], 48000 - frames);
      frames += count;
      processor.currentFrame = frames;
      processor._finishPowerRender(0.25, 0.125, count);
    }
    assert.ok(Math.abs(processor.powerPolicy.inputPowerEwma - 0.25 * (1 - Math.exp(-0.5))) < 1e-12);
    assert.ok(Math.abs(processor.powerPolicy.outputPowerEwma - 0.125 * (1 - Math.exp(-0.5))) < 1e-12);
  }
});


test('visual telemetry end frames use the context clock across processing resets', async () => {
  const harness = await createWorkletHarness({ bindingOptions: { telemetryBytes: [32, 32] } });
  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
  await harness.send({ type: 'dspModule', module: {} });
  harness.setContextFrame(96000);
  harness.processor.pumpDspTelemetry(128);
  assert.equal(messagesOf(harness.posts, 'dspTelemetry').at(-1).message.endFrame, 96128);
  await harness.send({ type: 'reset' });
  harness.setContextFrame(97024);
  harness.processor.pumpDspTelemetry(128);
  assert.equal(messagesOf(harness.posts, 'dspTelemetry').at(-1).message.endFrame, 97152);
  await harness.send({ type: 'setVisualSync', enabled: true });
  assert.equal(harness.processor.visualSyncEnabled, true);
  await harness.send({ type: 'setVisualSync', enabled: false });
  assert.equal(harness.processor.visualSyncEnabled, false);
});


test('visual sync preserves JS measurement capture frames through throttling and tags HQ packets', async () => {
  const h = await createWorkletHarness();
  await h.send({ type: 'registerProcessor', pluginType: 'VolumePlugin',
    processor: 'data.measurements = { value: 42 }; return data;' });
  await h.send({ type: 'updatePlugins', plugins: [pluginConfig()], masterBypass: false });
  for (const enabled of [false, true]) {
    await h.send({ type: 'setVisualSync', enabled });
    h.processor.lastMessageTime = -1000;
    h.setContextFrame(48000);
    processBlock(h.processor);
    const type = enabled ? 'processBufferSynced' : 'processBuffer';
    const message = messagesOf(h.posts, type).at(-1).message;
    assert.equal(message.endFrame, 48128);
    assert.equal(message.measurements.value, 42);
    h.setContextFrame(48128);
    processBlock(h.processor);
    assert.equal(h.processor.messageQueue.get(7).endFrame, 48256);
    h.processor.lastMessageTime = -1000;
    h.setContextFrame(50000);
    processBlock(h.processor);
    assert.equal(messagesOf(h.posts, type).at(-2).message.endFrame, 48256);
  }
  await h.send({ type: 'registerProcessor', pluginType: 'VolumePlugin', processor: `
    context.multiresFrame = { frameType: 4, payload: new DataView(new ArrayBuffer(32)), bytes: new Uint8Array(32) };
    context.multiresSpectrum = { release() {} };
    data.measurements = { hqFrame: true }; return data;
  ` });
  const bytes = new Uint8Array(48);
  h.processor.hqPacketPool = [{ bytes, header: new DataView(bytes.buffer) }];
  h.setContextFrame(96000);
  processBlock(h.processor);
  assert.equal(messagesOf(h.posts, 'dspTelemetry').at(-1).message.endFrame, 96128);
});

test('visual sync tap distances follow serial latency and disabled sections', async () => {
  const h = await createWorkletHarness();
  h.processor.plugins = [pluginConfig({ id: 1 }), pluginConfig({ id: 2 }),
    pluginConfig({ id: 3, enabled: false }),
    pluginConfig({ id: 4, type: 'SectionPlugin', enabled: false }), pluginConfig({ id: 5 })];
  h.processor.updateNetworkRoute();
  h.processor.rebuildDspLatencyPlan(new Map([[1, 64], [2, 128], [3, 999], [5, 999]]));
  const message = messagesOf(h.posts, 'dspLatency').at(-1).message;
  assert.equal(message.samples, 192);
  assert.deepEqual(JSON.parse(JSON.stringify(message.taps)), {
    1: { input: 192, output: 128, execution: 'js', instanceId: 0 },
    2: { input: 128, output: 0, execution: 'js', instanceId: 0 }
  });
  h.processor.masterBypass = true;
  h.processor.rebuildDspLatencyPlan(new Map());
  assert.deepEqual(Object.keys(messagesOf(h.posts, 'dspLatency').at(-1).message.taps), []);
});


test('latency telemetry identifies recreated WASM analyzers even when their delays are unchanged', async () => {
  const h = await createWorkletHarness();
  h.processor.plugins = [pluginConfig({ id: 7 })];
  h.processor.updateNetworkRoute();
  h.processor.dspLive = true;
  h.processor.wasmInstances.set(7, { id: 100, ready: true });
  h.processor.rebuildDspLatencyPlan(new Map([[7, 0]]));
  assert.equal(messagesOf(h.posts, 'dspLatency').at(-1).message.taps[7].instanceId, 100);
  const count = messagesOf(h.posts, 'dspLatency').length;
  h.processor.wasmInstances.set(7, { id: 200, ready: true });
  h.processor.rebuildDspLatencyPlan(new Map([[7, 0]]));
  assert.equal(messagesOf(h.posts, 'dspLatency').length, count + 1);
  assert.equal(messagesOf(h.posts, 'dspLatency').at(-1).message.taps[7].instanceId, 200);
});


test('Chroma Spiral JS fallback prepares a spectrum HQ analyzer and packet pool', async () => {
  const harness = await createWorkletHarness({ multiresSpectrum: true });
  await harness.send({ type: 'updatePlugins', plugins: [pluginConfig({
    id: 208, type: 'ChromaSpiralPlugin', wasmParams: undefined
  })], masterBypass: false });
  const context = harness.processor.pluginContexts.get(208);
  assert.equal(context.multiresSpectrum.type, 4);
  assert.equal(context.multiresSpectrum.count, 2048);
  assert.ok(harness.processor.hqPacketPool.length > 0);
});

// --- Output gate around discontinuous pipeline changes ---

// Fake binding whose instances report the latency stacked with their
// parameters (wasmParams = [gain, latency]) and apply them immediately.
function createParameterLatencyBinding(options = {}) {
  const params = new Map();
  const binding = createBinding({
    ...options,
    instanceLatency: id => params.get(id)?.[1] ?? 0,
    instanceProcessImpl(id, view, channels, frames) {
      const gain = params.get(id)?.[0] ?? 1;
      for (let index = 0; index < channels * frames; index++) view[index] *= gain;
    }
  });
  const setParams = binding.instanceSetParams;
  binding.instanceSetParams = (id, values, hash) => {
    params.set(id, [...values]);
    return setParams(id, values, hash);
  };
  return binding;
}

function latencyPlugin(overrides = {}) {
  return pluginConfig({ wasmParams: Float32Array.of(1, 0), ...overrides });
}

async function createGatedWasmHarness(plugins, harnessOptions = {}) {
  const binding = harnessOptions.binding ?? createParameterLatencyBinding();
  const harness = await createWorkletHarness({ gate: true, binding, ...harnessOptions });
  await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
  await harness.send({ type: 'dspEnableTypes', types: [...new Set(plugins.map(plugin => plugin.type))] });
  await harness.send({ type: 'dspModule', module: {} });
  return harness;
}

// A 1 kHz sine at 0.5 amplitude steps at most 0.066 per sample; a gate ramp
// adds 1/480 per sample, so any step above this is a discontinuity.
const CONTINUOUS_STEP = 0.2;

function createSineSource() {
  let phase = 0;
  let last = null;
  let maxStep = 0;
  const step = 2 * Math.PI * 1000 / 48000;
  return {
    process(processor, channelCount = 2, frameCount = 128) {
      const input = Array.from({ length: channelCount }, () => new Float32Array(frameCount));
      for (let frame = 0; frame < frameCount; frame++) {
        const sample = Math.sin(phase) * 0.5;
        phase += step;
        for (const channel of input) channel[frame] = sample;
      }
      const output = Array.from({ length: channelCount }, () => new Float32Array(frameCount));
      assert.equal(processor.process([input], [output], {}), true);
      for (const sample of output[0]) {
        if (last !== null) {
          const delta = sample > last ? sample - last : last - sample;
          if (delta > maxStep) maxStep = delta;
        }
        last = sample;
      }
      return output;
    },
    get maxStep() { return maxStep; },
    resetMaxStep() { maxStep = 0; }
  };
}

function runUntilOpen(processor, source, limit = 64) {
  for (let block = 0; block < limit; block++) {
    if (processor.transition.phase === 'open') return block;
    source.process(processor);
  }
  assert.fail(`gate did not open: ${processor.transition.phase}`);
}

function setParamsCalls(binding) {
  return binding.calls.filter(call => call[0] === 'instanceSetParams').map(call => call[2]);
}

test('P1: add, remove and reorder keep unrelated compensation lines and the output line', async () => {
  for (const routing of ['merge', 'output']) {
    const harness = await createWorkletHarness();
    await registerIdentityFallback(harness);
    await registerFrequencyShifterFallback(harness);
    const delayed = frequencyShifterPluginConfig({ id: 7, channel: routing === 'merge' ? 'A' : 'L',
      outputBus: routing === 'merge' ? 1 : 0 });
    const plugins = routing === 'merge'
      ? [delayed, pluginConfig({ id: 8, outputBus: 1 }), pluginConfig({ id: 9, inputBus: 1 })]
      : [delayed];
    await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
    const line = plan => routing === 'merge' ? plan.nodeActions.get(8).delayLine : plan.outputDelayLine;
    const original = line(harness.processor.dspLatencyPlan);
    assert.ok(original);
    const added = pluginConfig({ id: 10, channel: 'L' });
    await harness.send({ type: 'addPlugin', plugin: added });
    assert.equal(harness.processor.plugins.at(-1).id, 10);
    assert.equal(line(harness.processor.dspLatencyPlan), original, routing);
    await harness.send({ type: 'reorderPlugin', fromIndex: plugins.length, toIndex: 0 });
    assert.equal(harness.processor.plugins[0].id, 10);
    assert.equal(line(harness.processor.dspLatencyPlan), original, routing);
    await harness.send({ type: 'removePlugin', pluginId: 10 });
    assert.equal(harness.processor.plugins.length, plugins.length);
    assert.equal(line(harness.processor.dspLatencyPlan), original, routing);
  }
});

test('gate: a parameter-only update keeps the gate open and the output continuous', async () => {
  const plugin = latencyPlugin({ wasmParams: Float32Array.of(1, 64) });
  const harness = await createGatedWasmHarness([plugin]);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  source.resetMaxStep();
  for (let gain = 1.01; gain < 1.05; gain += 0.01) {
    await harness.send({ type: 'updatePlugin',
      plugin: { ...plugin, wasmParams: Float32Array.of(gain, 64) } });
    assert.equal(harness.processor.transition.phase, 'open');
    source.process(harness.processor);
  }
  assert.ok(source.maxStep < CONTINUOUS_STEP, `max step ${source.maxStep}`);
  assert.equal(setParamsCalls(harness.binding).at(-1)[0], Math.fround(1.04));
});

test('gate: a latency-changing parameter closes the gate and re-stacks the old parameters', async () => {
  const plugin = latencyPlugin({ wasmParams: Float32Array.of(2, 64) });
  const harness = await createGatedWasmHarness([plugin]);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  const before = setParamsCalls(harness.binding).length;

  await harness.send({ type: 'updatePlugin', plugin: { ...plugin, wasmParams: Float32Array.of(2, 200) } });
  assert.equal(harness.processor.transition.phase, 'closing');
  assert.deepEqual(setParamsCalls(harness.binding).slice(before), [[2, 200], [2, 64]]);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 64);

  // Closing renders the old parameters at a falling gain.
  source.process(harness.processor);
  assert.equal(harness.processor.transition.phase, 'closing');
  assert.equal(harness.processor.plugins[0].wasmParams[1], 64);
  assert.ok(harness.processor.transition.gain < 1);
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  assert.equal(harness.processor.transition.phase, 'settling');
  assert.equal(harness.processor.transition.gain, 0);
  assert.deepEqual(setParamsCalls(harness.binding).at(-1), [2, 200]);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 200);
  assert.equal(messagesOf(harness.posts, 'dspLatency').at(-1).message.samples, 200);

  runUntilOpen(harness.processor, source);
  assert.ok(source.maxStep < CONTINUOUS_STEP, `max step ${source.maxStep}`);
});

test('gate: removing a latency plugin applies at the gain-0 block end and primes before opening', async () => {
  const plugins = [
    latencyPlugin({ id: 7, wasmParams: Float32Array.of(1, 100) }),
    latencyPlugin({ id: 8, wasmParams: Float32Array.of(1, 100) })
  ];
  const harness = await createGatedWasmHarness(plugins);
  await harness.send({ type: 'setOutputDelay', requestId: 1, samples: 40 });
  assert.equal(messagesOf(harness.posts, 'outputDelaySet').length, 1);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 200);

  await harness.send({ type: 'removePlugin', pluginId: 8 });
  for (let block = 0; block < 3; block++) {
    processBlock(harness.processor);
    assert.equal(harness.processor.transition.phase, 'closing');
    assert.equal(harness.processor.plugins.length, 2);
  }
  // The gain reaches 0 in the 4th block (480 samples); the queue is applied at its end.
  const commitFrame = harness.processor.currentFrame + 128;
  processBlock(harness.processor);
  assert.equal(harness.processor.transition.phase, 'settling');
  assert.equal(harness.processor.transition.commitFrame, commitFrame);
  assert.equal(harness.processor.plugins.length, 1);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 100);

  // Silence for totalSamples + outputDelaySamples = 140 frames, then the ramp.
  const primed = processBlock(harness.processor);
  assert.ok(primed[0].every(sample => sample === 0));
  assert.equal(harness.processor.transition.phase, 'settling');
  const opening = processBlock(harness.processor);
  assert.equal(harness.processor.transition.phase, 'opening');
  assert.ok(opening[0].subarray(0, 12).every(sample => sample === 0));
  assert.equal(opening[0][12], Math.fround(1 / 480));
  assert.equal(opening[0][13], Math.fround(2 / 480));
});

test('gate: an output delay change while open answers outputDelaySet when the queue commits', async () => {
  const harness = await createGatedWasmHarness([latencyPlugin()]);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  await harness.send({ type: 'setOutputDelay', requestId: 2, samples: 40 });
  assert.equal(harness.processor.transition.phase, 'closing');
  assert.equal(messagesOf(harness.posts, 'outputDelaySet').length, 0);
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  assert.equal(harness.processor.transition.phase, 'settling');
  assert.deepEqual({ ...messagesOf(harness.posts, 'outputDelaySet').at(-1).message }, {
    type: 'outputDelaySet', requestId: 2, samples: 40
  });
  assert.equal(harness.processor.outputDelaySamples, 40);
});

test('gate: a request queued behind a closing gate is answered when the queue commits', async () => {
  const harness = await createGatedWasmHarness([latencyPlugin()]);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  await harness.send({ type: 'setOutputDelay', requestId: 2, samples: 40 });
  assert.equal(harness.processor.transition.phase, 'closing');
  await harness.send({ type: 'sfzGetPreparationContext', requestId: 3, pluginId: 7 });
  assert.equal(messagesOf(harness.posts, 'sfzPreparationContext').length, 0);
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  assert.equal(messagesOf(harness.posts, 'sfzPreparationContext').at(-1)?.message.requestId, 3);
});

test('gate: in-process latency drift is adopted immediately in series and gated across compensation lines', async () => {
  let latency = 114;
  const binding = createBinding({ instanceLatency: id => id === 100 ? latency : 0, instanceProcessImpl() {} });
  const serial = await createGatedWasmHarness([pluginConfig({ id: 7 })], { binding });
  const source = createSineSource();
  runUntilOpen(serial.processor, source);
  assert.equal(serial.processor.dspLatencyPlan.totalSamples, 114);
  latency = 200;
  source.process(serial.processor);
  assert.equal(serial.processor.transition.phase, 'open');
  assert.equal(serial.processor.dspLatencyPlan.totalSamples, 200);
  assert.equal(messagesOf(serial.posts, 'dspLatency').at(-1).message.samples, 200);

  latency = 114;
  const parallelBinding = createBinding({ instanceLatency: id => id === 100 ? latency : 0, instanceProcessImpl() {} });
  const parallel = await createGatedWasmHarness([
    pluginConfig({ id: 7, outputBus: 1 }), pluginConfig({ id: 8, outputBus: 1 }), pluginConfig({ id: 9, inputBus: 1 })
  ], { binding: parallelBinding });
  runUntilOpen(parallel.processor, source);
  const previous = parallel.processor.dspLatencyPlan.nodeActions.get(8);
  assert.deepEqual([...previous.delays], [114, 114]);
  latency = 200;
  source.process(parallel.processor);
  assert.equal(parallel.processor.transition.phase, 'closing');
  assert.equal(parallel.processor.dspLatencyPlan.nodeActions.get(8), previous);
  while (parallel.processor.transition.phase === 'closing') source.process(parallel.processor);
  assert.equal(parallel.processor.transition.phase, 'settling');
  assert.deepEqual([...parallel.processor.dspLatencyPlan.nodeActions.get(8).delays], [200, 200]);
  runUntilOpen(parallel.processor, source);
});

test('gate: settling re-primes only for discontinuous changes and fades in once', async () => {
  const plugin = latencyPlugin({ wasmParams: Float32Array.of(1, 100) });
  const harness = await createGatedWasmHarness([plugin]);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  await harness.send({ type: 'updatePlugin', plugin: { ...plugin, wasmParams: Float32Array.of(1, 200) } });
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  assert.equal(harness.processor.transition.phase, 'settling');
  const commitFrame = harness.processor.transition.commitFrame;

  await harness.send({ type: 'updatePlugin', plugin: { ...plugin, wasmParams: Float32Array.of(1.5, 200) } });
  assert.equal(harness.processor.transition.phase, 'settling');
  assert.equal(harness.processor.transition.commitFrame, commitFrame);
  assert.equal(setParamsCalls(harness.binding).at(-1)[0], 1.5);
  source.process(harness.processor);
  assert.equal(harness.processor.transition.phase, 'settling');
  await harness.send({ type: 'updatePlugin', plugin: { ...plugin, wasmParams: Float32Array.of(1.5, 300) } });
  assert.equal(harness.processor.transition.phase, 'settling');
  assert.equal(harness.processor.transition.commitFrame, harness.processor.currentFrame);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 300);

  let openings = 0;
  for (let block = 0; block < 64 && harness.processor.transition.phase !== 'open'; block++) {
    const wasOpening = harness.processor.transition.phase === 'opening';
    source.process(harness.processor);
    if (!wasOpening && harness.processor.transition.phase === 'opening') openings++;
  }
  assert.equal(harness.processor.transition.phase, 'open');
  assert.equal(openings, 1);
  assert.ok(source.maxStep < CONTINUOUS_STEP, `max step ${source.maxStep}`);
});

test('gate: messages arriving while closing are applied in order at gain 0', async () => {
  const harness = await createGatedWasmHarness([latencyPlugin({ id: 7, wasmParams: Float32Array.of(1, 100) })]);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  const applied = [];
  const apply = harness.processor.applyPortMessage.bind(harness.processor);
  harness.processor.applyPortMessage = data => { applied.push(data.type); return apply(data); };

  await harness.send({ type: 'removePlugin', pluginId: 7 });
  await harness.send({ type: 'addPlugin', plugin: latencyPlugin({ id: 8 }) });
  await harness.send({ type: 'setPluginAsset', pluginId: 8, slot: 0, payload: assetPayload() });
  await harness.send({ type: 'configurePowerPolicy', enabled: false, workletGraphGeneration: 0, topologyRevision: 0 });
  assert.equal(harness.processor.transition.phase, 'closing');
  assert.deepEqual(applied, []);
  assert.equal(harness.processor.transition.queue.length, 4);
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  assert.deepEqual(applied, ['removePlugin', 'addPlugin', 'setPluginAsset', 'configurePowerPolicy']);
  assert.deepEqual(harness.processor.plugins.map(plugin => plugin.id), [8]);
});

test('gate: a processing-state reset commits queued changes and opens the gate', async () => {
  const harness = await createGatedWasmHarness([latencyPlugin({ id: 7, wasmParams: Float32Array.of(1, 100) })]);
  assert.equal(harness.processor.transition.phase, 'settling');
  await harness.send({ type: 'resetProcessingState', requestId: 1 });
  assert.equal(harness.processor.transition.phase, 'open');
  assert.equal(processBlock(harness.processor)[0][100], 1);

  await harness.send({ type: 'removePlugin', pluginId: 7 });
  assert.equal(harness.processor.transition.phase, 'closing');
  await harness.send({ type: 'resetProcessingState', requestId: 2 });
  assert.equal(harness.processor.transition.phase, 'open');
  assert.equal(harness.processor.transition.gain, 1);
  assert.equal(harness.processor.transition.queue.length, 0);
  assert.equal(harness.processor.plugins.length, 0);
  assert.deepEqual(messagesOf(harness.posts, 'processingStateReset').map(post => post.message.ok), [true, true]);
});

test('gate: non-executing blocks apply immediately, drain the queue, and startup rises from 0', async () => {
  const plugin = latencyPlugin({ id: 7, wasmParams: Float32Array.of(1, 100) });
  const harness = await createGatedWasmHarness([plugin]);
  assert.equal(harness.processor.transition.phase, 'settling');
  // Startup primes the 100-sample plan first, then ramps from 0.
  const first = processBlock(harness.processor);
  assert.equal(harness.processor.transition.phase, 'opening');
  assert.ok(first[0].subarray(0, 100).every(sample => sample === 0));
  assert.equal(first[0][100], Math.fround(1 / 480));
  assert.equal(first[0][101], Math.fround(2 / 480));
  const source = createSineSource();
  runUntilOpen(harness.processor, source);

  // Full processing keeps cycling the gate even when the input is silent.
  processBlock(harness.processor, 0);
  await harness.send({ type: 'updatePlugin', plugin: { ...plugin, wasmParams: Float32Array.of(1, 200) } });
  assert.equal(harness.processor.transition.phase, 'closing');
  // A non-executing block drains the queue right away.
  const silence = Array.from({ length: 2 }, () => new Float32Array(128));
  assert.equal(harness.processor.process([[]], [silence], {}), true);
  assert.equal(harness.processor.transition.phase, 'settling');
  assert.equal(harness.processor.transition.gain, 0);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 200);
  while (harness.processor.transition.phase === 'settling') source.process(harness.processor);
  assert.ok(harness.processor.transition.gain <= 128 / 480, `opening gain ${harness.processor.transition.gain}`);
  runUntilOpen(harness.processor, source);

  // After a non-executing block, a discontinuous change applies with the gate open.
  assert.equal(harness.processor.process([[]], [silence], {}), true);
  await harness.send({ type: 'updatePlugin', plugin: { ...plugin, wasmParams: Float32Array.of(1, 300) } });
  assert.equal(harness.processor.transition.phase, 'open');
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 300);

  // Master bypass with the power policy off is an ordinary gate cycle.
  source.process(harness.processor);
  await harness.send({ type: 'updatePlugins', plugins: [plugin], masterBypass: true });
  assert.equal(harness.processor.transition.phase, 'closing');
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  assert.equal(harness.processor.masterBypass, true);
  runUntilOpen(harness.processor, source);
  await harness.send({ type: 'updatePlugins', plugins: [plugin], masterBypass: false });
  assert.equal(harness.processor.transition.phase, 'closing');
});

test('gate: gate flag, dspEnableTypes membership and FIR Crossover inserts decide a cycle', async () => {
  const plugins = [pluginConfig({ id: 7 })];
  const harness = await createGatedWasmHarness(plugins);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
  assert.equal(harness.processor.transition.phase, 'open');
  await harness.send({ type: 'updatePlugins', plugins, masterBypass: false, gate: true });
  assert.equal(harness.processor.transition.phase, 'closing');
  while (harness.processor.transition.phase !== 'open') source.process(harness.processor);

  await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin', 'OtherPlugin'] });
  assert.equal(harness.processor.transition.phase, 'open');
  await harness.send({ type: 'dspEnableTypes', types: [] });
  assert.equal(harness.processor.transition.phase, 'closing');
  assert.equal(harness.processor.wasmInstances.has(7), true);
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  assert.equal(harness.processor.wasmInstances.has(7), false);

  for (const [outputChannels, expected] of [[4, 'closing'], [2, 'open']]) {
    const fir = await createWorkletHarness({ gate: true, outputChannels,
      bindingOptions: { assetState: 0 } });
    await fir.send({ type: 'updatePlugins', plugins: [], masterBypass: false });
    while (fir.processor.transition.phase !== 'open') processBlock(fir.processor, 1, outputChannels);
    await fir.send({ type: 'addPlugin', plugin: pluginConfig({ id: 8, type: 'IRReverbPlugin', wasmParams: undefined }) });
    assert.equal(fir.processor.transition.phase, 'open');
    await fir.send({ type: 'addPlugin', plugin: pluginConfig({ id: 9, type: 'FIRCrossoverPlugin', wasmParams: undefined }) });
    assert.equal(fir.processor.transition.phase, expected, `${outputChannels} channels`);
  }
});

test('gate: a new instance with latency cycles the gate even when the plan is unchanged', async () => {
  for (const [latency, expected] of [[64, 'closing'], [0, 'open']]) {
    const harness = await createGatedWasmHarness([latencyPlugin({ id: 7, wasmParams: Float32Array.of(1, latency) })]);
    const source = createSineSource();
    runUntilOpen(harness.processor, source);
    source.resetMaxStep();
    await harness.send({ type: 'updatePlugins', masterBypass: false,
      plugins: [latencyPlugin({ id: 17, wasmParams: Float32Array.of(1, latency) })] });
    assert.equal(harness.processor.transition.phase, expected, `WASM latency ${latency}`);
    runUntilOpen(harness.processor, source);
    assert.deepEqual(harness.processor.plugins.map(plugin => plugin.id), [17]);
    assert.equal(harness.processor.dspLatencyPlan.totalSamples, latency);
    assert.ok(source.maxStep < CONTINUOUS_STEP, `max step ${source.maxStep}`);
  }

  const js = await createWorkletHarness({ gate: true });
  await registerFrequencyShifterFallback(js);
  await js.send({ type: 'updatePlugins', plugins: [frequencyShifterPluginConfig({ id: 7 })], masterBypass: false });
  const source = createSineSource();
  runUntilOpen(js.processor, source);
  await js.send({ type: 'updatePlugins', plugins: [frequencyShifterPluginConfig({ id: 17 })], masterBypass: false });
  assert.equal(js.processor.transition.phase, 'closing');
});

test('gate: dspModule with executing WASM plugins disables the engine at gain 0', async () => {
  const harness = await createGatedWasmHarness([pluginConfig({ id: 7 })]);
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  assert.equal(harness.processor.wasmInstances.get(7)?.ready, true);
  const closes = () => harness.binding.calls.filter(call => call[0] === 'close').length;
  assert.equal(closes(), 0);
  await harness.send({ type: 'dspModule', module: {} });
  assert.equal(harness.processor.transition.phase, 'closing');
  assert.equal(closes(), 0);
  while (harness.processor.transition.phase === 'closing') source.process(harness.processor);
  await flushAsyncWork();
  assert.equal(closes(), 1);
  assert.equal(harness.processor.dspLive, true);

  const idle = await createWorkletHarness({ gate: true });
  await idle.send({ type: 'updatePlugins', plugins: [pluginConfig({ id: 7 })], masterBypass: false });
  while (idle.processor.transition.phase !== 'open') processBlock(idle.processor);
  await idle.send({ type: 'dspModule', module: {} });
  assert.equal(idle.processor.transition.phase, 'open');
});

// Instance 8 stands in for IR Reverb: no latency until its asset is staged,
// then PREPARING until `ready` is set, and 128 samples of latency.
async function createAssetInsertHarness() {
  const control = { ready: false };
  const staged = new Set();
  const binding = createBinding({
    capabilities: { abiVersion: 1, simd: false, kernels: [{
      name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0, assetCapacity: 4096, kernelIndex: 0
    }] },
    instanceLatency: id => staged.has(id) ? 128 : 0,
    assetState: id => !staged.has(id) ? 0 : (control.ready ? 3 : 2),
    instanceProcessImpl() {}
  });
  const setAsset = binding.instanceSetAsset;
  binding.instanceSetAsset = (id, ...rest) => { staged.add(id); return setAsset(id, ...rest); };
  const harness = await createGatedWasmHarness([pluginConfig({ id: 7 })], { binding });
  const source = createSineSource();
  runUntilOpen(harness.processor, source);
  const cycles = { closings: 0, openings: 0 };
  const run = blocks => {
    for (let block = 0; block < blocks; block++) {
      const before = harness.processor.transition.phase;
      source.process(harness.processor);
      const after = harness.processor.transition.phase;
      if (before !== after && after === 'opening') cycles.openings++;
    }
  };
  const send = async data => {
    const before = harness.processor.transition.phase;
    await harness.send(data);
    if (before !== 'closing' && harness.processor.transition.phase === 'closing') cycles.closings++;
  };
  const insert = pluginConfig({ id: 8, assetPending: true });
  const stage = { type: 'setPluginAsset', pluginId: 8, slot: 0, formatTag: 1, headBlock: 128,
    rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2, footprintBytes: 36,
    payload: assetPayload() };
  return { harness, control, cycles, run, send, insert, stage };
}

test('gate: a pending asset insert holds settling through staging, latency and output delay', async () => {
  const { harness, control, cycles, run, send, insert, stage } = await createAssetInsertHarness();
  await send({ type: 'updatePlugins', plugins: [pluginConfig({ id: 7 }), insert], masterBypass: false, gate: true });
  run(300);
  assert.equal(harness.processor.transition.phase, 'settling');
  await send(stage);
  await send({ type: 'updatePlugin', plugin: { ...insert, assetPending: false } });
  run(20);
  assert.equal(harness.processor.transition.phase, 'settling');
  control.ready = true;
  run(1);
  assert.equal(harness.processor.dspLatencyPlan.totalSamples, 128);
  assert.equal(messagesOf(harness.posts, 'dspLatency').at(-1).message.samples, 128);
  assert.equal(harness.processor.transition.phase, 'settling');
  await send({ type: 'setOutputDelay', requestId: 1, samples: 40 });
  run(8);
  assert.equal(harness.processor.transition.phase, 'open');
  assert.deepEqual(cycles, { closings: 1, openings: 1 });
});

test('gate: an asset insert that never settles opens at the hold cap', async () => {
  const { harness, cycles, run, send, insert } = await createAssetInsertHarness();
  await send({ type: 'updatePlugins', plugins: [pluginConfig({ id: 7 }), insert], masterBypass: false });
  run(1120);
  assert.equal(harness.processor.transition.phase, 'settling');
  run(16);
  assert.equal(harness.processor.transition.phase, 'open');
  assert.deepEqual(cycles, { closings: 1, openings: 1 });
});

test('gate: awaitOutputReady answers only once the startup publication plays at full level', async () => {
  const { harness, control, run, send, insert, stage } = await createAssetInsertHarness();
  const transition = harness.processor.transition;
  const answers = () => messagesOf(harness.posts, 'outputReady').map(post => ({ ...post.message }));
  // The startup DSP publication reaches a worklet whose gate already opened.
  await send({ type: 'updatePlugins', plugins: [pluginConfig({ id: 7 }), insert], masterBypass: false, gate: true });
  await send({ type: 'awaitOutputReady', requestId: 5 });
  assert.equal(transition.phase, 'closing');
  while (transition.phase === 'closing') {
    run(1);
    assert.deepEqual(answers(), []);
  }
  run(20);
  assert.equal(transition.phase, 'settling');
  assert.deepEqual([...transition.assetHolds], [8]);
  assert.deepEqual(answers(), []);
  await send(stage);
  await send({ type: 'updatePlugin', plugin: { ...insert, assetPending: false } });
  control.ready = true;
  while (transition.phase !== 'open') {
    assert.deepEqual(answers(), []);
    run(1);
  }
  assert.deepEqual(answers(), [{ type: 'outputReady', requestId: 5 }]);

  // An already open gate answers in the next quantum.
  await send({ type: 'awaitOutputReady', requestId: 6 });
  assert.equal(answers().length, 1);
  run(1);
  assert.deepEqual(answers().at(-1), { type: 'outputReady', requestId: 6 });
});

test('gate: the startup JS-to-WASM publication holds outputReady until the restaged asset is active', async () => {
  for (const channel of ['L', 'A']) {
    const control = { ready: false };
    const staged = new Set();
    const binding = createBinding({
      capabilities: { abiVersion: 1, simd: false, kernels: [{
        name: 'VolumePlugin', hash: 0x1234, byteCapacity: 0, assetCapacity: 4096, kernelIndex: 0
      }] },
      instanceLatency: id => staged.has(id) && control.ready ? 128 : 0,
      assetState: id => !staged.has(id) ? 0 : (control.ready ? 3 : 2),
      instanceProcessImpl() {}
    });
    const setAsset = binding.instanceSetAsset;
    binding.instanceSetAsset = (id, ...rest) => { staged.add(id); return setAsset(id, ...rest); };
    const harness = await createWorkletHarness({ gate: true, binding });
    const processor = harness.processor;
    const transition = processor.transition;
    const source = createSineSource();
    const run = blocks => { for (let block = 0; block < blocks; block++) source.process(processor); };
    const answered = () => messagesOf(harness.posts, 'outputReady').length !== 0;
    const plugins = [pluginConfig({ id: 7 }), pluginConfig({ id: 8, channel })];
    // A running context opens the gate before the JS publication arrives;
    // the same ids are published again once the DSP module is ready.
    run(4);
    await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
    await harness.send({ type: 'setPluginAsset', pluginId: 8, slot: 0, formatTag: 1, headBlock: 128,
      rateDivider: 1, pathCount: 0, inputCount: 0, processingChannels: 2, footprintBytes: 36,
      payload: assetPayload() });
    await harness.send({ type: 'dspModule', module: {} });
    run(20);
    assert.equal(transition.phase, 'open');
    await harness.send({ type: 'dspEnableTypes', types: ['VolumePlugin'] });
    await harness.send({ type: 'updatePlugins', plugins, masterBypass: false });
    await harness.send({ type: 'awaitOutputReady', requestId: 5 });
    run(200);
    assert.equal(transition.phase, 'settling', channel);
    assert.deepEqual([...transition.assetHolds], [8], channel);
    assert.equal(answered(), false, channel);
    control.ready = true;
    for (let blocks = 0; !answered(); blocks++) {
      assert.ok(blocks < 64, channel);
      run(1);
    }
    for (let block = 0; block < 64; block++) {
      run(1);
      assert.equal(transition.phase, 'open', channel);
    }
  }
});

test('gate: plugin and output delay changes during master bypass keep the gate open', async () => {
  const { harness, run, send, insert } = await createAssetInsertHarness();
  await send({ type: 'updatePlugins', plugins: [pluginConfig({ id: 7 })], masterBypass: true });
  run(16);
  assert.equal(harness.processor.transition.phase, 'open');
  await send({ type: 'updatePlugins', plugins: [pluginConfig({ id: 7 }), insert], masterBypass: true, gate: true });
  await send({ type: 'addPlugin', plugin: latencyPlugin({ id: 9, wasmParams: Float32Array.of(1, 64) }) });
  await send({ type: 'setOutputDelay', requestId: 1, samples: 40 });
  assert.equal(harness.processor.transition.phase, 'open');
  assert.equal(harness.processor.plugins.length, 3);
});

test('gate: candidate plans mark new compensation lines without allocating them', async () => {
  const harness = await createGatedWasmHarness([
    latencyPlugin({ id: 7, outputBus: 1, wasmParams: Float32Array.of(1, 64) }),
    latencyPlugin({ id: 8, outputBus: 1 }), latencyPlugin({ id: 9, inputBus: 1 })
  ]);
  const processor = harness.processor;
  const adopted = processor.dspLatencyPlan;
  assert.equal(typeof adopted.nodeActions.get(8).delayLine.reset, 'function');
  const candidate = processor.computeDspLatencyPlan(processor.plugins, processor.executionLatencySnapshot,
    processor.jsFallbackAdmissions, null, false);
  const line = candidate.nodeActions.get(8).delayLine;
  assert.ok(Object.isFrozen(line) && Object.keys(line).length === 0);
  assert.equal(processor.latencyPlansDiffer(adopted, candidate, true), true);
});

test('skipped Rhythm instances consume finite boundaries and restore fused worklet processing', async () => {
  for (const artifact of ['effetune-dsp.wasm', 'effetune-dsp.simd.wasm']) {
    for (const scenario of ['disabled', 'section-disabled', 'master-bypass', 'inactive-tap']) {
      const label = `${artifact} ${scenario}`;
      const wasm = await fs.readFile(path.join(repoRoot, 'plugins/dsp', artifact));
      const binding = await instantiateDspBinding(wasm);
      const h = await createWorkletHarness({ binding, sampleRate: 44100 });
      const rhythm = DSP_PARAM_PACKERS.get('RhythmAnalyzerPlugin');
      const volume = DSP_PARAM_PACKERS.get('VolumePlugin');
      const parameters = { enabled: true, mn: 40, mx: 240, ck: false, dm: 'drums' };
      const analyzer = pluginConfig({ type: 'RhythmAnalyzerPlugin', parameters,
        wasmParams: rhythm.pack(parameters), wasmParamsHash: rhythm.hash });
      const level = pluginConfig({ id: 8, parameters: { vl: 0 },
        wasmParams: volume.pack({ vl: 0 }), wasmParamsHash: volume.hash });
      const section = pluginConfig({ id: 9, type: 'SectionPlugin', enabled: false });
      const tapId = 0xf0000000;
      let fused = 0;
      let finished = 0;
      let frame = 0;
      const pipelineProcess = binding.pipelineProcess.bind(binding);
      binding.pipelineProcess = (...args) => { fused++; return pipelineProcess(...args); };
      const streamBoundary = binding.streamBoundaryInstance.bind(binding);
      binding.streamBoundaryInstance = (...args) => { finished++; return streamBoundary(...args); };
      const run = (empty = false) => {
        h.setContextFrame(frame);
        const block = Float32Array.from({ length: 128 }, (_, i) => Math.sin((frame + i) * .1) * .1);
        const output = [new Float32Array(128), new Float32Array(128)];
        h.processor.process([empty ? [] : [block, block]], [output], {});
        for (let i = 0; i < 128; i++) assert.ok(Math.abs(output[0][i] - (empty ? 0 : block[i])) < 1e-7, label);
        frame += 128;
      };
      try {
        await h.send({ type: 'updatePlugins', plugins: [level, analyzer], masterBypass: false });
        await h.send({ type: 'dspEnableTypes', types: ['VolumePlugin', 'RhythmAnalyzerPlugin'] });
        if (scenario === 'inactive-tap') {
          await h.send({ type: 'setVisualizerSources', sources: [{ tapId, type: 'RhythmAnalyzerPlugin',
            paramsHash: rhythm.hash, params: rhythm.pack(parameters), channel: null, gain: 1 }] });
          await h.send({ type: 'updatePlugins', plugins: [level], masterBypass: false });
        }
        await h.send({ type: 'dspModule', module: {} });
        run();
        assert.equal(fused, 1, label);
        const entry = scenario === 'inactive-tap'
          ? h.processor.visualizerInstances.get(tapId) : h.processor.wasmInstances.get(7);
        assert.ok(entry, label);
        if (scenario === 'inactive-tap') {
          h.processor.dspLatencyPlan.totalSamples = 128;
        } else {
          await h.send({ type: 'updatePlugins', masterBypass: scenario === 'master-bypass', plugins:
            scenario === 'section-disabled' ? [level, section, analyzer]
              : [level, { ...analyzer, enabled: scenario !== 'disabled' }] });
        }
        const empty = scenario === 'inactive-tap';
        for (let reservation = 0; reservation < 3; reservation++) {
          const endpoint = frame + 128;
          await h.send({ type: 'streamBoundary', endFrame: endpoint });
          run(empty);
          if (empty) {
            assert.equal(finished, reservation, 'input latency keeps the future tap boundary pending');
            run(true);
          }
          assert.equal(finished, reservation + 1, label);
          assert.equal(entry.lastStreamBoundaryFrame, endpoint, label);
          assert.equal(h.processor.streamBoundaries.length, 0, label);
          const before = fused;
          run(empty);
          if (!empty && scenario !== 'master-bypass') assert.equal(fused, before + 1, label);
        }
        if (empty) h.processor.dspLatencyPlan.totalSamples = 0;
        await h.send({ type: 'updatePlugins', plugins: empty ? [level] : [level, analyzer], masterBypass: false });
        const before = fused;
        run();
        run();
        assert.equal(fused, before + 2, `${label}: enabling restores normal fusion`);
        assert.equal(finished, 3, 'consumed endpoints never reset a later enabled generation');
        assert.equal(h.processor.dspPipelineReady, true, label);
      } finally { binding.close(); }
    }
  }
});

test('F0 Saturation splits each WASM instance at its delayed input boundary', async () => {
  const type = 'F0SaturationPlugin';
  const binding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot,
    'plugins/dsp/effetune-dsp.simd.wasm')));
  const h = await createWorkletHarness({ binding, sampleRate: 48000 });
  const packer = DSP_PARAM_PACKERS.get(type);
  const plugins = [1, 2].map(id => pluginConfig({ id, type, channel: null,
    wasmParams: packer.pack({ dr: 4, mx: 0 }), wasmParamsHash: packer.hash }));
  const processedUntil = new Map();
  const notifications = [];
  const runInstance = binding.instanceProcess.bind(binding);
  binding.instanceProcess = (id, ptr, channels, frames, time) => {
    processedUntil.set(id, Math.round(time * 48000) + frames);
    return runInstance(id, ptr, channels, frames, time);
  };
  const notify = binding.streamBoundaryInstance.bind(binding);
  binding.streamBoundaryInstance = id => {
    notifications.push([id, processedUntil.get(id)]);
    return notify(id);
  };
  try {
    await h.send({ type: 'updatePlugins', plugins, masterBypass: false });
    await h.send({ type: 'dspEnableTypes', types: [type] });
    await h.send({ type: 'dspModule', module: {} });
    const boundary = 128 + 19;
    const latency = 10526;
    await h.send({ type: 'streamBoundary', frame: boundary });
    const output = new Float32Array(170 * 128);
    for (let frame = 0; frame < output.length; frame += 128) {
      h.setContextFrame(frame);
      const input = new Float32Array(128);
      if (frame === 128) input.set([0.25, -0.5], boundary - frame - 1);
      const rendered = [output.subarray(frame, frame + 128), new Float32Array(128)];
      h.processor.process([[input, input]], [rendered], {});
    }
    const [first, second] = plugins.map(plugin => h.processor.wasmInstances.get(plugin.id).id);
    assert.deepEqual(notifications, [[first, boundary], [second, boundary + latency]]);
    assert.equal(h.processor.streamBoundaries.length, 0);
    const at = boundary + 2 * latency;
    assert.deepEqual([...output.slice(at - 1, at + 1)], [0.25, -0.5]);
  } finally { binding.close(); }
});

async function checkAutomaticKeyBoundary(type, parameters, expectedLatency, detuning = 0) {
  const sampleRate = 96000;
  const block = 128;
  const trackBoundary = 1024 * block;
  const frames = 2 * trackBoundary;
  const binding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot,
    'plugins/dsp/effetune-dsp.simd.wasm')));
  const h = await createWorkletHarness({ binding, sampleRate });
  const packer = DSP_PARAM_PACKERS.get(type);
  const configured = pluginConfig({ type, channel: null, parameters,
    wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash,
    executionCapabilities: { requiresWasm: true, supportedSampleRates: [96000],
      supportedChannelModes: ['mono', 'stereo-pair'] } });
  const renderTrack = (frame, notes) => notes.reduce((value, note, index) => {
    const phase = 2 * Math.PI * 440 * 2 ** ((note - 69) / 12 + detuning / 1200) * frame / sampleRate;
    return value + (0.07 + 0.02 * (index % 2)) * (Math.sin(phase) + 0.2 * Math.sin(phase * 2));
  }, 0);
  const dry = Float32Array.from({ length: frames }, (_, frame) => frame < trackBoundary
    ? renderTrack(frame, [48, 55, 60, 64, 67])
    : renderTrack(frame - trackBoundary, [45, 52, 57, 60, 64]));
  const output = new Float32Array(frames);
  const notifications = [];
  const notify = binding.streamBoundaryInstance.bind(binding);
  let frame = 0;
  binding.streamBoundaryInstance = id => { notifications.push([id, frame]); return notify(id); };
  try {
    await h.send({ type: 'updatePlugins', plugins: [configured], masterBypass: false });
    await h.send({ type: 'dspEnableTypes', types: [type] });
    await h.send({ type: 'dspModule', module: {} });
    await h.send({ type: 'streamBoundary', frame: trackBoundary });
    const keys = [[], []];
    h.processor.port.postMessage = message => {
      if (message.type !== 'dspTelemetry') return;
      const packet = new Uint8Array(message.packet);
      parseTelemetryPacket(packet, message.bytes, ({ tapId, frameType, formatVersion, payload }) => {
        if (frameType !== TelemetryFrameType.TAP_KEY_STATUS) return;
        assert.equal(tapId, configured.id);
        assert.equal(formatVersion, 1);
        assert.equal(payload.getUint32(0, true), sampleRate);
        assert.equal(payload.getUint32(4, true), expectedLatency);
        keys[frame < trackBoundary ? 0 : 1].push(payload.getUint32(8, true));
      });
      if (message.recycle !== false) h.processor.dspPacketPool.push(packet);
    };
    for (; frame < frames; frame += block) {
      h.setContextFrame(frame);
      const input = dry.subarray(frame, frame + block);
      const rendered = [output.subarray(frame, frame + block), new Float32Array(block)];
      h.processor.process([[input, input]], [rendered], {});
    }
    const instance = h.processor.wasmInstances.get(7).id;
    const latency = binding.instanceLatency(instance);
    assert.equal(latency, expectedLatency);
    assert.deepEqual(notifications, [[instance, trackBoundary]]);
    assert.equal(keys[0].at(-1), 0, 'C major');
    assert.equal(keys[1][0], 255, 'pending after the track boundary');
    assert.equal(keys[1].at(-1), 21, 'A minor');
    const tail = trackBoundary + latency;
    const steady = sampleRate + latency;
    assert.ok(output.subarray(steady, steady + 8 * block).some((sample, i) =>
      Math.abs(sample - dry[sampleRate + i]) > 0.005), 'Auto converted the first track before the boundary');
    assert.ok(output.subarray(tail - block, tail).some(sample => Math.abs(sample) > 0.02));
    for (let i = 0; i < 3 * block; ++i) {
      assert.ok(Math.abs(output[tail + i] - dry[trackBoundary + i]) < 2e-6,
        `The next track starts with delayed dry audio at sample ${i}`);
    }
  } finally { binding.close(); }
}

test('96 kHz Mode Swap restarts Auto on a worklet track boundary and preserves the delayed previous audio', () =>
  checkAutomaticKeyBoundary('ModeSwapPlugin', { enabled: true, im: 'Auto', ky: 'C' }, 22654));

test('96 kHz Pitch Correction restarts Auto on a worklet track boundary and preserves the delayed previous audio', () =>
  checkAutomaticKeyBoundary('PitchCorrectionPlugin', { enabled: true, am: 100, sp: 0, sc: 'Auto' }, 22654, 30));

test('96 kHz Just Intonation restarts Auto on a worklet track boundary and preserves the delayed previous audio', () =>
  checkAutomaticKeyBoundary('JustIntonationPlugin', { enabled: true, md: 'Auto', ky: 'G' }, 11956));

test('finite Rhythm endpoints split real worklet audio exactly before EOF and the next generation', async () => {
  const fixture = await fs.readFile(path.join(repoRoot,
    'dsp/plugins/analyzer/rhythm_analyzer/fixtures/drum-input.f32'));
  const input = new Float32Array(fixture.buffer, fixture.byteOffset, fixture.byteLength / 4);
  const packer = DSP_PARAM_PACKERS.get('RhythmAnalyzerPlugin');
  for (const artifact of ['effetune-dsp.wasm', 'effetune-dsp.simd.wasm']) {
    for (const scenario of [
      { samples: 11026, emptyPool: true }, { samples: 22051 }, { samples: 11900, late: true },
      { samples: 11026, gapless: true }, { samples: 11026, visualizer: true },
      { samples: 11026, visualizer: true, dryOutput: true },
      { samples: 11026, delay: 441 }, { samples: 11026, injected: true }
    ]) {
      const { samples, delay = 0 } = scenario;
      const label = `${artifact} ${JSON.stringify(scenario)}`;
      const wasm = await fs.readFile(path.join(repoRoot, 'plugins/dsp', artifact));
      let binding = scenario.injected ? null : await instantiateDspBinding(wasm);
      const h = await createWorkletHarness({ binding, sampleRate: 44100, useInjectedBinding: scenario.injected });
      const observations = [];
      const messages = [];
      const processing = [];
      const parameters = { enabled: true, mn: 40, mx: 240, ck: false, dm: 'drums' };
      const tapId = scenario.visualizer ? 0xf0000000 : 7;
      try {
        if (scenario.dryOutput) {
          h.processor.powerPolicy.enabled = true;
          await h.send({ type: 'updatePlugins', plugins: [], masterBypass: true });
        }
        if (scenario.visualizer) {
          await h.send({ type: 'setVisualizerSources', sources: [{ tapId, type: 'RhythmAnalyzerPlugin',
            paramsHash: packer.hash, params: packer.pack(parameters), channel: null, gain: 1 }] });
        } else {
          await h.send({ type: 'updatePlugins', plugins: [pluginConfig({ type: 'RhythmAnalyzerPlugin',
            parameters, wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash })], masterBypass: false });
        }
        await h.send({ type: 'dspEnableTypes', types: ['RhythmAnalyzerPlugin'] });
        await h.send({ type: 'dspModule', module: scenario.injected ? await WebAssembly.compile(wasm) : {} });
        if (scenario.injected) {
          for (let attempt = 0; attempt < 20 && !h.processor.dspLive; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
          }
          binding = h.processor.dspBinding;
          assert.ok(binding, label);
        }
        const processInstance = binding.instanceProcess.bind(binding);
        binding.instanceProcess = (...args) => { processing.push([args[3], args[4]]); return processInstance(...args); };
        if (delay) h.processor.dspLatencyPlan.tapPositions[7].input = delay;
        h.processor.port.postMessage = message => {
          if (message.type !== 'dspTelemetry') return;
          const packet = new Uint8Array(message.packet);
          observations.push(...decodeTelemetryPacket(packet, message.bytes,
            new Map([[tapId, { effectType: 'RhythmAnalyzer' }]])).frames);
          messages.push(message);
          if (message.recycle !== false) h.processor.dspPacketPool.push(packet);
        };
        const hostMessages = [];
        const host = {
          audioPlayer: { audioContext: { sampleRate: 44100, currentTime: 0 },
            playbackManager: { onTrackEnded() {} } },
          audioManager: { broadcastToActiveWorklets(message) {
            hostMessages.push(message); h.processor.port.onmessage({ data: message });
          } },
          currentBufferSource: {}, bufferStartTime: 0, bufferDuration: samples / 44100,
          finiteStreamEndFrame: null,
          getCurrentState: () => ({ isPlaying: true, isStopped: false, isTransitioning: false, playbackMode: 'bufferSource' }),
          captureVideoNaturalEnd() {}, createPreparedAutomaticMove: () => null,
          advancePastTrackEnd: AudioContextManager.prototype.advancePastTrackEnd,
          notifyStreamBoundary: AudioContextManager.prototype.notifyStreamBoundary,
          announceFiniteStreamEnd: AudioContextManager.prototype.announceFiniteStreamEnd
        };
        host.announceFiniteStreamEnd();
        if (scenario.gapless) host.notifyStreamBoundary(samples / 44100);
        const endpoint = samples + delay;
        const length = (scenario.gapless ? samples * 2 : endpoint) + 4410;
        let replacedEnd = false;
        for (let frame = 0; frame < length; frame += 128) {
          h.setContextFrame(frame);
          if (scenario.gapless && !replacedEnd && frame + 128 >= samples) {
            await h.send({ type: 'streamBoundary', endFrame: samples * 2 });
            replacedEnd = true;
          }
          if (scenario.emptyPool && frame + 128 >= endpoint) {
            h.processor.dspPacketPool.length = 0;
            h.processor.powerPolicy.enabled = true;
            h.processor.powerPolicy.uiTelemetryEnabled = false;
          }
          const block = new Float32Array(128);
          for (let i = 0; i < 128; i++) {
            const at = frame + i - delay;
            if (at >= 0 && at < samples) block[i] = input[at];
            else if (scenario.gapless && at >= samples && at < samples * 2) block[i] = input[at - samples];
          }
          const output = [new Float32Array(128), new Float32Array(128)];
          h.processor.process([[block, block]], [output], {});
          for (let i = 0; i < 128; i++) {
            assert.ok(Math.abs(output[0][i] - block[i]) <= 1e-18, label);
            assert.equal(output[0][i], output[1][i], label);
          }
        }
        if (scenario.late) {
          host.audioPlayer.audioContext.currentTime = length / 44100;
          AudioContextManager.prototype.handleTrackEnded.call(host);
          assert.equal(hostMessages.length, 1, 'late UI end does not introduce a second boundary');
        }
        assert.ok(messages.every(message => message.contextFrameOffset === 0), label);
        const events = observations.flatMap(item => item.drumEvents.map(event => ({ ...event, generation: item.generation })));
        const firstGeneration = events[0]?.generation;
        const first = events.filter(event => event.generation === firstGeneration);
        assert.ok(first.some(event => event.lane === 0 && Math.abs(event.audioTimeSeconds - (.2 + delay / 44100)) < 1e-7), label);
        assert.ok(first.some(event => event.lane === 1 && Math.abs(event.audioTimeSeconds - (samples === 22051 ? .45 : .2) - delay / 44100) < 1e-7), label);
        if (samples !== 22051) assert.deepEqual([...new Set(first.map(event => event.audioTimeSeconds.toFixed(5)))], [(0.2 + delay / 44100).toFixed(5)], label);
        if (scenario.gapless) {
          const next = events.filter(event => event.generation !== firstGeneration);
          assert.ok(next.some(event => event.lane === 0 && Math.abs(event.audioTimeSeconds - .2) < 1e-7), label);
          assert.ok(next.some(event => event.lane === 1 && Math.abs(event.audioTimeSeconds - .2) < 1e-7), label);
        }
        if (scenario.emptyPool) {
          assert.ok(messages.some(message => message.recycle === false), label);
          assert.equal(h.processor.dspPacketPool.length, 0);
        }
        assert.ok(processing.some(([count, time]) => count === endpoint % 128 &&
          Math.abs(time - Math.floor(endpoint / 128) * 128 / 44100) < 1e-12), label);
        assert.ok(processing.some(([count, time]) => count === 128 - endpoint % 128 &&
          Math.abs(time - endpoint / 44100) < 1e-12), label);
      } finally { binding.close(); }
    }
  }
});

for (const [type, initial, updated] of [
  ['RhythmAnalyzerPlugin', [40, 240, 0, 0], [40, 240, 0, 1]],
  ['NoteSpectrogramPlugin', [28, 91, 0, 1, 0, 0], [28, 91, 0, 1, 1, 1]]
]) test(`Visualizer ${type} display mode updates preserve the tracker`, async () => {
  const binding = createBinding({ capabilities: { abiVersion: 1, simd: false, kernels: [
    { name: type, hash: 42, byteCapacity: 0, kernelIndex: 0 }
  ] } });
  const h = await createWorkletHarness({ binding });
  const tapId = 0xf0000000;
  const source = { tapId, type, paramsHash: 42, channel: null, gain: 1 };
  await h.send({ type: 'setVisualizerSources', sources: [
    { ...source, params: Float32Array.from(initial) }
  ] });
  await h.send({ type: 'dspEnableTypes', types: [type] });
  await h.send({ type: 'dspModule', module: {} });
  const instance = h.processor.visualizerInstances.get(tapId);
  assert.ok(instance);
  await h.send({ type: 'setVisualizerSources', sources: [
    { ...source, params: Float32Array.from(updated) }
  ] });
  assert.equal(h.processor.visualizerInstances.get(tapId).id, instance.id);
  assert.deepEqual(Array.from(h.processor.visualizerInstances.get(tapId).params), updated);
  assert.equal(binding.calls.filter(call => call[0] === 'destroyInstance').length, 0);
  await h.send({ type: 'setVisualizerSources', sources: [
    { ...source, params: Float32Array.of(50, ...updated.slice(1)) }
  ] });
  assert.notEqual(h.processor.visualizerInstances.get(tapId).id, instance.id);
});

test('Rhythm EOF retries telemetry backpressure without completing or spinning on the boundary', async () => {
  const h = await createWorkletHarness();
  const processor = h.processor;
  let writes = 0;
  let reads = 0;
  processor.plugins = [{ id: 7, type: 'RhythmAnalyzerPlugin' }];
  const entry = { id: 17, type: 'RhythmAnalyzerPlugin' };
  processor.wasmInstances.set(7, entry);
  processor.dspBinding = {
    streamBoundaryInstance() { return ++writes < 3 ? -3 : 0; },
    instanceProcessSpan() { return 0; }
  };
  processor.pumpDspTelemetry = () => reads++;
  h.setContextFrame(1024);
  await h.send({ type: 'streamBoundary', frame: 1024 });
  assert.equal(processor.processExactStreamBlock(7, entry, 0, 2, 128, 1024 / 48000, 0), -2);
  assert.equal(writes, 2, 'one retry per quantum keeps the audio thread bounded');
  assert.equal(reads, 1);
  assert.equal(processor.streamBoundaries.length, 1);
  assert.equal(processor.streamBoundaries[0].done.has(7), false);
  assert.equal(processor.processExactStreamBlock(7, entry, 0, 2, 128, 1024 / 48000, 0), 0);
  processor.applyStreamBoundaries(128);
  assert.equal(writes, 3);
  assert.equal(processor.streamBoundaries.length, 0);

  writes = 0;
  h.setContextFrame(2048);
  await h.send({ type: 'streamBoundary', endFrame: 2048 });
  processor.applyStreamBoundaries(128);
  assert.equal(writes, 0, 'pre-processing defers Rhythm to actual execution');
  processor.applyStreamBoundaries(128, true);
  assert.equal(writes, 2);
  assert.equal(processor.streamBoundaries.length, 1, 'a skipped instance retains failed delivery');
  assert.equal(processor.streamBoundaries[0].done.has(7), false);
  h.setContextFrame(2176);
  processor.applyStreamBoundaries(128, true);
  assert.equal(writes, 3);
  assert.equal(processor.streamBoundaries.length, 0);
});

test('real WASM Note Spectrogram starts a new overall key at a song boundary', async () => {
  const sampleRate = 48000;
  const blockSize = 128;
  const cadence = (root, seconds) => {
    const signal = new Float32Array(seconds * sampleRate);
    const progression = [[0, 4, 7], [5, 9, 12], [7, 11, 14], [0, 4, 7]];
    for (let frame = 0; frame < signal.length; frame++) {
      const chord = progression[Math.floor(frame / sampleRate) % progression.length];
      const time = frame / sampleRate;
      let value = 0;
      for (const interval of chord) {
        const frequency = 440 * 2 ** ((48 + root + interval - 69) / 12);
        for (let harmonic = 1; harmonic <= 4; harmonic++) {
          value += Math.sin(2 * Math.PI * frequency * harmonic * time) / harmonic;
        }
      }
      value += .8 * Math.sin(2 * Math.PI * 440 * 2 ** ((36 + root + chord[0] - 69) / 12) * time);
      signal[frame] = .04 * value;
    }
    return signal;
  };
  const first = cadence(0, 16);
  const signal = new Float32Array(24 * sampleRate);
  signal.set(first);
  signal.set(cadence(6, 8), first.length);
  const wasm = await fs.readFile(path.join(repoRoot, 'plugins/dsp/effetune-dsp.simd.wasm'));
  const packer = DSP_PARAM_PACKERS.get('NoteSpectrogramPlugin');
  for (const withBoundary of [false, true]) {
    const binding = await instantiateDspBinding(wasm);
    const harness = await createWorkletHarness({ binding, sampleRate });
    const observations = [];
    let currentFrame = 0;
    let resetFrame = null;
    const reset = binding.streamBoundaryInstance.bind(binding);
    binding.streamBoundaryInstance = id => {
      resetFrame = currentFrame;
      return reset(id);
    };
    harness.processor.port.postMessage = message => {
      if (message.type !== 'dspTelemetry') return;
      const packet = new Uint8Array(message.packet);
      const decoded = decodeTelemetryPacket(packet, message.bytes,
        new Map([[7, { effectType: 'NoteSpectrogram' }]])).frames;
      for (const frame of decoded) {
        if (frame.kind === 'noteChordKey') observations.push({ ...frame, processingFrame: currentFrame });
      }
      if (message.recycle !== false) harness.processor.dspPacketPool.push(packet);
    };
    try {
      const parameters = { enabled: true, mn: 28, mx: 91, te: false, ck: true };
      await harness.send({ type: 'updatePlugins', plugins: [pluginConfig({
        type: 'NoteSpectrogramPlugin', parameters,
        wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash
      })], masterBypass: false });
      await harness.send({ type: 'dspEnableTypes', types: ['NoteSpectrogramPlugin'] });
      await harness.send({ type: 'dspModule', module: {} });
      assert.equal(harness.processor.dspPipelineReady, true);
      const output = [new Float32Array(blockSize), new Float32Array(blockSize)];
      for (; currentFrame + blockSize <= signal.length; currentFrame += blockSize) {
        harness.setContextFrame(currentFrame);
        if (withBoundary && currentFrame === first.length) {
          await harness.send({ type: 'streamBoundary', frame: currentFrame });
        }
        const input = signal.subarray(currentFrame, currentFrame + blockSize);
        assert.equal(harness.processor.process([[input, input]], [output], {}), true);
      }
      const tail = observations.filter(frame => frame.processingFrame >= 22 * sampleRate);
      assert.ok(tail.length >= 90, 'the final two seconds contain key observations');
      assert.ok(tail.every(frame => frame.overallKey === (withBoundary ? 6 : 0)),
        withBoundary ? 'the second song establishes F# major' : 'without a boundary the longer first song keeps C major');
      if (withBoundary) {
        assert.equal(resetFrame, first.length);
        const restarted = observations.filter(frame => frame.processingFrame >= resetFrame);
        assert.ok(restarted.length > 15);
        assert.ok(restarted.slice(0, 15).every(frame => frame.overallKey === null),
          'the restarted head has no accumulated key for its first fifteen rows');
      } else {
        assert.equal(resetFrame, null);
      }
    } finally {
      harness.processor.disableDspEngine();
    }
  }
});

test('a stream boundary delivers Rhythm EOF and only resets the Note Spectrogram head at their input latencies', async () => {
  const harness = await createWorkletHarness();
  const processor = harness.processor;
  const resets = [];
  processor.dspBinding = {
    streamBoundaryInstance: id => { resets.push(id); return 0; },
    instanceProcessSpan: () => 0,
    instanceProcess: () => 0
  };
  processor.wasmInstances.set(1, { id: 1, type: 'RhythmAnalyzerPlugin' });
  processor.wasmInstances.set(3, { id: 3, type: 'RhythmAnalyzerPlugin' });
  processor.wasmInstances.set(4, { id: 14 });
  processor.plugins = [
    { id: 1, type: 'RhythmAnalyzerPlugin' },
    { id: 2, type: 'VolumePlugin' },
    { id: 3, type: 'RhythmAnalyzerPlugin' },
    { id: 4, type: 'NoteSpectrogramPlugin' }
  ];
  processor.dspLatencyPlan = { tapPositions: { 1: { input: 0 }, 3: { input: 300 }, 4: { input: 300 } }, totalSamples: 500 };
  processor.visualizerInstances = new Map([
    [0xf0000001, { id: 9, type: 'RhythmAnalyzerPlugin' }],
    [0xf0000002, { id: 10, type: 'PitchMeterPlugin' }],
    [0xf0000003, { id: 15, type: 'NoteSpectrogramPlugin' }]
  ]);
  const at = frame => {
    harness.setContextFrame(frame);
    processor.applyStreamBoundaries(128);
    for (const id of [1, 3]) {
      processor.processExactStreamBlock(id, processor.wasmInstances.get(id), 0, 2, 128,
        frame / 48000, processor.dspLatencyPlan.tapPositions[id].input);
    }
    processor.processExactStreamBlock(0xf0000001, processor.visualizerInstances.get(0xf0000001),
      0, 2, 128, frame / 48000, 500);
  };

  await harness.send({ type: 'streamBoundary', frame: 1000 });
  at(896);
  assert.deepEqual(resets, [1], 'Rhythm splits the block at exact sample 1000');
  at(1024);
  assert.deepEqual(resets, [1]);
  at(1280);
  assert.deepEqual(resets, [1, 14, 3], 'Note keeps its nearest-quantum reset; Rhythm splits at sample 1300');
  at(1408);
  assert.deepEqual(resets, [1, 14, 3, 9], 'Visualizer Rhythm splits at sample 1500');
  at(1536);
  assert.deepEqual(resets, [1, 14, 3, 9, 15], 'Visualizer Note retains its existing boundary timing');
  assert.equal(processor.streamBoundaries.length, 0);

  await harness.send({ type: 'streamBoundary', frame: 5000, endFrame: 5000 });
  assert.equal(processor.streamBoundaries.length, 1, 'identical start and end coalesce');
  await harness.send({ type: 'streamBoundary', frame: null });
  assert.equal(processor.streamBoundaries.length, 1, 'next-start cancellation preserves the finite end');
  await harness.send({ type: 'streamBoundary', endFrame: null });
  assert.equal(processor.streamBoundaries.length, 0, 'a cancelled boundary never fires');

  resets.length = 0;
  await harness.send({ type: 'streamBoundary', frame: 6000 });
  at(6144);
  assert.deepEqual(resets, [1]);
  await harness.send({ type: 'streamBoundary', frame: 9000 });
  at(6656);
  assert.deepEqual(resets, [1, 14, 15, 3, 9], 'the next reservation keeps the delayed resets of a reached boundary');
  at(6784);
  assert.deepEqual([...processor.streamBoundaries.map(boundary => boundary.frame)], [9000]);

  resets.length = 0;
  processor.wasmInstances.set(5, { id: 16, type: 'ModeSwapPlugin' });
  processor.wasmInstances.set(6, { id: 17, type: 'JustIntonationPlugin' });
  processor.wasmInstances.set(7, { id: 18, type: 'PitchCorrectionPlugin' });
  processor.plugins.push({ id: 5, type: 'ModeSwapPlugin' }, { id: 6, type: 'JustIntonationPlugin' },
    { id: 7, type: 'PitchCorrectionPlugin' });
  await harness.send({ type: 'streamBoundary', harmonyFrame: 7000 });
  at(7040);
  assert.deepEqual(resets, [16, 17, 18]);
  at(7296);
  assert.deepEqual(resets, [16, 17, 18, 14]);
  at(7552);
  assert.deepEqual(resets, [16, 17, 18, 14, 15], 'Seek resets only the harmony consumers at their input latencies');
  assert.deepEqual([...processor.streamBoundaries.map(boundary => boundary.frame)], [9000],
    'Seek does not cancel the reserved next-track boundary');
});


test('MIDI song clock ends once without an SFZ instance or a live WASM engine and ignores stale transport', async () => {
  const harness = await createWorkletHarness();
  const { processor, send, posts } = harness;
  await send({ type: 'midiTransport', timeline: { events: [], duration: .002 },
    generation: 1, playing: true, anchorFrame: 0, position: 0, speed: 1, gain: 0 });
  const input = [new Float32Array(128), new Float32Array(128)];
  const output = [new Float32Array(128), new Float32Array(128)];
  processor.process([input], [output], {});
  harness.setContextFrame(128);
  processor.process([input], [output], {});
  assert.equal(posts.filter(post => post.message.type === 'midiEnded').length, 1);
  assert.equal(posts.find(post => post.message.type === 'midiEnded').message.generation, 1);
  await send({ type: 'midiTransport', generation: 2, playing: false, position: 0 });
  await send({ type: 'midiTransport', generation: 1, playing: true, position: 0 });
  assert.equal(processor.midiScheduler.generation, 2);
  assert.equal(processor.midiScheduler.playing, false);
});

test('MIDI seek reserves harmony at the accepted render anchor and ignores canceled generations', async () => {
  const harness = await createWorkletHarness();
  const { processor, send } = harness;
  const input = [new Float32Array(128), new Float32Array(128)];
  const output = [new Float32Array(128), new Float32Array(128)];
  const reservations = [];
  const originalReserve = processor.reserveStreamBoundary.bind(processor);
  processor.reserveStreamBoundary = (kind, frame) => {
    reservations.push({ kind, frame });
    originalReserve(kind, frame);
  };
  const render = frame => {
    harness.setContextFrame(frame);
    processor.process([input], [output], {});
  };
  const configure = (generation, harmonySeek = false) => send({ type: 'midiTransport',
    timeline: { duration: 10, events: [] }, generation, playing: false, position: 1,
    delayFrames: 0, harmonySeek });
  const start = (generation, harmonySeek = true) => send({ type: 'midiStart', generation,
    delayFrames: 192, anchorFrame: 40, harmonySeek });

  processor.currentFrame = 512;
  await configure(1);
  await start(1);
  assert.equal(processor.midiScheduler.anchorFrame, 704);
  render(5000);
  assert.deepEqual(reservations, [], 'the accepted start is still in the future');
  render(8000);
  assert.deepEqual(reservations, [{ kind: 'harmony', frame: 8064 }],
    'a delayed command is mapped from the scheduler clock in the quantum containing its anchor');

  await configure(2);
  await start(1);
  render(8128);
  assert.equal(reservations.length, 1, 'a rejected generation cannot schedule harmony');
  await start(2);
  await configure(3);
  render(8256);
  render(8384);
  assert.equal(reservations.length, 1, 'a replacement transport before the accepted start cancels it');

  await start(3, false);
  render(8512);
  render(8640);
  assert.equal(reservations.length, 1, 'normal playback start does not reset harmony');
  await configure(4, true);
  assert.equal(reservations.length, 2, 'a successful paused seek resets harmony once');
  await configure(3, true);
  assert.equal(reservations.length, 2, 'a rejected paused seek has no effect');
  await start(4, false);
  render(8768);
  render(8896);
  assert.equal(reservations.length, 2, 'ordinary playback after a paused seek adds no reset');

  await configure(5);
  await start(5);
  await send({ type: 'midiSpeed', speed: 2 });
  render(9024);
  assert.deepEqual(reservations.at(-1), { kind: 'harmony', frame: 9024 },
    'an accepted speed change re-anchors a pending seek at the actual render start');

  await configure(6);
  await start(6);
  await send({ type: 'midiPause', generation: 7, delayFrames: 320 });
  render(9152);
  render(9280);
  assert.deepEqual(reservations.at(-1), { kind: 'harmony', frame: 9344 },
    'a pause scheduled after the seek still allows its new audio and harmony reset');
  await configure(8);
  await start(8);
  await send({ type: 'midiPause', generation: 9, delayFrames: 64 });
  render(9408);
  render(9536);
  assert.equal(reservations.length, 4, 'a pause before the seek start cancels the pending reset');
});

test('worklet MIDI dispatch broadcasts exact events to each SFZ position and resets both instances on Stop', async () => {
  const calls = [];
  const binding = createBinding();
  binding.instanceSetMidiEvents = (id, events, generation, flags, count = events.length) => {
    calls.push({ id, events: events.slice(0, count).map(event => ({ ...event })), generation, flags });
    return 0;
  };
  binding.instanceSetMidiGain = () => 0;
  const harness = await createWorkletHarness({ binding });
  const { processor } = harness;
  processor.dspLive = true;
  processor.dspBinding = binding;
  processor.plugins = [{ id: 1, type: 'SoundFontPlayerPlugin', enabled: true },
    { id: 2, type: 'SoundFontPlayerPlugin', enabled: true }];
  processor.wasmInstances.set(1, { id: 11, ready: true });
  processor.wasmInstances.set(2, { id: 12, ready: true });
  processor.midiScheduler.register(1, 11);
  processor.midiScheduler.register(2, 12);
  processor.dspLatencyPlan = { tapPositions: { 1: { input: 0 }, 2: { input: 5 } } };
  await harness.send({ type: 'midiTransport', timeline: { duration: 1,
    events: [{ seconds: 10 / 48000, status: 0x90, data1: 60, data2: 100 }] },
  generation: 1, playing: true, anchorFrame: 1000, position: 0, speed: 1, gain: 1 });
  processor.processMidiTransport(1000, 32);
  assert.deepEqual(calls.flatMap(call => call.events.filter(event => event.status === 0x90)
    .map(event => [call.id, event.offsetFrames])), [[11, 10], [12, 15]]);
  await harness.send({ type: 'midiTransport', generation: 2, playing: false, position: 0 });
  processor.processMidiTransport(1032, 32);
  assert.deepEqual(calls.filter(call => call.flags === 1 && call.generation === 2).map(call => call.id), [11, 12]);
});

test('real worklet channel changes join future notes and gain updates preserve held notes', async t => {
  const parsed = await parseSfz({ selectedPath: 'channels.sfz', readText: async () =>
    '<region> sample=one.wav key=60 lochan=1 hichan=1 loop_mode=loop_continuous amp_veltrack=0 ' +
    '<region> sample=two.wav key=61 lochan=2 hichan=2 loop_mode=loop_continuous amp_veltrack=0',
  hasSample: () => true, onDiagnostic: null });
  const asset = packSfzAsset(parsed.regions, new Map([['one.wav', {
    sampleRate: 48000, channels: [new Float32Array(256).fill(.25)]
  }], ['two.wav', { sampleRate: 48000, channels: [new Float32Array(256).fill(.5)] }]]));
  const packer = DSP_PARAM_PACKERS.get('SoundFontPlayerPlugin');
  const events = [{ seconds: 0, status: 0x90, data1: 60, data2: 127 },
    { seconds: .01, status: 0x91, data1: 61, data2: 127 },
    ...Array.from({ length: 600 }, (_, index) => ({ seconds: .02 + index / 10000,
      status: 0xb1, data1: 1, data2: index % 128 })),
    { seconds: .2, status: 0x91, data1: 61, data2: 127 }];
  for (const variant of ['', '.simd']) await t.test(variant || 'baseline', async () => {
    const binding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot,
      `plugins/dsp/effetune-dsp${variant}.wasm`)));
    const h = await createWorkletHarness({ binding });
    const { processor } = h;
    let frame = 0;
    const input = [new Float32Array(128), new Float32Array(128)];
    const output = [new Float32Array(128), new Float32Array(128)];
    const render = () => {
      h.setContextFrame(frame);
      processor.process([input], [output], {});
      frame += 128;
      return output[0];
    };
    // mco holds the channels turned off, so only the given channel plays.
    const update = async (channel, og = 0) => {
      const parameters = { enabled: true, mco: 65535 ^ 1 << channel - 1, og, pl: 64 };
      await h.send({ type: 'updatePlugins', plugins: [pluginConfig({ type: 'SoundFontPlayerPlugin',
        parameters, wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash })], masterBypass: false });
    };
    try {
      await update(1);
      await h.send({ type: 'dspEnableTypes', types: ['SoundFontPlayerPlugin'] });
      const preparedAsset = await materializeAcceptanceAsset(binding, asset);
      await h.send({ type: 'dspModule', module: {} });
      await h.send({ type: 'setPluginAsset', pluginId: 7, slot: 0, ...preparedAsset });
      for (let block = 0; block < 8; block++) render();
      await h.send({ type: 'midiTransport', timeline: { duration: 10, events }, generation: 1,
        position: 0, playing: true, anchorFrame: frame, speed: 1, gain: 1 });
      for (let block = 0; block < 40; block++) render();
      const oldLevel = Math.max(...output[0]);
      assert.ok(oldLevel > .1);
      await update(2);
      for (let block = 0; block < 30; block++) render();
      assert.ok(output[0].every(value => Math.abs(value) < 1e-7), 'neither held channel is reattacked');
      assert.equal(processor.midiScheduler.playing, true);
      const receipt = h.posts.findLast(post => post.message.type === 'midiPosition').message;
      assert.equal(receipt.generation, 1);
      assert.ok(receipt.position > .15 && receipt.position < .2);
      for (let block = 0; block < 16; block++) render();
      const selectedLevel = Math.max(...output[0]);
      assert.ok(selectedLevel > oldLevel * 1.8, 'the future note uses the selected channel');
      await update(2, -6);
      for (let block = 0; block < 10; block++) render();
      const gainRatio = Math.max(...output[0]) / selectedLevel;
      assert.ok(gainRatio > .49 && gainRatio < .52, 'gain changes preserve the held note');
      assert.equal(processor.midiScheduler.generation, 1);
      await h.send({ type: 'midiTransport', generation: 2, position: .25, playing: false });
      await update(1);
      for (let block = 0; block < 20; block++) render();
      assert.equal(processor.midiScheduler.playing, false, 'a paused channel change stays paused');
      assert.ok(output[0].every(value => Math.abs(value) < 1e-7));
    } finally { processor.disableDspEngine(); }
  });
});

test('real worklet instrument activation keeps the song clock advancing through large controller histories', async t => {
  const parsed = await parseSfz({ selectedPath: 'activation.sfz', readText: async () =>
    '<region> sample=tone.wav key=60 loop_mode=loop_continuous amp_veltrack=0',
  hasSample: () => true, onDiagnostic: null });
  const asset = packSfzAsset(parsed.regions, new Map([['tone.wav', {
    sampleRate: 48000, channels: [new Float32Array(256).fill(.25)]
  }]]));
  const packer = DSP_PARAM_PACKERS.get('SoundFontPlayerPlugin');
  const timeline = { duration: 102, events: [
    ...Array.from({ length: 100000 }, (_, index) => ({ seconds: index / 1000, status: 0xb0, data1: 1, data2: index % 128 })),
    { seconds: 99.9995, status: 0x90, data1: 60, data2: 127 },
    { seconds: 101.2, status: 0x90, data1: 60, data2: 127 },
    { seconds: 101.4, status: 0x80, data1: 60, data2: 0 }
  ] };
  for (const variant of ['', '.simd']) await t.test(variant || 'baseline', async () => {
    const binding = await instantiateDspBinding(await fs.readFile(path.join(repoRoot,
      `plugins/dsp/effetune-dsp${variant}.wasm`)));
    const h = await createWorkletHarness({ binding });
    const p = h.processor;
    let frame = 0, generation = 0, revision = 0;
    const input = [new Float32Array(128), new Float32Array(128)];
    const output = [new Float32Array(128), new Float32Array(128)];
    const render = () => {
      h.setContextFrame(frame); p.process([input], [output], {}); frame += 128;
      return Math.max(...output[0]);
    };
    const update = async ({ enabled = true, section = true, bypass = false, included = true, gain = 0 } = {}) => {
      const parameters = { enabled, mco: 0, og: gain, pl: 64 };
      await h.send({ type: 'updatePlugins', plugins: [
        pluginConfig({ id: 6, type: 'SectionPlugin', enabled: section, parameters: { enabled: section } }),
        ...(included ? [pluginConfig({ type: 'SoundFontPlayerPlugin', enabled, parameters,
          wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash })] : [])
      ], masterBypass: bypass });
    };
    const preparedAsset = await materializeAcceptanceAsset(binding, asset);
    const setBank = () => h.send({ type: 'setPluginAsset', pluginId: 7, slot: 0, ...preparedAsset,
      operationRevision: ++revision, formatTag: 1 });
    const configure = playing => h.send({ type: 'midiTransport',
      timeline, generation: ++generation, playing, position: 100, anchorFrame: frame, speed: 1, gain: 1 });
    try {
      await update();
      await h.send({ type: 'dspEnableTypes', types: ['SoundFontPlayerPlugin'] });
      await h.send({ type: 'dspModule', module: {} });
      await setBank();
      for (let block = 0; block < 8; block++) render();
      for (const [name, inactive, activate] of [
        ['enable', { enabled: false }, () => update()],
        ['section', { section: false }, () => update()],
        ['master', { bypass: true }, () => update()],
        ['late bank', { clear: true }, () => setBank()],
        ['new instance', { included: false }, async () => { await update(); await setBank(); }]
      ]) {
        await configure(false);
        render();
        if (inactive.clear) {
          await update();
          await h.send({ type: 'clearPluginAsset', pluginId: 7, slot: 0, operationRevision: ++revision });
        } else await update(inactive);
        const anchor = frame;
        await configure(true);
        render();
        await activate();
        let peak = 0;
        for (let block = 1; block < Math.ceil(1.25 * 48000 / 128); block++) {
          const blockPeak = render();
          if (frame <= anchor + 1.2 * 48000) assert.ok(blockPeak < 1e-7, name + ': past note must stay silent');
          else peak = Math.max(peak, blockPeak);
        }
        assert.ok(peak > .01, name + ': future note must sound once the instrument has joined');
        const receipts = h.posts.map(post => post.message).filter(message =>
          message.type === 'midiPosition' && message.generation === generation);
        assert.ok(receipts.length > 1);
        for (const receipt of receipts) assert.equal(receipt.position, 100 + (receipt.processedFrame - anchor) / 48000, name);
        assert.ok(receipts.at(-1).position > 101.2, name);
        assert.equal(p.midiScheduler.playing, true, name);
      }
    } finally { p.disableDspEngine(); }
  });
});

test('identical processor re-registration keeps the compiled function', async () => {
  const harness = await createWorkletHarness();
  const register = processor => harness.send({ type: 'registerProcessor', pluginType: 'VolumePlugin', processor });
  await register('return data;');
  const compiled = harness.processor.pluginProcessors.get('VolumePlugin');
  await register('return data;');
  assert.equal(harness.processor.pluginProcessors.get('VolumePlugin'), compiled);
  await register('data[0] = 1; return data;');
  assert.notEqual(harness.processor.pluginProcessors.get('VolumePlugin'), compiled);
});
