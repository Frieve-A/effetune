import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AudioActivationCoordinator,
  canonicalizeActivationDescriptor,
  normalizeActivationIntentDescriptor
} from '../../js/audio/audio-activation-coordinator.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

function createHarness(options = {}) {
  const nodeA = { id: 'a' };
  const nodeB = { id: 'b' };
  const messages = [];
  const graph = {
    audioGraphGeneration: 3,
    workletGraphGeneration: 5,
    topologyRevision: 7
  };
  const nodes = options.nodes || [nodeA, nodeB];
  const coordinator = new AudioActivationCoordinator({
    getGraphSnapshot: () => ({ ...graph }),
    getActiveWorklets: () => [...nodes],
    broadcast: message => messages.push(message),
    freshRenderTimeoutMs: 100,
    ...options.timers
  });
  return { coordinator, graph, messages, nodeA, nodeB, nodes };
}

function playerIntent(generation, config = {}) {
  return {
    intentKind: 'player',
    intentIdentity: {
      playerIntentGeneration: generation,
      sourceGeneration: generation,
      trackKey: `track-${generation}`,
      trackIndex: generation,
      intendedPosition: 0
    },
    resumeKind: 'player-only-play',
    backend: 'buffer-source',
    requiredResourceKeys: ['worklet', 'audio-context', 'worklet'],
    activationAffectingConfig: config
  };
}

async function sendFreshRender(harness, request, sequences = [1, 1]) {
  const entries = harness.nodes.map((node, index) => [node, sequences[index] ?? 1]);
  for (const [node, renderSequence] of entries) {
    harness.coordinator.recordWorkletEvent({
      type: 'powerObservation',
      observationRequestId: request.observationRequestId,
      workletGraphGeneration: request.workletGraphGeneration,
      topologyRevision: request.topologyRevision,
      state: 'active',
      processingDirective: 'full-process',
      renderSequence
    }, node);
  }
  await flush();
}

function acknowledgeTopology(harness) {
  harness.coordinator.recordWorkletEvent({
    type: 'powerStateAck',
    configured: true,
    workletGraphGeneration: harness.graph.workletGraphGeneration,
    topologyRevision: harness.graph.topologyRevision
  }, harness.nodes[0]);
}

test('staged activation captures a canonical structural identity and commits only after every current worklet renders', async () => {
  const harness = createHarness();
  const { coordinator, nodeA, nodeB } = harness;
  coordinator.recordWorkletEvent({
    type: 'powerObservation',
    workletGraphGeneration: 5,
    topologyRevision: 7,
    state: 'active',
    processingDirective: 'full-process',
    renderSequence: 10
  }, nodeA);
  coordinator.recordWorkletEvent({
    type: 'powerObservation',
    workletGraphGeneration: 5,
    topologyRevision: 7,
    state: 'active',
    processingDirective: 'full-process',
    renderSequence: 20
  }, nodeB);

  const stage = await coordinator.stageIntent(playerIntent(11, { outputChannels: 2 }));
  assert.equal(stage.generation, 1);
  assert.equal(stage.activationIdentity.playerIntentGeneration, 11);
  assert.deepEqual(stage.activationIdentity.requiredResourceKeys, ['audio-context', 'worklet']);
  assert.deepEqual(stage.activationIdentity.activationAffectingConfig, { outputChannels: 2 });
  assert.equal(Object.isFrozen(stage.activationIdentity), true);
  assert.equal(Object.isFrozen(stage.activationIdentity.requiredResourceKeys), true);
  assert.equal(Object.keys(stage.activationIdentity).length, 5);
  assert.deepEqual(stage.candidateIntentIdentity, stage.descriptor);
  assert.equal(Object.isFrozen(stage.candidateIntentIdentity), true);
  assert.equal(
    canonicalizeActivationDescriptor(stage.candidateIntentIdentity),
    canonicalizeActivationDescriptor(stage.descriptor)
  );

  let commits = 0;
  let settled = false;
  const activation = coordinator.activate(stage, {
    acquire: async () => ({ source: 'candidate' }),
    isCandidateCurrent: () => true,
    commit: candidate => {
      commits++;
      return candidate.source;
    }
  }).then(result => {
    settled = true;
    return result;
  });
  await flush();
  const request = harness.messages.at(-1);
  assert.equal(request.type, 'requestPowerObservation');

  coordinator.recordWorkletEvent({
    type: 'powerObservation',
    observationRequestId: request.observationRequestId,
    workletGraphGeneration: 5,
    topologyRevision: 7,
    state: 'active',
    processingDirective: 'full-process',
    renderSequence: 11
  }, nodeA);
  await flush();
  assert.equal(settled, false);
  assert.equal(commits, 0);

  coordinator.recordWorkletEvent({
    type: 'powerObservation',
    observationRequestId: request.observationRequestId,
    workletGraphGeneration: 5,
    topologyRevision: 7,
    state: 'active',
    processingDirective: 'full-process',
    renderSequence: 21
  }, nodeB);
  const result = await activation;
  assert.equal(result.activated, true);
  assert.equal(result.value, 'candidate');
  assert.equal(commits, 1);
  assert.equal(coordinator.getActiveDescriptor().generation, 1);
  assert.deepEqual(
    coordinator.getActiveDescriptor().candidateIntentIdentity,
    stage.candidateIntentIdentity
  );

  // The structural identity is stable: staging the same intent again yields a
  // deep-equal candidate identity.
  const again = await coordinator.stageIntent(playerIntent(11, { outputChannels: 2 }));
  assert.deepEqual(again.candidateIntentIdentity, stage.candidateIntentIdentity);
});

test('a newer stage makes a late candidate stale without replacing the active descriptor', async () => {
  const harness = createHarness({ nodes: [{ id: 'only' }] });
  const active = await harness.coordinator.stageIntent(playerIntent(1));
  const activePromise = harness.coordinator.activate(active, { isCandidateCurrent: () => true });
  await flush();
  await sendFreshRender(harness, harness.messages.at(-1));
  assert.equal((await activePromise).activated, true);

  let releaseAcquire;
  const acquire = new Promise(resolve => { releaseAcquire = resolve; });
  let cleaned = 0;
  const stale = await harness.coordinator.stageIntent(playerIntent(2));
  const staleActivation = harness.coordinator.activate(stale, {
    acquire: () => acquire,
    isCandidateCurrent: () => true,
    cleanup: () => { cleaned++; }
  });
  await flush();
  const newest = await harness.coordinator.stageIntent(playerIntent(3));
  releaseAcquire({ source: 'late' });

  const result = await staleActivation;
  assert.equal(result.activated, false);
  assert.equal(result.error.code, 'activation-generation-stale');
  assert.equal(cleaned, 1);
  assert.equal(harness.coordinator.getActiveDescriptor().generation, active.generation);
  assert.equal(newest.state, 'staged');
});

test('player activation requests a fresh render when its initial topology has been replaced', async () => {
  const harness = createHarness();
  const { coordinator, graph, messages } = harness;
  const stage = await coordinator.stageIntent(playerIntent(3));
  const candidate = { source: 'muted candidate' };
  let commits = 0;
  const activation = coordinator.activate(stage, {
    acquire: () => candidate,
    isCandidateCurrent: value => value === candidate,
    commit: value => { commits++; return value; }
  });
  await flush();
  const first = messages.at(-1);
  graph.topologyRevision++;
  acknowledgeTopology(harness);
  await flush();

  assert.equal(messages.length, 2, 'The old native observation is dropped during reconfiguration');
  const replacement = messages.at(-1);
  assert.notEqual(replacement.observationRequestId, first.observationRequestId);
  assert.equal(replacement.topologyRevision, graph.topologyRevision);
  await sendFreshRender(harness, first);
  assert.equal(commits, 0, 'A delayed observation from the old topology cannot publish the source');
  await sendFreshRender(harness, replacement, [2, 2]);

  const result = await activation;
  assert.equal(result.activated, true);
  assert.equal(result.value, candidate);
  assert.equal(commits, 1);
  assert.equal(coordinator.getActiveDescriptor().binding.topologyRevision, graph.topologyRevision);
});

test('repeated player topology changes keep the original render deadline', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const scheduled = [];
  const harness = createHarness({ timers: {
    setTimeoutFn: (callback, delay) => scheduled.push({ callback, delay }),
    clearTimeoutFn: () => {}
  } });
  const { coordinator, graph, messages } = harness;
  const stage = await coordinator.stageIntent(playerIntent(3));
  const activation = coordinator.activate(stage);
  await flush();
  for (let revision = 0; revision < 2; revision++) {
    graph.topologyRevision++;
    await sendFreshRender(harness, messages.at(-1));
    acknowledgeTopology(harness);
    await flush();
  }

  assert.equal(messages.length, 3);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 100);
  scheduled[0].callback();
  const result = await activation;
  assert.equal(result.activated, false);
  assert.equal(result.error.code, 'activation-fresh-render-timeout');
  assert.equal(coordinator.renderWaiters.size, 0);
  assert.equal(coordinator.getActiveDescriptor(), null);
  assert.equal(warning.mock.callCount(), 1);
  const [label, details] = warning.mock.calls[0].arguments;
  assert.match(label, /Playback start failed/);
  const diagnostic = JSON.parse(details);
  assert.equal(diagnostic.code, result.error.code);
  assert.equal(diagnostic.firstRequest.observationRequestId, messages[0].observationRequestId);
  assert.equal(diagnostic.firstRequest.topologyRevision, messages[0].topologyRevision);
  assert.equal(diagnostic.lastRequest.observationRequestId, messages.at(-1).observationRequestId);
  assert.equal(diagnostic.lastRequest.topologyRevision, graph.topologyRevision);
  assert.equal(diagnostic.lastObservation.observationRequestId, messages.at(-2).observationRequestId);
  assert.equal(diagnostic.lastObservation.topologyRevision, messages.at(-2).topologyRevision);
  assert.equal(diagnostic.currentTopologyRevision, graph.topologyRevision);
});

test('graph changes and non-full observations fail closed before publication', async () => {
  const harness = createHarness({ nodes: [{ id: 'only' }] });
  const stage = await harness.coordinator.stageIntent(playerIntent(4));
  let commits = 0;
  let cleaned = 0;
  const activation = harness.coordinator.activate(stage, {
    isCandidateCurrent: () => true,
    commit: () => { commits++; },
    cleanup: () => { cleaned++; }
  });
  await flush();
  const request = harness.messages.at(-1);
  harness.graph.audioGraphGeneration++;
  harness.graph.topologyRevision++;
  acknowledgeTopology(harness);
  assert.equal(harness.messages.length, 1, 'A new audio graph must not inherit the candidate');
  await sendFreshRender(harness, request);
  const result = await activation;

  assert.equal(result.activated, false);
  assert.equal(result.error.code, 'activation-graph-stale');
  assert.equal(commits, 0);
  assert.equal(cleaned, 1);
  assert.equal(harness.coordinator.getActiveDescriptor(), null);

  const monitoringStage = await harness.coordinator.stageIntent(playerIntent(5));
  const monitoring = harness.coordinator.activate(monitoringStage, {
    isCandidateCurrent: () => true
  });
  await flush();
  const monitoringRequest = harness.messages.at(-1);
  harness.coordinator.recordWorkletEvent({
    type: 'powerObservation',
    observationRequestId: monitoringRequest.observationRequestId,
    workletGraphGeneration: monitoringRequest.workletGraphGeneration,
    topologyRevision: monitoringRequest.topologyRevision,
    state: 'monitoring',
    processingDirective: 'force-monitoring',
    renderSequence: 2
  }, harness.nodes[0]);
  assert.equal((await monitoring).activated, false);
});

test('every production player backend stages, including rolling-pcm track transitions', async () => {
  const harness = createHarness({ nodes: [{ id: 'only' }] });
  for (const backend of ['buffer-source', 'html-media', 'rolling-pcm']) {
    const stage = await harness.coordinator.stageIntent({ ...playerIntent(6), backend });
    assert.equal(stage.state, 'staged');
    assert.equal(stage.descriptor.backend, backend);
    assert.equal(stage.activationIdentity.backend, backend);
  }
  const rolling = normalizeActivationIntentDescriptor({ ...playerIntent(7), backend: 'rolling-pcm' });
  assert.equal(rolling.backend, 'rolling-pcm');
  assert.equal(rolling.resumeKind, 'player-only-play');
  assert.equal(Object.isFrozen(rolling), true);
});

test('unknown or missing player backends are rejected before any stage is recorded', async () => {
  const harness = createHarness({ nodes: [{ id: 'only' }] });
  for (const backend of ['rollingPcm', 'media-element', 'buffer_source', '', undefined, null, 42]) {
    await assert.rejects(
      harness.coordinator.stageIntent({ ...playerIntent(8), backend }),
      { name: 'TypeError', message: 'Unsupported activation backend' },
      `backend ${String(backend)}`
    );
    assert.throws(
      () => normalizeActivationIntentDescriptor({ ...playerIntent(8), backend }),
      { name: 'TypeError', message: 'Unsupported activation backend' }
    );
  }
  assert.equal(harness.coordinator.currentStage, null);
  assert.equal(harness.coordinator.getActiveDescriptor(), null);

  // Config intents never carry a player backend: whatever the caller passes is
  // normalized to 'none' instead of being validated against the player list.
  const config = normalizeActivationIntentDescriptor({
    intentKind: 'config',
    intentIdentity: { configIntentSequence: 1 },
    backend: 'rolling-pcm'
  });
  assert.equal(config.backend, 'none');
  assert.equal(config.resumeKind, 'none');
});

test('canonical descriptor serialization is stable across object key order', () => {
  assert.equal(
    canonicalizeActivationDescriptor({ z: 1, a: { y: 2, x: 3 } }),
    canonicalizeActivationDescriptor({ a: { x: 3, y: 2 }, z: 1 })
  );
});
