import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { AudioManager } from '../../js/audio-manager.js';
import { AudioContextManager } from '../../js/audio/audio-context-manager.js';
import { TELEMETRY_HEADER_BYTES } from '../../js/audio/telemetry-hub.js';
import { NO_AUDIO_INPUT_DEVICE_ID } from '../../js/audio/audio-device-constants.js';
import { MIC_DENIED_PREFIX } from '../../js/audio/audio-io-manager.js';
import { PipelineWorkletSync } from '../../js/ui/pipeline/pipeline-worklet-sync.js';
import { PluginManager } from '../../js/plugin-manager.js';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';

test('frequency preview holds one force-active lease through stop ramps and rapid restarts', async () => {
  const messages = [[], []];
  const nodes = messages.map(list => ({ port: { postMessage: message => list.push(message) } }));
  const leases = [];
  const timers = new Map();
  let timerId = 0;
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    _getActivePowerWorklets: () => nodes,
    powerPolicyController: {
      started: true,
      acquireLease(reason, options) {
        const lease = { reason, options, released: false };
        leases.push(lease);
        return () => { lease.released = true; };
      }
    }
  });
  await withGlobals({
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); }
  }, async () => {
    manager.setFrequencyPreview(440);
    manager.setFrequencyPreview(880, 'bandpassNoise');
    assert.equal(leases.length, 1);
    assert.deepEqual(leases[0], { reason: 'frequency-preview', options: { mode: 'force-active' }, released: false });
    manager.setFrequencyPreview(null);
    assert.equal(leases[0].released, false);
    assert.equal(timers.size, 1);
    manager.setFrequencyPreview(220, 'unknown');
    assert.equal(timers.size, 0);
    assert.equal(leases.length, 1);
    manager.setFrequencyPreview(null);
    for (const callback of timers.values()) callback();
    assert.equal(leases[0].released, true);
    assert.equal(manager._releaseFrequencyPreviewLease, null);
    assert.deepEqual(messages[0], messages[1]);
    assert.deepEqual(messages[0].map(message => message.frequency), [440, 880, null, 220, null]);
    assert.deepEqual(messages[0].map(message => message.sound), ['sine', 'bandpassNoise', 'sine', 'sine', 'sine']);
  });
});

function nodeName(node) {
  return node?.name ?? node?.constructor?.name ?? 'target';
}

test('Windows system resume recreates running audio resources once without saving preferences', async () => {
  await withGlobals({ window: { electronAPI: { platform: 'win32' } } }, async () => {
    for (const directOutputMode of [false, true]) {
      let completeReset;
      const calls = [];
      const manager = Object.assign(Object.create(AudioManager.prototype), {
        contextManager: { audioContext: { state: 'running', sinkId: 'speaker', currentTime: 10 } },
        ioManager: { directOutputMode },
        powerPolicyController: { enabled: true, getEffectiveState: () => 'ACTIVE' },
        reset(preferences) {
          calls.push(preferences);
          return new Promise(resolve => { completeReset = resolve; });
        }
      });
      const first = manager.handleSystemResume();
      const second = manager.handleSystemResume();
      await flushMicrotasks();
      assert.equal(manager.needsSystemResumeRecovery, true);
      assert.equal(first, second);
      assert.deepEqual(calls, [null]);
      completeReset('');
      assert.equal(await first, '');
      assert.equal(manager.needsSystemResumeRecovery, false);
    }
  });
});

test('Windows system resume defers intentional suspension until audio is requested again', async () => {
  await withGlobals({ window: { electronAPI: { platform: 'win32' } } }, async () => {
    let resetCount = 0;
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      contextManager: { audioContext: { state: 'suspended' } },
      powerPolicyController: { enabled: true, getEffectiveState: () => 'SUSPENDED', suspendCause: 'no-route' },
      reset: async () => { resetCount++; return ''; }
    });
    assert.equal(await manager.handleSystemResume(), '');
    assert.equal(resetCount, 0);
    assert.equal(manager.needsSystemResumeRecovery, true);
    assert.equal(await manager.recoverFromSystemResume(), '');
    assert.equal(resetCount, 1);
    assert.equal(manager.needsSystemResumeRecovery, false);
  });
});

test('failed system resume recovery remains retryable and ignores other hosts or uninitialized audio', async () => {
  await withGlobals({ window: { electronAPI: { platform: 'win32' } } }, async () => {
    let attempt = 0;
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      contextManager: { audioContext: { state: 'running' } },
      reset: async () => {
        if (++attempt === 1) return 'Audio Error: unavailable';
        if (attempt === 2) throw new Error('device unavailable');
        return '';
      }
    });
    assert.equal(await manager.handleSystemResume(), 'Audio Error: unavailable');
    assert.equal(manager.needsSystemResumeRecovery, true);
    await assert.rejects(manager.recoverFromSystemResume(), /device unavailable/);
    assert.equal(manager.needsSystemResumeRecovery, true);
    assert.equal(await manager.recoverFromSystemResume(), '');
    assert.equal(manager.needsSystemResumeRecovery, false);
    assert.equal(await manager.recoverFromSystemResume(), '');
    window.electronAPI.platform = 'darwin';
    assert.equal(await manager.handleSystemResume(), '');
    window.electronAPI = null;
    assert.equal(await manager.handleSystemResume(), '');
    window.electronAPI = { platform: 'win32' };
    manager.contextManager.audioContext = null;
    assert.equal(await manager.handleSystemResume(), '');
    assert.equal(attempt, 3);
  });
});

class FakeAudioParam {
  constructor(name, calls, options = {}) {
    this.name = name;
    this.calls = calls;
    this.options = options;
    this._value = options.value ?? 1;
  }

  get value() {
    return this._value;
  }

  set value(nextValue) {
    this.calls.push(['param.value', this.name, nextValue]);
    if (this.options.throwValueSet) throw new Error(`${this.name} value failed`);
    this._value = nextValue;
  }

  cancelScheduledValues(time) {
    this.calls.push(['param.cancel', this.name, time]);
    if (this.options.throwSchedule) throw new Error(`${this.name} cancel failed`);
  }

  setValueAtTime(value, time) {
    this.calls.push(['param.set', this.name, value, time]);
    if (this.options.throwSchedule) throw new Error(`${this.name} set failed`);
    this._value = value;
  }

  linearRampToValueAtTime(value, time) {
    this.calls.push(['param.ramp', this.name, value, time]);
    if (this.options.throwSchedule) throw new Error(`${this.name} ramp failed`);
    this._value = value;
  }
}

class FakeNode {
  constructor(name, calls, options = {}) {
    this.name = name;
    this.calls = calls;
    this.options = options;
    this.connections = [];
    this.gain = options.gain ?? null;
  }

  connect(target) {
    this.calls.push(['connect', this.name, nodeName(target)]);
    if (this.options.throwConnect) throw new Error(`${this.name} connect failed`);
    this.connections.push(target);
    return target;
  }

  disconnect(target) {
    this.calls.push(['disconnect', this.name, target ? nodeName(target) : 'all']);
    if (this.options.throwDisconnect) throw new Error(`${this.name} disconnect failed`);
    this.connections = target
      ? this.connections.filter(connection => connection !== target)
      : [];
  }
}

function createPort(name, calls) {
  return {
    messages: [],
    onmessage: null,
    postMessage(message) {
      calls.push(['postMessage', name, message]);
      this.messages.push(message);
      if (message?.type === 'requestDspLatency') {
        this.onmessage?.({ data: {
          type: 'dspLatencyResponse',
          requestId: message.requestId,
          samples: this.latencySamples ?? 0,
          compensated: true
        } });
      } else if (message?.type === 'setOutputDelay') {
        this.outputDelaySamples = message.samples;
        this.onmessage?.({ data: {
          type: 'outputDelaySet',
          requestId: message.requestId,
          samples: message.samples
        } });
      } else if (message?.type === 'requestJsFallbackBudgetState') {
        const required = this.jsFallbackRequiredSampleChannels ?? 0;
        const budget = this.jsFallbackBudgetSampleChannels ?? 96000;
        this.onmessage?.({ data: {
          type: 'jsFallbackBudgetState',
          requestId: message.requestId,
          budgetSampleChannels: budget,
          requiredSampleChannels: required,
          admittedSampleChannels: required <= budget ? required : 0,
          capacityExceeded: required > budget,
          intrinsicCapacityExceeded: this.jsFallbackIntrinsicCapacityExceeded === true,
          generation: this.jsFallbackGeneration ?? 1
        } });
      } else if (message?.type === 'configureJsFallbackBudget') {
        this.jsFallbackBudgetSampleChannels = message.budgetSampleChannels;
        if (!Number.isInteger(message.requestId)) return;
        const required = this.jsFallbackRequiredSampleChannels ?? 0;
        this.onmessage?.({ data: {
          type: 'jsFallbackBudgetState',
          requestId: message.requestId,
          budgetSampleChannels: message.budgetSampleChannels,
          requiredSampleChannels: required,
          admittedSampleChannels: required <= message.budgetSampleChannels ? required : 0,
          capacityExceeded: required > message.budgetSampleChannels,
          intrinsicCapacityExceeded: this.jsFallbackIntrinsicCapacityExceeded === true,
          generation: this.jsFallbackGeneration ?? 1
        } });
      }
    }
  };
}

function createWorkletNode(name, calls, options = {}) {
  const node = new FakeNode(name, calls, options);
  node.port = createPort(name, calls);
  return node;
}

function createAudioContext(calls, options = {}) {
  let gainIndex = 0;
  return {
    currentTime: options.currentTime ?? 10,
    sampleRate: options.sampleRate ?? 48000,
    destination: {
      channelCount: options.channelCount ?? 2
    },
    createGain() {
      gainIndex++;
      const gain = new FakeNode(`gain${gainIndex}`, calls, options.gainNodeOptions);
      gain.gain = new FakeAudioParam(`gain${gainIndex}.gain`, calls, options.gainParamOptions);
      return gain;
    }
  };
}

function createAudioWorkletNodeClass(calls, options = {}) {
  return class FakeAudioWorkletNode extends FakeNode {
    constructor(ctx, name, workletOptions) {
      if (options.throwConstructor) throw new Error('AudioWorkletNode failed');
      super(`worklet:${name}`, calls, options.nodeOptions);
      this.ctx = ctx;
      this.workletName = name;
      this.workletOptions = workletOptions;
      this.port = createPort(`worklet:${name}`, calls);
      this.port.latencySamples = options.latencySamples ?? 0;
      calls.push(['newAudioWorkletNode', name, workletOptions]);
    }
  };
}

class BasePlugin {
  constructor(options = {}) {
    this.id = options.id ?? `${this.constructor.name}-${Math.random()}`;
    this.name = options.name ?? this.constructor.name;
    this.enabled = options.enabled ?? true;
    this.inputBus = options.inputBus ?? null;
    this.outputBus = options.outputBus ?? null;
    this.channel = options.channel ?? null;
    this.processorString = options.processorString ?? 'class Processor { process() { return true; } }';
    this.parameters = options.parameters ?? { gain: 1 };
    this.calls = options.calls ?? [];
    this.throwSetParameters = Boolean(options.throwSetParameters);
  }

  process() {
    return true;
  }

  _setupMessageHandler() {
    this.calls.push(['plugin.setup', this.id]);
  }

  _setSectionEnabled(enabled) {
    this.sectionEnabled = enabled;
    this.calls.push(['plugin.section', this.id, enabled]);
  }

  getSerializableParameters() {
    return { ...this.parameters };
  }

  setEnabled(enabled) {
    this.enabled = enabled;
  }

  setParameters(parameters) {
    if (this.throwSetParameters) throw new Error(`${this.name} set parameters failed`);
    this.parameters = { ...parameters };
  }

  updateParameters() {
    this.calls.push(['plugin.update', this.id]);
  }

  getParameters(options) {
    this.calls.push(['plugin.getParameters', this.id, options]);
    return { ...this.parameters, sampleRate: options.sampleRate };
  }
}

class AlphaPlugin extends BasePlugin {}
class BetaPlugin extends BasePlugin {}
class GammaPlugin extends BasePlugin {}
class MissingProcessorPlugin extends BasePlugin {
  constructor(options = {}) {
    super({ ...options, processorString: '' });
  }
}
class DisabledMissingProcessorPlugin extends BasePlugin {
  constructor(options = {}) {
    super({ ...options, enabled: false, processorString: '' });
  }
}
class SectionPlugin extends BasePlugin {}

const pluginConstructors = {
  AlphaPlugin,
  BetaPlugin,
  GammaPlugin,
  MissingProcessorPlugin,
  DisabledMissingProcessorPlugin,
  SectionPlugin
};

function createPlugin(type = 'AlphaPlugin', options = {}) {
  const PluginClass = pluginConstructors[type] ?? AlphaPlugin;
  return new PluginClass({ ...options, name: options.name ?? type });
}

function createConsole(calls) {
  return {
    ...console,
    log(...args) {
      calls.push(['console.log', ...args]);
    },
    warn(...args) {
      calls.push(['console.warn', ...args]);
    },
    error(...args) {
      calls.push(['console.error', ...args]);
    }
  };
}

function createPipelineManager(calls, options = {}) {
  const expandedPlugins = options.expandedPlugins ?? new Set();
  return {
    expandedPlugins,
    historyManager: options.historyManager === false ? null : {
      saveState() {
        calls.push(['history.saveState']);
      }
    },
    pluginManager: options.pluginManager ?? {
      createPlugin(name) {
        calls.push(['pluginManager.createPlugin', name]);
        if (options.nullPluginNames?.has(name)) return null;
        if (options.throwPluginNames?.has(name)) throw new Error(`${name} create failed`);
        return createPlugin(options.copyType ?? 'GammaPlugin', { name, calls });
      }
    }
  };
}

function installFakes(manager, calls, options = {}) {
  const audioContext = options.audioContext === undefined
    ? createAudioContext(calls, options.audioContextOptions)
    : options.audioContext;
  const workletNode = options.workletNode === undefined
    ? createWorkletNode('workletA', calls, options.workletNodeOptions)
    : options.workletNode;
  const sourceNode = options.sourceNode === undefined
    ? new FakeNode('source', calls, options.sourceNodeOptions)
    : options.sourceNode;
  const outputGainNode = options.outputGainNode === undefined
    ? new FakeNode('outputGain', calls, {
      gain: new FakeAudioParam('outputGain.gain', calls, options.outputGainParamOptions),
      ...options.outputGainNodeOptions
    })
    : options.outputGainNode;

  let skipAudioInit = Boolean(options.skipAudioInit);
  manager.contextManager = {
    createPluginProcessorNode: AudioContextManager.prototype.createPluginProcessorNode,
    getRenderQuantumSize: AudioContextManager.prototype.getRenderQuantumSize,
    audioContext,
    workletNode,
    lowLatencyMode: Boolean(options.lowLatencyMode),
    isFirstLaunch: Boolean(options.isFirstLaunch),
    async initAudioContext(audioPreferences) {
      calls.push(['context.initAudioContext', audioPreferences]);
      if (options.throwInitAudioContext) throw new Error('init context failed');
      return options.contextInitResult ?? '';
    },
    async loadAudioWorklet() {
      calls.push(['context.loadAudioWorklet']);
      if (options.throwLoadAudioWorklet) throw new Error('load worklet failed');
      return options.workletLoadResult ?? '';
    },
    async resumeAudioContext() {
      calls.push(['context.resumeAudioContext']);
    },
    async closeAudioContext() {
      calls.push(['context.closeAudioContext']);
    },
    getSkipAudioInitDuringSampleRateChange() {
      return skipAudioInit;
    },
    setSkipAudioInitDuringSampleRateChange(value) {
      calls.push(['context.setSkipAudioInitDuringSampleRateChange', value]);
      skipAudioInit = value;
    }
  };
  if (workletNode?.port) {
    workletNode.port.onmessage = event => manager.handleWorkletMessage(event, workletNode);
  }

  manager.ioManager = {
    stream: options.stream ?? { id: 'stream' },
    sourceNode,
    outputGainNode,
    lastInputInitializationError: options.inputInitializationError ?? null,
    async initAudioInput(optionsArg) {
      calls.push(['io.initAudioInput', optionsArg]);
      if (options.throwInitAudioInput) throw new Error('input failed');
      return options.inputResult ?? '';
    },
    async initAudioOutput() {
      calls.push(['io.initAudioOutput']);
      if (options.throwInitAudioOutput) throw new Error('output failed');
      return options.outputResult ?? '';
    },
    cleanupAudio() {
      calls.push(['io.cleanupAudio']);
    },
    markInputNotConfigured() {
      calls.push(['io.markInputNotConfigured']);
      return true;
    }
  };

  manager.pipelineProcessor = {
    pipeline: null,
    masterBypass: false,
    setPipeline(pipeline) {
      calls.push(['pipelineProcessor.setPipeline', pipeline]);
      this.pipeline = pipeline;
    },
    setMasterBypass(masterBypass) {
      calls.push(['pipelineProcessor.setMasterBypass', masterBypass]);
      this.masterBypass = masterBypass;
    },
    prepareSectionAwarePluginData() {
      return [];
    },
    async rebuildPipeline(isInitializing, rebuildOptions) {
      calls.push(['pipelineProcessor.rebuildPipeline', isInitializing, rebuildOptions]);
      if (options.throwPipelineRebuild) throw new Error('pipeline rebuild failed');
      return options.pipelineRebuildResult ?? '';
    }
  };

  manager.offlineProcessor = {
    offlineContext: options.offlineContext ?? { id: 'offlineContext' },
    offlineWorkletNode: options.offlineWorkletNode ?? { id: 'offlineWorkletNode' },
    isOfflineProcessing: Boolean(options.isOfflineProcessing),
    isCancelled: Boolean(options.isCancelled),
    async processAudioFile(file, pipeline, progressCallback, outputSettings) {
      calls.push(['offline.processAudioFile', file, pipeline, progressCallback, outputSettings]);
      if (options.throwOfflineProcess) throw new Error('offline failed');
      return options.offlineResult ?? { type: 'audio/wav' };
    },
    cancelProcessing() {
      calls.push(['offline.cancelProcessing']);
      this.isCancelled = true;
    }
  };

  manager.updateExposedProperties();
  calls.length = 0;

  return { audioContext, workletNode, sourceNode, outputGainNode };
}

async function withAudioManager(options = {}, callback) {
  const calls = [];
  const timers = [];
  const storageValues = new Map();
  if (options.storedAudioPreferences) {
    storageValues.set(
      'effetune_audio_preferences',
      JSON.stringify(options.storedAudioPreferences)
    );
  }
  const windowObject = {
    pluginManager: options.windowPluginManager,
    workletNode: options.windowWorkletNode,
    electronAPI: options.electronAPI,
    electronIntegration: options.electronIntegration,
    uiManager: options.uiManager,
    originalConnectMethod: options.originalConnectMethod,
    localStorage: {
      getItem(key) { return storageValues.get(key) ?? null; },
      setItem(key, value) { storageValues.set(key, String(value)); },
      removeItem(key) { storageValues.delete(key); }
    }
  };
  const documentObject = {
    listeners: [],
    addEventListener(type, listener, listenerOptions) {
      calls.push(['document.addEventListener', type, listenerOptions]);
      this.listeners.push({ type, listener, listenerOptions });
    },
    removeEventListener(type, listener, listenerOptions) {
      calls.push(['document.removeEventListener', type, listener, listenerOptions]);
      this.listeners = this.listeners.filter(candidate =>
        candidate.type !== type || candidate.listener !== listener ||
        candidate.listenerOptions !== listenerOptions);
    }
  };
  const globals = {
    window: windowObject,
    document: documentObject,
    console: createConsole(calls),
    AudioWorkletNode: createAudioWorkletNodeClass(calls, options.audioWorkletNodeOptions),
    setTimeout(fn, delay) {
      calls.push(['setTimeout', delay]);
      if (options.autoRunTimers !== false) {
        fn();
      } else {
        timers.push(fn);
      }
      return calls.length;
    },
    clearTimeout(id) {
      calls.push(['clearTimeout', id]);
    }
  };

  return withGlobals(globals, async () => {
    const pipelineManager = options.pipelineManager ?? createPipelineManager(calls, options.pipelineManagerOptions);
    const manager = new AudioManager(pipelineManager);
    const originalPipelineProcessor = manager.pipelineProcessor;
    const fakes = installFakes(manager, calls, options);
    manager.pipelineA = options.pipelineA ?? [
      createPlugin('AlphaPlugin', { id: 'a1', calls }),
      createPlugin('BetaPlugin', { id: 'a2', calls })
    ];
    manager.pipelineB = options.pipelineB ?? [createPlugin('GammaPlugin', { id: 'b1', calls })];
    manager.currentPipeline = options.currentPipeline ?? 'A';
    manager.pipeline = manager.getCurrentPipeline();
    calls.length = 0;

    return callback({
      calls,
      fakes,
      manager,
      originalPipelineProcessor,
      pipelineManager,
      storageValues,
      timers,
      windowObject,
      documentObject
    });
  });
}

function installSilentInputSelection(manager, calls, {
  requestResult = true,
  applyBeforeFailure = false,
  inputConfigRevision = 10,
  failureMessage = 'silent input selection failed',
  beforeRequest = null
} = {}) {
  const liveSource = manager.ioManager.sourceNode;
  const silentSource = new FakeNode('silent-input', calls);
  const requestedRevisions = [];
  manager.ioManager.inputSourceNode = liveSource;
  manager.ioManager.getInputSnapshot = () => ({
    state: manager.ioManager.inputSourceNode ? 'live' : 'not-configured'
  });
  manager.powerPolicyController = {
    started: false,
    transitionError: requestResult ? null : { message: failureMessage },
    getInputConfigRevision: () => inputConfigRevision,
    async requestSilentInputSelection(revision) {
      requestedRevisions.push(revision);
      beforeRequest?.();
      if (requestResult || applyBeforeFailure) {
        manager.ioManager.inputSourceNode = null;
        manager.ioManager.silentInputGainNode = silentSource;
        manager._connectedPipelineSources.add(silentSource);
      }
      return requestResult;
    },
    requestReconcile(reason) {
      calls.push(['power.requestReconcile', reason]);
      return Promise.resolve();
    }
  };
  return { liveSource, silentSource, requestedRevisions };
}

test('releases the DSP visibility listener once when captured streams close repeatedly', async () => {
  await withAudioManager({}, async ({ calls, documentObject, manager }) => {
    const visibilityListener = documentObject.listeners.find(
      ({ type }) => type === 'visibilitychange'
    )?.listener;
    assert.equal(typeof visibilityListener, 'function');

    manager.powerPolicyController = {
      dispose() {
        calls.push(['power.dispose']);
      }
    };

    await manager.closeCapturedStream();
    assert.equal(
      documentObject.listeners.some(({ listener }) => listener === visibilityListener),
      false
    );
    assert.deepEqual(
      calls.filter(([type]) => type === 'document.removeEventListener'),
      [['document.removeEventListener', 'visibilitychange', visibilityListener, undefined]]
    );

    await manager.closeCapturedStream();
    assert.equal(
      calls.filter(([type]) => type === 'document.removeEventListener').length,
      1
    );
  });
});

test('audio teardown fades the output out before releasing input or closing the graph', async () => {
  const outputRamps = calls => calls
    .filter(call => call[0] === 'param.ramp' && call[1] === 'outputGain.gain')
    .map(call => call[2]);

  await withAudioManager({ autoRunTimers: false }, async ({ calls, manager, timers }) => {
    manager.powerPolicyController = { dispose() { calls.push(['power.dispose']); } };
    const closing = manager.closeCapturedStream();
    await flushMicrotasks();
    assert.deepEqual(outputRamps(calls), [0]);
    assert.equal(calls.some(call => call[0] === 'power.dispose'), false);
    timers.shift()();
    await closing;
    assert.equal(calls.some(call => call[0] === 'power.dispose'), true);
  });

  await withAudioManager({ autoRunTimers: false }, async ({ calls, fakes, manager, timers }) => {
    manager.ioManager.inputSourceNode = fakes.sourceNode;
    manager.ioManager.getInputSnapshot = () => ({ state: 'live' });
    manager.powerPolicyController = {
      async requestAudioReconfigurationInputRelease() {
        calls.push(['power.releaseInput']);
        return false;
      }
    };
    const resetting = manager._doReset();
    await flushMicrotasks();
    assert.deepEqual(outputRamps(calls), [0]);
    assert.equal(calls.some(call => call[0] === 'power.releaseInput'), false);
    timers.shift()();
    assert.match(await resetting, /Failed to release/);
    const releaseIndex = calls.findIndex(call => call[0] === 'power.releaseInput');
    const fadeInIndex = calls.findIndex(call => call[0] === 'param.ramp' && call[2] === 1);
    assert.ok(releaseIndex >= 0 && fadeInIndex > releaseIndex);
    assert.equal(calls.some(call => call[0] === 'io.cleanupAudio'), false);
  });
});

test('manages pipeline selection, copying, state, and history integration', async () => {
  await withAudioManager({}, async ({ calls, manager, originalPipelineProcessor, pipelineManager }) => {
    originalPipelineProcessor.registerProcessors();
    const changed = [];
    manager.addEventListener('pipelineChanged', data => changed.push(data.pipeline));

    assert.equal(manager.getCurrentPipeline(), manager.pipelineA);
    manager.currentPipeline = 'B';
    manager.pipelineB = null;
    assert.deepEqual(manager.getCurrentPipeline(), []);
    manager.pipelineB = [createPlugin('GammaPlugin', { id: 'b1', calls })];
    manager.currentPipeline = 'A';

    manager.setCurrentPipeline('B');
    assert.equal(manager.pipeline, manager.pipelineB);
    assert.deepEqual(changed, ['B']);
    assert.equal(calls.some(call => call[0] === 'history.saveState'), true);
    assert.equal(calls.some(call => call[0] === 'pipelineProcessor.rebuildPipeline'), true);

    calls.length = 0;
    manager.setCurrentPipeline('A', true);
    assert.equal(calls.some(call => call[0] === 'history.saveState'), false);
    assert.throws(() => manager.setCurrentPipeline('C'), /Pipeline must/);

    manager.pipelineB = null;
    manager.togglePipeline();
    assert.equal(manager.currentPipeline, 'B');
    assert.equal(manager.pipelineB.length, 2);
    assert.equal(pipelineManager.expandedPlugins.size, 0);
    manager.togglePipeline();
    assert.equal(manager.currentPipeline, 'A');

    pipelineManager.expandedPlugins.add(manager.pipelineA[0]);
    manager.copyAToB();
    assert.equal(manager.currentPipeline, 'B');
    assert.equal(pipelineManager.expandedPlugins.has(manager.pipelineB[0]), true);

    manager.copyBToA();
    assert.equal(manager.currentPipeline, 'A');
    manager.pipelineB = null;
    const beforeA = manager.pipelineA;
    manager.copyBToA();
    assert.equal(manager.pipelineA, beforeA);

    manager.updateCurrentPipeline(null);
    assert.deepEqual(manager.pipelineA, []);
    manager.currentPipeline = 'B';
    manager.updateCurrentPipeline([manager.pipelineB?.[0]]);
    assert.equal(manager.pipeline, manager.pipelineB);

    const state = manager.getPipelineState();
    assert.equal(state.currentPipeline, 'B');
    manager.setPipelineState({ pipelineA: [createPlugin('AlphaPlugin', { id: 'state-a', calls })] });
    assert.equal(manager.pipeline, manager.pipelineA);
    manager.setPipelineState({ pipelineB: [createPlugin('BetaPlugin', { id: 'state-b', calls })], currentPipeline: 'B' });
    assert.equal(manager.currentPipeline, 'B');
  });
});

test('repeated A/B copies release replaced plugins and retain only owned expanded references', async () => {
  const listeners = new Set();
  const observers = new Set();
  const disposed = [];
  const windowRef = { workletNode: { port: {
    addEventListener(_type, callback) { listeners.add(callback); },
    removeEventListener(_type, callback) { listeners.delete(callback); },
    postMessage() {}
  } } };
  const source = fs.readFileSync(new URL('../../plugins/plugin-base.js', import.meta.url), 'utf8');
  const PluginBase = vm.runInNewContext(`${source}\nPluginBase`, {
    window: windowRef,
    document: {},
    console,
    setTimeout,
    clearTimeout,
    MutationObserver: class {
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    }
  });
  class CopyTestPlugin extends PluginBase {
    constructor() { super('Copy Test', 'Pipeline copy resource test'); }
    getParameters() { return {}; }
    updateParameters() {}
    cleanup() {
      disposed.push(this);
      super.cleanup();
    }
  }

  await withGlobals({ window: windowRef }, async () => {
    const pluginManager = new PluginManager();
    pluginManager.pluginClasses['Copy Test'] = CopyTestPlugin;
    const first = pluginManager.createPlugin('Copy Test');
    const expandedPlugins = new Set([first]);
    const manager = Object.assign(Object.create(AudioManager.prototype), {
      pipelineA: [first],
      pipelineB: null,
      pipelineManager: { pluginManager, expandedPlugins },
      setCurrentPipeline(slot) {
        this.currentPipeline = slot;
        this.pipeline = this.getCurrentPipeline();
      }
    });
    manager.copyAToB();
    assert.deepEqual(disposed, []);

    for (let repeat = 0; repeat < 3; repeat++) {
      for (const [copy, sourceSlot, targetSlot] of [
        ['copyAToB', 'pipelineA', 'pipelineB'],
        ['copyBToA', 'pipelineB', 'pipelineA']
      ]) {
        const sourcePlugin = manager[sourceSlot][0];
        const previousTarget = manager[targetSlot][0];
        const disposedCount = disposed.length;
        manager[copy]();
        assert.equal(manager[sourceSlot][0], sourcePlugin);
        assert.equal(disposed.length, disposedCount + 1);
        assert.equal(disposed.at(-1), previousTarget);
        assert.equal(disposed.includes(sourcePlugin), false);
        assert.equal(listeners.size, 2);
        // Plugins created with a live worklet register at once and need no observer.
        assert.equal(observers.size, 0);
        assert.deepEqual(expandedPlugins, new Set([...manager.pipelineA, ...manager.pipelineB]));
      }
    }
    for (const plugin of [...manager.pipelineA, ...manager.pipelineB]) plugin.cleanup();
  });
});

test('pipeline copy fallbacks and plugin creation failures leave pipelines usable', async () => {
  await withAudioManager({
    pipelineManagerOptions: {
      nullPluginNames: new Set(['NullPlugin']),
      throwPluginNames: new Set(['ThrowPlugin'])
    },
    pipelineA: []
  }, async ({ manager }) => {
    assert.deepEqual(manager._copyPipeline(null), []);
    manager.pipelineManager = {};
    delete window.pluginManager;
    assert.deepEqual(manager._copyPipeline([createPlugin('AlphaPlugin')]), []);

    manager.pipelineManager = createPipelineManager([], {
      nullPluginNames: new Set(['NullPlugin']),
      throwPluginNames: new Set(['ThrowPlugin'])
    });
    const copied = manager._copyPipeline([
      createPlugin('AlphaPlugin', { name: 'NullPlugin' }),
      createPlugin('AlphaPlugin', { name: 'ThrowPlugin' }),
      createPlugin('AlphaPlugin', { name: 'BadState', throwSetParameters: true }),
      createPlugin('AlphaPlugin', { name: 'GoodPlugin' })
    ]);
    assert.equal(copied.length, 2);
    assert.deepEqual(copied.map(plugin => plugin.name), ['BadState', 'GoodPlugin']);

    manager.pipelineManager = { pluginManager: createPipelineManager([]).pluginManager };
    assert.equal(manager._copyPipeline([createPlugin('AlphaPlugin')]).length, 1);
  });
});

test('A/B switching requests a worklet-gated rebuild without touching the output gain', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const rebuilds = () => calls.filter(call => call[0] === 'pipelineProcessor.rebuildPipeline');
    assert.throws(() => manager.setCurrentPipelineWithTransition('C'), /Pipeline must/);
    manager.setCurrentPipelineWithTransition('A');
    assert.deepEqual(rebuilds(), []);

    manager.setCurrentPipelineWithTransition('B');
    await flushMicrotasks();
    assert.equal(manager.currentPipeline, 'B');
    assert.deepEqual(rebuilds(), [['pipelineProcessor.rebuildPipeline', false, { gate: true }]]);

    manager.pipelineB = null;
    manager.currentPipeline = 'A';
    manager.togglePipelineWithTransition();
    assert.equal(manager.currentPipeline, 'B');
    manager.togglePipelineWithTransition();
    assert.equal(manager.currentPipeline, 'A');
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0].startsWith('param.')), false);
  });
});

test('initializes audio and worklet phases with success, warnings, messages, and failures', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    assert.equal(await manager.initAudio(), '');
    assert.equal(manager.audioContext, manager.contextManager.audioContext);
    assert.equal(calls.some(call => call[0] === 'context.resumeAudioContext'), true);
  });

  // Layout mode must not affect the audio input path: mobile initializes the
  // input exactly like desktop.
  await withAudioManager({
    uiManager: { layoutMode: { isMobile: true } }
  }, async ({ calls, manager }) => {
    assert.equal(await manager.initAudio(), '');
    assert.equal(calls.find(call => call[0] === 'io.initAudioInput')[1], undefined);
  });

  await withAudioManager({}, async ({ calls, manager }) => {
    const preferences = { inputDeviceId: 'saved-microphone', sampleRate: 48000 };
    assert.equal(await manager.initAudio(preferences), '');
    assert.equal(calls.find(call => call[0] === 'context.initAudioContext')[1], preferences);
    assert.equal(calls.find(call => call[0] === 'io.initAudioInput')[1], preferences);
    // The System Audio input guard needs the applied output device, so output initializes first.
    assert.ok(calls.findIndex(call => call[0] === 'io.initAudioOutput')
      < calls.findIndex(call => call[0] === 'io.initAudioInput'));
  });

  await withAudioManager({ contextInitResult: 'context error' }, async ({ manager }) => {
    assert.equal(await manager.initAudio(), 'context error');
  });
  await withAudioManager({ outputResult: 'output error' }, async ({ manager }) => {
    assert.equal(await manager.initAudio(), 'output error');
  });
  await withAudioManager({ inputResult: 'mic warning' }, async ({ manager }) => {
    assert.equal(await manager.initAudio(), 'mic warning');
  });
  await withAudioManager({ throwInitAudioInput: true }, async ({ manager }) => {
    assert.equal(await manager.initAudio(), 'Audio Error: input failed');
  });

  await withAudioManager({}, async ({ calls, manager }) => {
    manager.rebuildPipeline = async () => {
      calls.push(['manager.rebuildPipeline']);
      throw new Error('rebuild after missing failed');
    };
    manager.registerPipelineProcessors = () => calls.push(['manager.registerPipelineProcessors']);
    const overloadStates = [];
    const cpuUsage = [];
    manager.addEventListener('audioProcessingOverload', data => overloadStates.push(data.active));
    manager.addEventListener('pipelineCpuUsage', data => cpuUsage.push(data));
    assert.equal(await manager.initializeAudioWorklet(), '');
    manager.workletNode.port.onmessage({
      data: { type: 'audioProcessingOverload', active: true }
    });
    manager.workletNode.port.onmessage({
      data: { type: 'audioProcessingOverload', active: false }
    });
    manager.workletNode.port.onmessage({ data: { type: 'sleepModeChanged', isSleepMode: true } });
    manager.workletNode.port.onmessage({
      data: { type: 'pipelineCpuUsage', average: 24.5 }
    });
    manager.workletNode.port.onmessage({
      data: { type: 'pipelineCpuUsage', average: -1 }
    });
    manager.workletNode.port.onmessage({ data: { type: 'processorMissing', pluginType: 'AlphaPlugin' } });
    await Promise.resolve();
    assert.deepEqual(overloadStates, [true, false]);
    assert.deepEqual(cpuUsage, [
      { average: 24.5 },
      { average: 0 }
    ]);
    assert.equal(calls.some(call => call[0] === 'manager.registerPipelineProcessors'), true);
  });

  await withAudioManager({ workletLoadResult: 'worklet error' }, async ({ manager }) => {
    assert.equal(await manager.initializeAudioWorklet(), 'worklet error');
  });
  await withAudioManager({ workletNode: null }, async ({ manager }) => {
    assert.equal(await manager.initializeAudioWorklet(), '');
  });
  await withAudioManager({ throwLoadAudioWorklet: true }, async ({ manager }) => {
    assert.equal(await manager.initializeAudioWorklet(), 'Audio Error: load worklet failed');
  });
});

test('startup fade-in waits for the worklet output-ready answer or its timeout', async () => {
  await withAudioManager({ autoRunTimers: false }, async ({ calls, manager, timers }) => {
    const fades = [];
    manager.fadeInOutput = () => fades.push('in');
    manager.contextManager.audioContext.state = 'running';
    const port = manager.contextManager.workletNode.port;

    const answered = manager.fadeInOutputWhenReady();
    await flushMicrotasks();
    const request = port.messages.find(message => message.type === 'awaitOutputReady');
    assert.ok(request);
    assert.ok(calls.some(call => call[0] === 'setTimeout' && call[1] === 5000));
    assert.deepEqual(fades, []);
    port.onmessage({ data: { type: 'outputReady', requestId: request.requestId } });
    await answered;
    assert.deepEqual(fades, ['in']);

    const timedOut = manager.fadeInOutputWhenReady();
    await flushMicrotasks();
    assert.deepEqual(fades, ['in']);
    timers.at(-1)();
    await timedOut;
    assert.deepEqual(fades, ['in', 'in']);
    assert.ok(calls.some(call => call[0] === 'console.warn' && String(call[1]).includes('did not confirm')));

    // A context that has not started rendering has no gate cycle to wait for.
    manager.contextManager.audioContext.state = 'suspended';
    const posted = port.messages.length;
    await manager.fadeInOutputWhenReady();
    assert.deepEqual(fades, ['in', 'in', 'in']);
    assert.equal(port.messages.length, posted);
  });
});

test('late output readiness belongs to the request before a gated publication', async () => {
  for (const outcome of ['answer', 'timeout', 'cancel']) {
    await withAudioManager({ autoRunTimers: false }, async ({ manager, timers }) => {
      manager.contextManager.audioContext.state = 'running';
      const {port} = manager.contextManager.workletNode;
      const pending = manager.fadeInOutputWhenReady();
      const request = port.messages.find(message => message.type === 'awaitOutputReady');
      const timeout = timers.at(-1);
      assert.ok(request);
      await manager.rebuildPipeline(false, {gate:true});
      if (outcome === 'answer') port.onmessage({data:{type:'outputReady',requestId:request.requestId}});
      else if (outcome === 'timeout') timeout();
      else manager._cancelPendingDspControlRequests();
      await pending;
      assert.equal(manager.getDiagnosticOutput().outputGate.status, 'unconfirmed');
      const current = manager.fadeInOutputWhenReady();
      const next = port.messages.filter(message => message.type === 'awaitOutputReady').at(-1);
      port.onmessage({data:{type:'outputReady',requestId:next.requestId}});
      await current;
      assert.equal(manager.getDiagnosticOutput().outputGate.status, 'confirmed');
      manager._advanceAudioGraphGeneration();
      assert.equal(manager.getDiagnosticOutput().outputGate.status, 'unconfirmed');
    });
  }
});

test('startup output-ready wait cannot unmute a newer fade or replacement graph', async () => {
  for (const replaceGraph of [false, true]) {
    await withAudioManager({ autoRunTimers: false }, async ({ manager }) => {
      const fades = [];
      manager.fadeInOutput = () => fades.push('in');
      manager.contextManager.audioContext.state = 'running';
      const port = manager.contextManager.workletNode.port;
      const pending = manager.fadeInOutputWhenReady();
      await flushMicrotasks();
      const request = port.messages.find(message => message.type === 'awaitOutputReady');
      assert.ok(request);
      if (replaceGraph) {
        // Graph replacement cancels outstanding control requests as well.
        manager._advanceAudioGraphGeneration();
      } else {
        manager.fadeOutOutput();
        port.onmessage({ data: { type: 'outputReady', requestId: request.requestId } });
      }
      await pending;
      assert.deepEqual(fades, []);
      const current = manager.fadeInOutputWhenReady();
      await flushMicrotasks();
      const currentRequest = port.messages.filter(message => message.type === 'awaitOutputReady').at(-1);
      port.onmessage({ data: { type: 'outputReady', requestId: currentRequest.requestId } });
      await current;
      assert.deepEqual(fades, ['in']);
    });
  }
});

test('keeps a cold WASM load valid after the startup wait and activates it when ready', async () => {
  await withAudioManager({ autoRunTimers: false }, async ({ calls, manager, timers }) => {
    let resolveModule;
    const moduleInfo = {
      module: { compiled: true },
      bytes: new ArrayBuffer(8),
      simd: false,
      meta: {}
    };
    manager.loadDspForWorklet = () => new Promise(resolve => {
      resolveModule = resolve;
    });
    manager.getEnabledDspTypes = () => ['AlphaPlugin'];
    manager._runDspOutputTransition = async (nodes, apply) => apply();

    assert.equal(await manager.initializeAudioWorklet(), '');
    await flushMicrotasks();
    const startupWait = manager.waitForDspActivationBeforeOutput();
    await flushMicrotasks();
    // The startup wait outlasts normal activation and is capped like output-ready.
    assert.ok(calls.some(call => call[0] === 'setTimeout' && call[1] === 5000));
    timers.shift()();
    assert.equal(await startupWait, false);

    resolveModule(moduleInfo);
    await flushMicrotasks();
    const completion = manager._dspModuleLoadPromise;
    const worklet = manager.contextManager.workletNode;
    const token = manager._dspReadyTokens.get(worklet);
    worklet.port.onmessage({ data: { type: 'dspInitializing', token } });
    assert.equal(await completion, false);
    assert.equal(manager.dspModuleInfo, moduleInfo);

    worklet.port.onmessage({
      data: {
        type: 'dspReady',
        abiVersion: 1,
        kernels: [{ name: 'AlphaPlugin', hash: 1 }],
        simd: false
      }
    });
    await flushMicrotasks();
    assert.equal(manager.dspCapabilities?.abiVersion, 1);
    assert.ok(worklet.port.messages.some(message =>
      message.type === 'dspEnableTypes' && message.types.includes('AlphaPlugin')
    ));
    assert.equal(calls.some(call =>
      call[0] === 'console.warn' && String(call[1]).includes('initialization is still pending')
    ), false);
  });
});

test('releasing a slow worklet waiter does not invalidate a later WASM ready message', async () => {
  await withAudioManager({ autoRunTimers: false }, async ({ manager, timers }) => {
    const moduleInfo = {
      module: { compiled: true },
      bytes: new ArrayBuffer(8),
      simd: true,
      meta: {}
    };
    manager.dspModuleInfo = moduleInfo;
    manager.getEnabledDspTypes = () => ['AlphaPlugin'];
    manager._runDspOutputTransition = async (nodes, apply) => apply();
    const worklet = manager.contextManager.workletNode;

    const activation = manager._reinitializeDspWorklet(worklet, ['AlphaPlugin']);
    assert.equal(timers.length, 2);
    timers[1]();
    assert.equal(await activation, false);
    assert.equal(manager.dspModuleInfo, moduleInfo);

    worklet.port.onmessage({
      data: {
        type: 'dspReady',
        abiVersion: 1,
        kernels: [{ name: 'AlphaPlugin', hash: 1 }],
        simd: true
      }
    });
    await flushMicrotasks();
    assert.equal(manager.dspCapabilities?.simd, true);
  });
});

test('registers processors, rebuilds pipelines, and posts audio configuration', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    manager.pipelineA = [
      createPlugin('SectionPlugin', { id: 'section-off', enabled: false, calls }),
      createPlugin('AlphaPlugin', { id: 'alpha', calls }),
      createPlugin('MissingProcessorPlugin', { id: 'missing', calls }),
      createPlugin('DisabledMissingProcessorPlugin', { id: 'disabled-missing', calls }),
      Object.create(null)
    ];
    manager.pipelineB = [createPlugin('AlphaPlugin', { id: 'alpha-duplicate', calls })];
    manager.pipeline = manager.pipelineA;

    manager.registerPipelineProcessors();
    const registerMessages = calls.filter(call => call[0] === 'postMessage' && call[2].type === 'registerProcessor');
    assert.equal(registerMessages.length, 2);
    assert.equal(calls.some(call => call[0] === 'console.warn' && String(call[1]).includes('Processor string missing')), true);

    const noProcess = createPlugin('BetaPlugin', { id: 'no-process', calls });
    noProcess.process = null;
    manager.registerPipelineProcessors(noProcess);
    manager.registerPipelineProcessors([Object.create(null)]);
    manager.pipelineB = null;
    manager.registerPipelineProcessors();

    calls.length = 0;
    manager.pipeline = null;
    assert.equal(await manager.rebuildPipeline(false), '');
    assert.deepEqual(manager.pipeline, []);

    manager.pipeline = manager.pipelineA;
    assert.equal(await manager.rebuildPipeline(true), '');
    assert.equal(manager.pipelineA[1].sectionEnabled, false);
    assert.equal(calls.some(call => call[0] === 'pipelineProcessor.rebuildPipeline' && call[1] === true), true);

    manager.workletNode = manager.contextManager.workletNode;
    manager.updateAudioConfig({});
    manager.updateAudioConfig({ outputChannels: 6 });
    assert.equal(calls.filter(call => call[0] === 'postMessage' && call[2].type === 'updateAudioConfig').length, 2);

    manager.workletNode = null;
    manager.updateAudioConfig({ outputChannels: 8 });
  });

  await withAudioManager({ workletNode: null }, async ({ manager }) => {
    manager.registerPipelineProcessors();
  });

  await withAudioManager({ pipelineRebuildResult: 'minor rebuild warning' }, async ({ manager }) => {
    assert.equal(await manager.rebuildPipeline(false), 'minor rebuild warning');
  });

  await withAudioManager({}, async ({ calls, manager }) => {
    manager._parallelActive = true;
    manager.disableParallelPipelines = () => {
      calls.push(['manager.disableParallelPipelines']);
      manager._parallelActive = false;
      return Promise.resolve(true);
    };
    manager.dispatchEvent = (type, detail) => calls.push(['manager.dispatchEvent', type, detail]);
    await manager.rebuildPipeline(false);
    assert.equal(calls.some(call => call[0] === 'manager.disableParallelPipelines'), true);
    assert.deepEqual(
      calls.find(call => call[0] === 'manager.dispatchEvent' && call[1] === 'parallelInvalidated'),
      ['manager.dispatchEvent', 'parallelInvalidated', {
        reason: 'pipelineChanged',
        restorePrimaryDsp: true
      }]
    );
  });
});

test('bypassed rebuild keeps coefficient asset updates routed after the standard restore', async () => {
  await withAudioManager({}, async ({ calls, fakes, manager }) => {
    const assets = new Map([[0, {
      operationRevision: 1,
      payload: new ArrayBuffer(4)
    }]]);
    let resolveTargets = () => [];
    const plugin = createPlugin('AlphaPlugin', { id: 7, calls });
    plugin.getWasmAssets = () => new Map(assets);
    plugin.setWasmAssetTargetResolver = resolver => { resolveTargets = resolver; };
    plugin.setWasmAssetOperationObserver = () => {};
    plugin.replayWasmAssetsTo = () => [];
    plugin.updateCoefficientAsset = () => {
      const descriptor = {
        operationRevision: 2,
        payload: new ArrayBuffer(8)
      };
      assets.set(0, descriptor);
      for (const target of resolveTargets()) {
        target.port.postMessage({
          type: 'setPluginAsset',
          pluginId: plugin.id,
          slot: 0,
          operationRevision: descriptor.operationRevision,
          payload: descriptor.payload
        });
      }
    };
    manager.pipelineA = [plugin];
    manager.pipeline = manager.pipelineA;
    manager.masterBypass = true;

    assert.equal(await manager.rebuildPipeline(false), '');
    const primary = fakes.workletNode;
    assert.equal(manager._wasmAssetMembershipByNode.get(primary)?.get(plugin.id), plugin);

    const sync = new PipelineWorkletSync({ audioManager: manager });
    sync.updateMasterBypass(false);
    calls.length = 0;
    plugin.updateCoefficientAsset();
    assert.deepEqual(calls.filter(call =>
      call[0] === 'postMessage' && call[2]?.type === 'setPluginAsset'
    ).map(call => [call[1], call[2].pluginId, call[2].operationRevision]), [
      ['workletA', 7, 2]
    ]);
  });
});

test('staged audio config publishes only after resource acquisition and a current activation commit', async () => {
  await withAudioManager({}, async ({ calls, fakes, manager }) => {
    let published = null;
    let stagedIntent = null;
    manager.powerPolicyController = {
      enabled: true,
      started: true,
      sessionJournal: {
        getStatus: () => ({ sessionId: 'session-a', clientId: 'client-a' })
      }
    };
    manager.getActivePowerWorklets = () => [fakes.workletNode];
    manager.audioActivationCoordinator = {
      isSupported: () => true,
      async stageIntent(intent) {
        stagedIntent = intent;
        return { generation: 8 };
      },
      async activate(stage, callbacks) {
        assert.equal(published, null);
        const candidate = await callbacks.acquire(stage);
        assert.equal(published, null);
        assert.equal(callbacks.isCandidateCurrent(candidate, stage), true);
        return { activated: true, value: callbacks.commit(candidate, stage) };
      },
      getActiveDescriptor: () => null
    };
    manager.updateAudioConfig = async preferences => {
      calls.push(['staged.updateAudioConfig', { ...preferences }]);
      return true;
    };

    const preferences = { outputChannels: 4 };
    const result = await manager.applyStagedAudioConfig(preferences, {
      expectedConfigRevision: 0,
      publish(value, revision) {
        published = { value, revision };
        return 'published';
      }
    });

    assert.equal(result.activated, true);
    assert.equal(stagedIntent.intentKind, 'config');
    assert.deepEqual(stagedIntent.intentIdentity, {
      audioSessionId: 'session-a',
      clientId: 'client-a',
      configIntentSequence: 1,
      expectedAppConfigRevision: 0
    });
    assert.deepEqual(stagedIntent.activationAffectingConfig, preferences);
    assert.deepEqual(published, { value: preferences, revision: 1 });
    assert.equal(manager._activeAudioConfigRevision, 1);
    assert.equal(calls.some(call => call[0] === 'staged.updateAudioConfig'), true);

    calls.length = 0;
    const stale = await manager.applyStagedAudioConfig({ outputChannels: 8 }, {
      expectedConfigRevision: 0
    });
    assert.equal(stale.activated, false);
    assert.equal(stale.error.code, 'activation-config-revision-stale');
    assert.equal(calls.some(call => call[0] === 'staged.updateAudioConfig'), false);

    manager.audioActivationCoordinator.activate = async (stage, callbacks) => {
      await callbacks.acquire(stage);
      return { activated: false, error: new Error('candidate stale') };
    };
    const failed = await manager.applyStagedAudioConfig({ outputChannels: 6 }, {
      expectedConfigRevision: 1
    });
    assert.equal(failed.activated, false);
    assert.equal(manager.ioManager.outputGainNode.gain.value, 1);
  });
});

test('commits topology mutations once and posts pipeline content to the primary worklet only', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const primary = manager.contextManager.workletNode;
    const parallel = createWorkletNode('workletB', calls);
    manager._parallelWorkletB = parallel;
    manager._parallelActive = true;
    manager._structuralZeroOutputProof = Object.freeze({ proven: true });
    let topologyNotificationCount = 0;
    const topologyNotifications = [];
    const workletEvents = [];
    manager.powerPolicyController = {
      notifyTopologyChanged(reason, options) {
        topologyNotificationCount++;
        topologyNotifications.push({ reason, options });
        manager._topologyRevision++;
        return {
          receipt: {
            mutationKind: 'route-topology-commit',
            reason
          }
        };
      },
      handleWorkletPowerEvent(data) {
        workletEvents.push(data);
      }
    };

    manager.registerPipelineProcessors(createPlugin('AlphaPlugin', {
      id: 'parallel-alpha',
      calls
    }));
    assert.deepEqual(
      calls.filter(call => call[0] === 'postMessage' && call[2].type === 'registerProcessor')
        .map(call => call[1]),
      ['workletA', 'workletB']
    );
    calls.length = 0;

    const topologyBefore = manager.getPowerTopologyRevision();
    const graphBefore = manager.getPowerWorkletGraphGeneration();
    const result = manager.commitPowerTopologyMutation({
      type: 'updatePlugin',
      plugin: { id: 'alpha', enabled: true, parameters: { gain: 2 } }
    }, { reason: 'test-parameter-update' });

    // Pipeline-content mutations must reach the primary worklet only, even
    // while the parallel (blind test) worklet B is live.
    assert.equal(result.postedNodeCount, 1);
    assert.equal(result.mutation.receipt.mutationKind, 'route-topology-commit');
    assert.equal(topologyNotificationCount, 1);
    assert.deepEqual(topologyNotifications[0], {
      reason: 'test-parameter-update',
      options: { resetWorkletTemporalState: true }
    });
    assert.equal(manager.getPowerTopologyRevision(), topologyBefore + 1);
    assert.equal(manager.getPowerWorkletGraphGeneration(), graphBefore);
    assert.equal(manager.getStructuralZeroOutputProof(), null);
    assert.deepEqual(
      calls.filter(call => call[0] === 'postMessage' && call[2].type === 'updatePlugin')
        .map(call => call[1]),
      ['workletA']
    );

    // Non-pipeline (power/config) mutations still broadcast to every live worklet.
    const configResult = manager.commitPowerTopologyMutation({
      type: 'updateAudioConfig',
      outputChannels: 2
    }, { reason: 'test-config-update' });
    assert.equal(configResult.postedNodeCount, 2);
    assert.deepEqual(topologyNotifications[1], {
      reason: 'test-config-update',
      options: { resetWorkletTemporalState: true }
    });
    assert.deepEqual(
      calls.filter(call => call[0] === 'postMessage' && call[2].type === 'updateAudioConfig')
        .map(call => call[1]),
      ['workletA', 'workletB']
    );

    const committedRevision = manager.getPowerTopologyRevision();
    manager.handleWorkletMessage({
      data: {
        type: 'powerStateAck',
        commandId: 11,
        processingState: 'active',
        processingDirective: 'full-process',
        topologyRevision: committedRevision,
        workletGraphGeneration: graphBefore,
        renderSequence: 20
      }
    }, primary);
    manager.handleWorkletMessage({
      data: {
        type: 'powerFirstRender',
        commandId: 11,
        processingState: 'active',
        processingDirective: 'full-process',
        topologyRevision: committedRevision,
        workletGraphGeneration: graphBefore,
        renderSequence: 21
      }
    }, primary);
    assert.equal(manager.getPowerTopologyRevision(), committedRevision);
    assert.equal(workletEvents.length, 2);
  });
});

test('updatePlugins commits during a blind test never overwrite parallel worklet B', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const parallel = createWorkletNode('workletB', calls);
    manager._parallelWorkletB = parallel;
    manager._parallelActive = true;
    manager.powerPolicyController = {
      notifyTopologyChanged() {
        manager._topologyRevision++;
        return { receipt: { mutationKind: 'route-topology-commit' } };
      }
    };

    // Simulate the dedicated blind-test pipeline held by worklet B.
    manager._buildBlindPluginData = pipeline => pipeline;
    manager._postBlindPlugins(parallel, [{ id: 'blind-only', type: 'AlphaPlugin' }]);
    calls.length = 0;
    parallel.port.messages.length = 0;

    // UI-driven pipeline sync while the blind test runs (preparing or active).
    for (const preparing of [false, true]) {
      manager._parallelPreparing = preparing;
      manager.commitPowerTopologyMutation({
        type: 'updatePlugins',
        plugins: [{ id: 'visible', type: 'BetaPlugin' }],
        masterBypass: false
      }, { reason: 'pipeline-full-update' });
    }

    const postsToB = calls.filter(call =>
      call[0] === 'postMessage' && call[1] === 'workletB');
    assert.deepEqual(postsToB, []);
    assert.equal(parallel.port.messages.length, 0);
    assert.deepEqual(
      calls.filter(call => call[0] === 'postMessage' && call[2].type === 'updatePlugins')
        .map(call => call[1]),
      ['workletA', 'workletA']
    );
  });
});

test('parallel preparation excludes worklet B from power proof until activation', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const primary = manager.contextManager.workletNode;
    const parallel = createWorkletNode('workletB', calls);
    const powerEvents = [];
    manager._parallelWorkletB = parallel;
    manager._parallelPreparing = true;
    manager._parallelActive = false;
    manager.audioActivationCoordinator = {
      recordWorkletEvent(data, node) {
        powerEvents.push(['activation', data.type, node]);
      }
    };
    manager.powerPolicyController = {
      handleWorkletPowerEvent(data, node) {
        powerEvents.push(['policy', data.type, node]);
      }
    };

    assert.deepEqual(manager.getActivePowerWorklets(), [primary]);
    calls.length = 0;
    manager.broadcastToActiveWorklets({ type: 'power-test' });
    assert.deepEqual(
      calls.filter(call => call[0] === 'postMessage').map(call => call[1]),
      ['workletA']
    );
    manager.handleWorkletMessage({ data: { type: 'powerObservation' } }, parallel);
    assert.deepEqual(powerEvents, []);

    manager._parallelPreparing = false;
    manager._parallelActive = true;
    assert.deepEqual(manager.getActivePowerWorklets(), [primary, parallel]);
    manager.handleWorkletMessage({ data: { type: 'powerObservation' } }, parallel);
    assert.equal(powerEvents.length, 2);
  });
});

test('serializes resets, handles reset outcomes, and notifies graph rebuild listeners', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    let releaseFirstReset;
    let releaseSecondReset;
    let markSecondStarted;
    const secondStarted = new Promise(resolve => {
      markSecondStarted = resolve;
    });
    manager._doReset = async prefs => {
      calls.push(['manager._doReset', prefs]);
      if (prefs?.name === 'first') {
        await new Promise(resolve => {
          releaseFirstReset = resolve;
        });
      } else if (prefs?.name === 'second') {
        markSecondStarted();
        await new Promise(resolve => {
          releaseSecondReset = resolve;
        });
      }
      return prefs?.result ?? '';
    };

    const first = manager.reset({ name: 'first' });
    const second = manager.reset({ name: 'second', result: 'queued result' });
    assert.equal(await second, '');
    releaseFirstReset();
    await secondStarted;
    const third = manager.reset({ name: 'third', result: 'latest result' });
    assert.equal(await third, '');
    releaseSecondReset();
    assert.equal(await first, 'latest result');
    assert.deepEqual(
      calls.filter(call => call[0] === 'manager._doReset').map(call => call[1].name),
      ['first', 'second', 'third']
    );
    assert.equal(manager._resetInProgress, false);
  });

  await withAudioManager({}, async ({ calls, manager }) => {
    let releaseActiveReset;
    manager._doReset = async prefs => {
      calls.push(['manager._doReset', prefs]);
      if (calls.filter(call => call[0] === 'manager._doReset').length === 1) {
        await new Promise(resolve => {
          releaseActiveReset = resolve;
        });
      }
      return '';
    };
    const activePreferences = { inputDeviceId: 'device-a' };
    const pendingPreferences = { inputDeviceId: 'device-b' };

    const active = manager.reset(activePreferences);
    assert.equal(await manager.reset(pendingPreferences), '');
    assert.equal(await manager.reset(activePreferences), '');
    releaseActiveReset();
    assert.equal(await active, '');
    assert.deepEqual(
      calls.filter(call => call[0] === 'manager._doReset').map(call => call[1]),
      [activePreferences, activePreferences]
    );
  });

  await withAudioManager({}, async ({ calls, manager }) => {
    let releaseActiveReset;
    manager._doReset = async prefs => {
      calls.push(['manager._doReset', prefs]);
      if (calls.filter(call => call[0] === 'manager._doReset').length === 1) {
        await new Promise(resolve => {
          releaseActiveReset = resolve;
        });
      }
      return '';
    };
    const preferences = { inputDeviceId: 'device-a' };

    const activeReset = manager.reset(preferences);
    assert.equal(await manager.reset(preferences), '');
    releaseActiveReset();
    assert.equal(await activeReset, '');
    assert.deepEqual(
      calls.filter(call => call[0] === 'manager._doReset').map(call => call[1]),
      [preferences]
    );
  });

  await withAudioManager({}, async ({ manager }) => {
    manager._doReset = async () => undefined;
    assert.equal(await manager.reset(), '');
  });

  await withAudioManager({ skipAudioInit: true }, async ({ calls, manager }) => {
    assert.equal(await manager._doReset(), '');
    assert.equal(calls.some(call => call[0] === 'context.setSkipAudioInitDuringSampleRateChange' && call[1] === false), true);
  });

  await withAudioManager({
    electronAPI: {},
    electronIntegration: {
      async saveAudioPreferences(prefs) {
        prefs.saved = true;
      }
    }
  }, async ({ manager }) => {
    manager.initAudio = async () => 'fatal init';
    assert.equal(await manager._doReset({ saved: false }), 'fatal init');
  });

  await withAudioManager({
    electronIntegration: {
      async saveAudioPreferences(prefs) {
        prefs.savedInWeb = true;
      }
    }
  }, async ({ manager }) => {
    manager.initAudio = async () => 'fatal init';
    const prefs = { savedInWeb: false };
    assert.equal(await manager._doReset(prefs), 'fatal init');
    assert.equal(prefs.savedInWeb, true);
  });

  await withAudioManager({}, async ({ manager }) => {
    manager.initAudio = async () => `${MIC_DENIED_PREFIX}: denied`;
    manager.initializeAudioWorklet = async () => 'worklet failed';
    assert.equal(await manager._doReset(), 'worklet failed');
  });

  // Mic denial during a reset is non-fatal: the reset succeeds and file
  // playback keeps working.
  await withAudioManager({}, async ({ manager }) => {
    manager.initAudio = async () => `${MIC_DENIED_PREFIX}: denied`;
    manager.initializeAudioWorklet = async () => '';
    manager.rebuildPipeline = async () => '';
    manager._notifyAudioGraphRebuilt = async () => {};
    manager.fadeInOutput = () => {};
    assert.equal(await manager._doReset(), '');
  });

  await withAudioManager({}, async ({ manager }) => {
    manager.initAudio = async () => '';
    manager.initializeAudioWorklet = async () => '';
    manager.rebuildPipeline = async () => 'pipeline failed';
    assert.equal(await manager._doReset(), 'pipeline failed');
  });

  const resetPublicationOrder = [];
  await withAudioManager({
    uiManager: {
      audioPlayer: {
        contextManager: {
          async handleAudioGraphRebuilt(payload) {
            resetPublicationOrder.push('player-source-rebound');
            payload.rebound = true;
          }
        }
      }
    }
  }, async ({ manager }) => {
    const events = [];
    manager.waitForDspActivationBeforeOutput = async () => {
      resetPublicationOrder.push('dsp-ready');
    };
    manager.fadeInOutput = () => resetPublicationOrder.push('output-unmuted');
    manager.addEventListener('audioGraphRebuilt', data => events.push(data));
    assert.equal(await manager._doReset(), '');
    assert.equal(events.length, 1);
    assert.deepEqual(resetPublicationOrder, [
      'dsp-ready',
      'player-source-rebound',
      'output-unmuted'
    ]);
  });

  await withAudioManager({
    uiManager: {
      audioPlayer: {
        contextManager: {
          async handleAudioGraphRebuilt() {
            throw new Error('rebind failed');
          }
        }
      }
    }
  }, async ({ manager }) => {
    await manager._notifyAudioGraphRebuilt();
  });
});


test('reset under intentional suspension notifies the controller when the new context starts running', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    manager.initAudio = async () => '';
    manager.initializeAudioWorklet = async () => '';
    manager.rebuildPipeline = async () => '';
    manager._notifyAudioGraphRebuilt = async () => {};
    manager.fadeInOutput = () => {};
    const stateChanges = [];
    manager.powerPolicyController = {
      enabled: true,
      getEffectiveState: () => 'SUSPENDED',
      suspendCause: 'no-route',
      handleContextStateChange: payload => stateChanges.push(payload)
    };
    manager.contextManager.audioContext.state = 'running';
    manager.contextManager.resumeForPowerPolicy = async () => {
      calls.push(['context.resumeForPowerPolicy']);
    };
    assert.equal(await manager._doReset(), '');
    assert.deepEqual(stateChanges, [{ state: 'running' }]);
    assert.equal(calls.some(call => call[0] === 'context.resumeForPowerPolicy'), false);
    assert.equal(calls.some(call => call[0] === 'context.resumeAudioContext'), false);
  });

  await withAudioManager({}, async ({ manager }) => {
    manager.initAudio = async () => '';
    manager.initializeAudioWorklet = async () => '';
    manager.rebuildPipeline = async () => '';
    manager._notifyAudioGraphRebuilt = async () => {};
    manager.fadeInOutput = () => {};
    const stateChanges = [];
    manager.powerPolicyController = {
      enabled: true,
      getEffectiveState: () => 'SUSPENDED',
      suspendCause: 'no-route',
      handleContextStateChange: payload => stateChanges.push(payload)
    };
    manager.contextManager.audioContext.state = 'suspended';
    assert.equal(await manager._doReset(), '');
    assert.deepEqual(stateChanges, []);
  });
});

test('Web and Electron input None switch locally only while pipeline configuration is unchanged', async () => {
  const storedMicrophone = {
    inputDeviceId: 'microphone-a',
    inputDeviceLabel: 'Original microphone label',
    outputDeviceId: 'default',
    outputDeviceLabel: 'Original output label'
  };
  const silentWithEquivalentDefaults = {
    inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID,
    inputDeviceLabel: '',
    outputDeviceLabel: 'Updated output label'
  };
  const expectedDefaults = {
    outputDeviceId: 'default',
    audioDriver: 'standard',
    midiInputDeviceKey: '',
    midiOutputDeviceKey: '',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    replayGainMode: 'off',
    replayGainTarget: 'manual',
    replayGainPreampDb: 0,
    replayGainAutoCoverage: 95,
    replayGainPreventClipping: true,
    replayGainPeakCeilingDb: 0,
    replayGainSource: 'library',
    replayGainAnalyzeBeforePlay: false,
    replayGainTagTargetLufs: -18,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const expectedSilentPreferences = { ...expectedDefaults, ...silentWithEquivalentDefaults };
  const expectedMicrophonePreferences = { ...expectedDefaults, ...storedMicrophone };
  const integration = { audioPreferences: storedMicrophone };

  await withAudioManager({
    electronIntegration: integration,
    storedAudioPreferences: storedMicrophone
  }, async ({ calls, manager, storageValues, windowObject }) => {
    windowObject.audioPreferences = storedMicrophone;
    const audioContext = manager.contextManager.audioContext;
    const workletNode = manager.contextManager.workletNode;
    let preferencesAtRequest = null;
    const selection = installSilentInputSelection(manager, calls, {
      inputConfigRevision: 41,
      beforeRequest() {
        preferencesAtRequest = {
          stored: JSON.parse(storageValues.get('effetune_audio_preferences')),
          window: windowObject.audioPreferences,
          integration: windowObject.electronIntegration.audioPreferences
        };
      }
    });
    manager._doReset = async () => {
      calls.push(['manager._doReset']);
      return 'unexpected graph reset';
    };

    assert.equal(await manager.reset(silentWithEquivalentDefaults), '');
    assert.deepEqual(selection.requestedRevisions, [42]);
    assert.deepEqual(preferencesAtRequest, {
      stored: expectedSilentPreferences,
      window: silentWithEquivalentDefaults,
      integration: silentWithEquivalentDefaults
    });
    assert.equal(calls.some(call => call[0] === 'manager._doReset'), false);
    assert.equal(manager.contextManager.audioContext, audioContext);
    assert.equal(manager.contextManager.workletNode, workletNode);
    assert.equal(manager.ioManager.inputSourceNode, null);
    assert.equal(manager.ioManager.silentInputGainNode, selection.silentSource);
    assert.deepEqual(
      JSON.parse(storageValues.get('effetune_audio_preferences')),
      expectedSilentPreferences
    );
    assert.equal(windowObject.audioPreferences, silentWithEquivalentDefaults);
    assert.equal(windowObject.electronIntegration.audioPreferences, silentWithEquivalentDefaults);
  });

  const electronPersistenceCalls = [];
  const electronIntegration = {
    audioPreferences: storedMicrophone,
    async saveAudioPreferences(preferences, options) {
      electronPersistenceCalls.push([preferences, options]);
      this.audioPreferences = preferences;
      window.audioPreferences = preferences;
      return true;
    }
  };
  await withAudioManager({
    electronAPI: {},
    electronIntegration
  }, async ({ calls, manager, windowObject }) => {
    windowObject.audioPreferences = storedMicrophone;
    const selection = installSilentInputSelection(manager, calls, { inputConfigRevision: 73 });
    manager._doReset = async () => {
      calls.push(['manager._doReset']);
      return 'unexpected graph reset';
    };

    assert.equal(await manager.reset(silentWithEquivalentDefaults), '');
    assert.deepEqual(selection.requestedRevisions, [74]);
    assert.deepEqual(electronPersistenceCalls, [[
      silentWithEquivalentDefaults,
      { applyInPlace: 'silent-input' }
    ]]);
    assert.equal(calls.some(call => call[0] === 'manager._doReset'), false);
    assert.equal(manager.ioManager.inputSourceNode, null);
    assert.equal(manager.ioManager.silentInputGainNode, selection.silentSource);
    assert.equal(windowObject.audioPreferences, silentWithEquivalentDefaults);
    assert.equal(windowObject.electronIntegration.audioPreferences, silentWithEquivalentDefaults);
  });

  await withAudioManager({}, async ({ calls, manager, storageValues }) => {
    const silentFromDefault = {
      inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID,
      inputDeviceLabel: ''
    };
    const selection = installSilentInputSelection(manager, calls);
    manager._doReset = async () => {
      calls.push(['manager._doReset']);
      return 'unexpected graph reset';
    };

    assert.equal(await manager.reset(silentFromDefault), '');
    assert.deepEqual(selection.requestedRevisions, [11]);
    assert.equal(calls.some(call => call[0] === 'manager._doReset'), false);
    assert.deepEqual(
      JSON.parse(storageValues.get('effetune_audio_preferences')),
      { ...expectedSilentPreferences, outputDeviceLabel: '' }
    );
  });

  await withAudioManager({
    electronIntegration: { audioPreferences: storedMicrophone },
    storedAudioPreferences: storedMicrophone
  }, async ({ calls, manager, storageValues, windowObject }) => {
    windowObject.audioPreferences = storedMicrophone;
    let storedAtRequest = null;
    const selection = installSilentInputSelection(manager, calls, {
      requestResult: false,
      failureMessage: 'injected silent selection failure',
      beforeRequest() {
        storedAtRequest = storageValues.get('effetune_audio_preferences');
      }
    });
    manager._doReset = async () => {
      calls.push(['manager._doReset']);
      return 'unexpected graph reset';
    };

    assert.match(
      await manager.reset(silentWithEquivalentDefaults),
      /injected silent selection failure/
    );
    assert.deepEqual(selection.requestedRevisions, [11]);
    assert.deepEqual(JSON.parse(storedAtRequest), expectedSilentPreferences);
    assert.equal(calls.some(call => call[0] === 'manager._doReset'), false);
    assert.deepEqual(JSON.parse(storageValues.get('effetune_audio_preferences')), expectedMicrophonePreferences);
    assert.deepEqual(windowObject.audioPreferences, expectedMicrophonePreferences);
    assert.deepEqual(windowObject.electronIntegration.audioPreferences, expectedMicrophonePreferences);
    assert.equal(manager.ioManager.inputSourceNode, selection.liveSource);
  });

  await withAudioManager({
    electronIntegration: { audioPreferences: storedMicrophone },
    storedAudioPreferences: storedMicrophone
  }, async ({ calls, manager, storageValues, windowObject }) => {
    windowObject.audioPreferences = storedMicrophone;
    const selection = installSilentInputSelection(manager, calls, {
      requestResult: false,
      applyBeforeFailure: true,
      failureMessage: 'bookkeeping failed after physical handoff'
    });
    manager._doReset = async () => 'unexpected graph reset';

    assert.equal(await manager.reset(silentWithEquivalentDefaults), '');
    assert.deepEqual(selection.requestedRevisions, [11]);
    assert.deepEqual(
      JSON.parse(storageValues.get('effetune_audio_preferences')),
      expectedSilentPreferences
    );
    assert.equal(windowObject.audioPreferences, silentWithEquivalentDefaults);
    assert.equal(manager.ioManager.inputSourceNode, null);
    assert.equal(manager.ioManager.silentInputGainNode, selection.silentSource);
    assert.equal(calls.some(call => call[0] === 'power.requestReconcile'), true);
  });

  await withAudioManager({
    storedAudioPreferences: {
      ...storedMicrophone,
      sampleRate: 48000
    }
  }, async ({ calls, manager }) => {
    const selection = installSilentInputSelection(manager, calls);
    const graphChangingPreferences = {
      ...silentWithEquivalentDefaults,
      sampleRate: 96000
    };
    manager._doReset = async preferences => {
      calls.push(['manager._doReset', preferences]);
      return '';
    };

    assert.equal(await manager.reset(graphChangingPreferences), '');
    assert.deepEqual(selection.requestedRevisions, []);
    assert.deepEqual(
      calls.filter(call => call[0] === 'manager._doReset'),
      [['manager._doReset', graphChangingPreferences]]
    );
  });
});

test('Web reset applies Player settings changed together with the sample rate before the rebuild', async () => {
  const stored = { inputDeviceId: 'default', sampleRate: 48000 };
  const events = [];
  const uiManager = {
    audioPlayer: {
      async applyGaplessPlaybackPreference(enabled) { events.push(['gapless', enabled]); },
      async applyReplayGainPreference(replayGain) { events.push(['replay-gain', replayGain]); }
    }
  };
  await withAudioManager({ storedAudioPreferences: stored, uiManager }, async ({ manager }) => {
    manager._doReset = async () => { events.push(['rebuild']); return ''; };
    assert.equal(await manager.reset({
      ...stored,
      sampleRate: 96000,
      gaplessPlayback: false,
      replayGainMode: 'track',
      replayGainPreampDb: 3
    }), '');
  });
  assert.deepEqual(events, [
    ['gapless', false],
    ['replay-gain', { mode: 'track', preampDb: 3, preventClipping: true,
      target: 'manual', autoCoverage: 95, peakCeilingDb: 0, source: 'library', analyzeBeforePlay: false }],
    ['rebuild']
  ]);
});

test('fades output with scheduled ramps and immediate fallbacks', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const monitoringMessages = () => calls
      .filter(call => call[0] === 'postMessage' &&
        call[2]?.type === 'setAudioProcessingOverloadMonitoring')
      .map(call => call[2]);
    manager.fadeInOutput(0.1);
    assert.deepEqual(monitoringMessages(), [{
      type: 'setAudioProcessingOverloadMonitoring',
      enabled: true,
      delaySeconds: 0.1,
      headroomMs: 0
    }]);

    // A context that reports a render buffer forwards it as the overrun credit.
    manager.contextManager.audioContext.baseLatency = 0.01;
    manager.fadeInOutput(0.1);
    assert.equal(monitoringMessages().at(-1).headroomMs, 10);
    delete manager.contextManager.audioContext.baseLatency;

    const firstToken = manager.fadeOutOutput(0.2);
    const secondToken = manager.fadeOutOutput(0.2);
    assert.deepEqual(
      monitoringMessages().map(message => message.enabled),
      [true, true, false, false]
    );
    const fadeInRamps = () => calls.filter(call => call[0] === 'param.ramp' && call[2] === 1).length;
    const fadeInCount = fadeInRamps();
    assert.ok(secondToken > firstToken);
    assert.equal(manager.fadeInOutputForToken(firstToken, 0.1), false);
    assert.equal(fadeInRamps(), fadeInCount);
    assert.deepEqual(
      monitoringMessages().map(message => message.enabled),
      [true, true, false, false]
    );
    assert.equal(manager.fadeInOutputForToken(secondToken, 0.1), true);
    assert.equal(fadeInRamps(), fadeInCount + 1);
    assert.deepEqual(
      monitoringMessages().map(message => message.enabled),
      [true, true, false, false, true]
    );
    assert.equal(calls.some(call => call[0] === 'param.ramp' && call[2] === 1), true);
    assert.equal(calls.some(call => call[0] === 'param.ramp' && call[2] === 0), true);
  });

  await withAudioManager({ audioContext: null }, async ({ manager }) => {
    manager.fadeInOutput();
    manager.fadeOutOutput();
  });

  await withAudioManager({ outputGainParamOptions: { throwSchedule: true } }, async ({ calls, manager }) => {
    manager.fadeInOutput();
    assert.equal(manager.ioManager.outputGainNode.gain.value, 1);
    assert.deepEqual(
      calls.find(call => call[0] === 'postMessage' &&
        call[2]?.type === 'setAudioProcessingOverloadMonitoring')?.[2],
      {
        type: 'setAudioProcessingOverloadMonitoring',
        enabled: true,
        delaySeconds: 0,
        headroomMs: 0
      }
    );
    manager.fadeOutOutput();
    assert.equal(manager.ioManager.outputGainNode.gain.value, 0);
  });

  await withAudioManager({ outputGainParamOptions: { throwSchedule: true, throwValueSet: true } }, async ({ manager }) => {
    manager.fadeInOutput();
    manager.fadeOutOutput();
  });
});

test('builds, routes, aligns, selects, and disables parallel blind-test pipelines', async () => {
  await withAudioManager({ audioWorkletNodeOptions: { latencySamples: 320 } }, async ({ calls, manager }) => {
    manager.contextManager.audioContext.renderQuantumSize = 512;
    assert.equal(manager.isParallelActive(), false);
    assert.deepEqual(manager._buildBlindPluginData(null), []);
    const blindData = manager._buildBlindPluginData([
      createPlugin('SectionPlugin', { enabled: false, calls }),
      createPlugin('AlphaPlugin', { id: 'blind-alpha', inputBus: 1, outputBus: 2, channel: 'L', calls })
    ]);
    assert.equal(blindData[1].sampleRate, undefined);
    assert.equal(blindData[1].parameters.sampleRate, 48000);

    manager._registerProcessorsOnWorklet(null, [manager.pipelineA]);
    const workletForDirectRegistration = createWorkletNode('extraWorklet', calls);
    const directNoProcess = createPlugin('BetaPlugin', { id: 'direct-no-process', calls });
    directNoProcess.process = null;
    manager._registerProcessorsOnWorklet(workletForDirectRegistration, [
      null,
      [null],
      [Object.create(null), createPlugin('MissingProcessorPlugin', { id: 'direct-missing', calls }), directNoProcess, directNoProcess]
    ]);
    manager._postBlindPlugins(null, manager.pipelineA);

    manager.contextManager.workletNode.port.latencySamples = 192;
    assert.equal(await manager.enableParallelPipelines('B'), true);
    assert.equal(manager.isParallelActive(), true);
    assert.equal(manager._parallelSelection, 'B');
    assert.equal(manager.contextManager.workletNode.port.outputDelaySamples, 128);
    assert.equal(manager._parallelWorkletB.port.outputDelaySamples, 0);
    manager._parallelWorkletB.port.onmessage({ data: { ignored: true } });
    assert.equal(calls.some(call => call[0] === 'newAudioWorkletNode'), true);
    const auxiliaryWorkletOptions = calls.find(call => call[0] === 'newAudioWorkletNode')?.[2];
    assert.equal(auxiliaryWorkletOptions.processorOptions.maxFrameCount, 512);
    assert.equal(auxiliaryWorkletOptions.channelCountMode, 'explicit');
    assert.equal(auxiliaryWorkletOptions.channelInterpretation, 'discrete');
    assert.equal(calls.some(call => call[0] === 'postMessage' && call[2].type === 'updatePlugins'), true);

    assert.equal(await manager.enableParallelPipelines('A'), true);
    assert.equal(manager._parallelSelection, 'A');

    const source = new FakeNode('playerSource', calls);
    assert.equal(manager.connectSourceToPipeline(source), true);
    const partialFailure = new FakeNode('partialFailure', calls);
    const originalConnect = partialFailure.connect.bind(partialFailure);
    partialFailure.connect = target => {
      if (target === manager._parallelInputTap) throw new Error('parallel input failed');
      return originalConnect(target);
    };
    assert.equal(manager.connectSourceToPipeline(partialFailure), false);
    assert.equal(manager.isSourceConnectedToPipeline(partialFailure), false);
    assert.deepEqual(partialFailure.connections, []);
    assert.ok(calls.filter(call => call[0] === 'disconnect' &&
      call[1] === 'partialFailure').length >= 2);
    manager.setBlindSelection('B', 0.04);
    assert.equal(manager._parallelSelection, 'B');
    assert.equal(await manager.disableParallelPipelines(), true);
    assert.equal(manager.contextManager.workletNode.port.outputDelaySamples, 0);
    assert.equal(manager.isParallelActive(), false);
    assert.equal(manager.connectSourceToPipeline(null), false);
  });

  await withAudioManager({ audioContextOptions: { channelCount: 0, sampleRate: undefined } }, async ({ manager }) => {
    assert.equal(await manager.enableParallelPipelines('A'), true);
    manager.pipelineB = null;
    manager._applyParallelRouting();
    manager.contextManager.audioContext = null;
    assert.equal(manager._buildBlindPluginData([createPlugin('AlphaPlugin')])[0].parameters.sampleRate, null);
    manager.setBlindSelection('A');
  });

  await withAudioManager({ audioContext: null }, async ({ manager }) => {
    assert.equal(await manager.enableParallelPipelines(), false);
  });

  await withAudioManager({ audioWorkletNodeOptions: { throwConstructor: true } }, async ({ manager }) => {
    assert.equal(await manager.enableParallelPipelines(), false);
    assert.equal(manager.isParallelActive(), false);
  });

  await withAudioManager({}, async ({ manager }) => {
    manager._parallelActive = true;
    manager._parallelWorkletB = null;
    manager._applyParallelRouting();
    manager._parallelActive = false;
    manager._applyParallelRouting();
    manager.setBlindSelection('A');
  });
});

test('MediaStream output uses DSP width for power, plugin data and parallel worklets', async () => {
  await withAudioManager({ audioContextOptions: { channelCount: 2 } }, async ({ calls, manager }) => {
    manager.contextManager.outputChannelCount = 4;
    assert.equal(manager.getOutputChannelCount(), 4);
    assert.equal(manager.getPowerChannelFanInBound(), 4);

    const plugin = createPlugin('AlphaPlugin', { id: 'width-check', calls });
    manager._buildBlindPluginData([plugin]);
    assert.equal(calls.find(call => call[0] === 'plugin.getParameters' &&
      call[1] === 'width-check')?.[2].outputChannelCount, 4);

    assert.equal(await manager.enableParallelPipelines('A'), true);
    const workletOptions = calls.find(call => call[0] === 'newAudioWorkletNode')?.[2];
    assert.equal(workletOptions.channelCount, 4);
    assert.deepEqual(workletOptions.outputChannelCount, [4]);
    assert.equal(workletOptions.processorOptions.initialOutputChannelCount, 4);
    await manager.disableParallelPipelines();

    manager.contextManager.outputChannelCount = null;
    assert.equal(manager.getOutputChannelCount(), 2);
    assert.equal(manager.getPowerChannelFanInBound(), 2);
  });
});

test('parallel routing rejects source connection failures and tolerates ramp assignment failures', async () => {
  await withAudioManager({
    sourceNodeOptions: { throwDisconnect: true, throwConnect: true },
    workletNodeOptions: { throwDisconnect: true },
    audioContextOptions: { gainNodeOptions: { throwDisconnect: true } },
    audioWorkletNodeOptions: { nodeOptions: { throwDisconnect: true } }
  }, async ({ manager }) => {
    assert.equal(await manager.enableParallelPipelines('A'), false);
    assert.equal(manager.isParallelActive(), false);
    assert.equal(manager.isParallelProcessing(), false);
    await Promise.resolve();
    assert.equal(manager._hasParallelResources(), false);
    manager.contextManager.workletNode.options.throwConnect = true;
    const badNode = new FakeNode('badSource', [], { throwConnect: true });
    assert.equal(manager.connectSourceToPipeline(badNode), false);
  });

  await withAudioManager({ audioContextOptions: { gainParamOptions: { throwSchedule: true } } }, async ({ manager }) => {
    await manager.enableParallelPipelines('A');
    manager.setBlindSelection('B');
    assert.equal(manager._parallelSelA.gain.value, 0);
    assert.equal(manager._parallelSelB.gain.value, 1);
  });

  await withAudioManager({ audioContextOptions: { gainParamOptions: { throwSchedule: true } } }, async ({ manager }) => {
    await manager.enableParallelPipelines('A');
    manager._parallelSelA.gain.options.throwValueSet = true;
    manager._parallelSelB.gain.options.throwValueSet = true;
    manager.setBlindSelection('B');
  });

  await withAudioManager({}, async ({ manager }) => {
    manager.contextManager.workletNode = null;
    manager.workletNode = createWorkletNode('fallbackWorklet', []);
    const source = new FakeNode('fallbackSource', []);
    assert.equal(manager.connectSourceToPipeline(source), true);
  });

  await withAudioManager({}, async ({ manager }) => {
    const source = manager.ioManager.sourceNode;
    const primary = manager.contextManager.workletNode;
    assert.equal(manager.connectSourceToPipeline(source), true);
    const connect = source.connect.bind(source);
    source.connect = target => {
      if (target === manager._parallelInputTap) {
        throw new Error('parallel tap unavailable');
      }
      return connect(target);
    };

    assert.equal(await manager.enableParallelPipelines('A'), false);
    assert.equal(source.connections.includes(primary), true);
    assert.equal(manager.isSourceConnectedToPipeline(source), true);
  });
});

test('syncs the realtime output keepalive with must-process pipeline state', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const keepaliveStates = [];
    manager.contextManager.setRealtimeOutputKeepaliveEnabled = enabled => {
      keepaliveStates.push(enabled);
      return enabled;
    };
    manager.workletNode = manager.contextManager.workletNode;

    const stateless = createPlugin('AlphaPlugin', { id: 'stateless', calls });
    stateless.temporalCapability = 'stateless';
    manager.pipeline = [stateless];
    manager.commitPowerTopologyMutation({ type: 'updatePlugins', plugins: [] });

    const generator = createPlugin('BetaPlugin', {
      id: 'generator',
      calls,
      parameters: { mix: 100 }
    });
    generator.getTemporalCapability = () => generator.parameters.mix > 0
      ? 'must-process'
      : 'reset-on-resume';
    manager.pipeline = [generator];
    manager.commitPowerTopologyMutation({ type: 'updatePlugins', plugins: [] });

    generator.parameters.mix = 0;
    manager.commitPowerTopologyMutation({ type: 'updatePlugin', plugin: {} });

    generator.parameters.mix = 100;
    manager.masterBypass = true;
    manager.commitPowerTopologyMutation({ type: 'updatePlugins', plugins: [] });

    assert.deepEqual(keepaliveStates, [false, true, false, false]);
  });
});

test('parallel pipelines keep realtime output alive and release it on teardown', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const statelessA = createPlugin('AlphaPlugin', { id: 'stateless-a', calls });
    statelessA.temporalCapability = 'stateless';
    const generatorB = createPlugin('BetaPlugin', { id: 'generator-b', calls });
    generatorB.temporalCapability = 'must-process';
    manager.pipelineA = [statelessA];
    manager.pipelineB = [generatorB];
    manager.currentPipeline = 'A';
    manager.pipeline = manager.pipelineA;

    const keepaliveEvents = [];
    manager.contextManager.setRealtimeOutputKeepaliveEnabled = enabled => {
      const event = [
        'realtimeKeepalive',
        enabled,
        manager._parallelPreparing,
        manager._parallelActive
      ];
      keepaliveEvents.push(event);
      calls.push(event);
      return enabled;
    };

    assert.equal(await manager.enableParallelPipelines('A'), true);
    assert.deepEqual(keepaliveEvents, [
      ['realtimeKeepalive', true, true, false]
    ]);
    assert.equal(manager._parallelBranchSnapshot.pipelineA.requiresRealtimeOutputKeepalive, false);
    assert.equal(manager._parallelBranchSnapshot.pipelineB.requiresRealtimeOutputKeepalive, true);
    const activationKeepaliveIndex = calls.findIndex(call => call === keepaliveEvents[0]);
    assert.ok(calls.findIndex((call, index) => index > activationKeepaliveIndex &&
      call[0] === 'param.ramp' && call[1] === 'outputGain.gain' && call[2] === 1) >
      activationKeepaliveIndex);

    const teardownStartIndex = calls.length;
    assert.equal(await manager.disableParallelPipelines(), true);
    assert.deepEqual(keepaliveEvents, [
      ['realtimeKeepalive', true, true, false],
      ['realtimeKeepalive', false, false, false]
    ]);
    const teardownKeepaliveIndex = calls.findIndex(call => call === keepaliveEvents[1]);
    const teardownDisconnectIndex = calls.findIndex((call, index) =>
      index >= teardownStartIndex && call[0] === 'disconnect' &&
      call[1] === 'worklet:plugin-processor');
    assert.ok(teardownDisconnectIndex >= teardownStartIndex &&
      teardownDisconnectIndex < teardownKeepaliveIndex);
  });
});

test('sets pipeline, master bypass, offline processing, encoding, and event facade methods', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const nextPipeline = [createPlugin('AlphaPlugin', { id: 'new', calls })];
    const rebuildPromise = manager.setPipeline(nextPipeline);
    assert.equal(typeof rebuildPromise.then, 'function');
    await rebuildPromise;

    calls.length = 0;
    manager.workletNode = manager.contextManager.workletNode;
    await manager.setPipeline([createPlugin('AlphaPlugin', { id: 'new', enabled: true, calls })]);
    assert.equal(calls.some(call => call[0] === 'postMessage' && call[2].type === 'updatePlugins'), true);

    manager.workletNode = null;
    await manager.setPipeline(manager.pipeline);
    await manager.setPipeline('not a pipeline');
    await manager.setPipeline(undefined);

    manager.contextManager.audioContext = null;
    manager.workletNode = manager.contextManager.workletNode = createWorkletNode('workletNoSampleRate', calls);
    await manager.setPipeline(manager.pipeline);
    manager.pipeline = null;
    await manager.setPipeline([createPlugin('AlphaPlugin', { id: 'after-null-current', calls })]);

    await manager.setMasterBypass(true);
    assert.equal(manager.masterBypass, true);
    calls.length = 0;
    await manager.setMasterBypass(true);
    assert.equal(calls.length, 0);

    const outputSettings = { format: 'flac', sampleRate: 96000 };
    const processed = await manager.processAudioFile(
      { name: 'input.wav' },
      progress => progress,
      outputSettings
    );
    assert.deepEqual(processed, { type: 'audio/wav' });
    assert.equal(
      calls.find(call => call[0] === 'offline.processAudioFile')[4],
      outputSettings
    );
    manager.cancelProcessing();
    assert.equal(manager.isCancelled, true);

    const received = [];
    const listener = data => received.push(data);
    manager.addEventListener('custom', listener);
    manager.dispatchEvent('custom', { ok: true });
    manager.removeEventListener('custom', listener);
    manager.dispatchEvent('custom', { ok: false });
    assert.deepEqual(received, [{ ok: true }]);
  });

  await withAudioManager({ throwOfflineProcess: true }, async ({ manager }) => {
    await assert.rejects(() => manager.processAudioFile({ name: 'bad.wav' }), /offline failed/);
  });
});

test('waits for a transiently missing active WASM asset until it becomes ready', async () => {
  await withAudioManager({ autoRunTimers: false }, async ({ fakes, manager }) => {
    const primaryWorklet = fakes.workletNode;
    const pluginId = 7;
    const slot = 0;
    const key = manager._wasmAssetKey(pluginId, slot);
    let notifyAssetChange = () => {};
    const descriptor = { operationRevision: 2, payload: new ArrayBuffer(4) };
    const plugin = {
      id: pluginId,
      getWasmAssets: () => new Map([[slot, descriptor]]),
      getWasmAssetRevisionDescriptor: (_slot, revision) =>
        revision === descriptor.operationRevision ? descriptor : null,
      getWasmAssetLastRejection: () => null,
      addWasmAssetSnapshotChangeListener(listener) {
        notifyAssetChange = listener;
        return () => { notifyAssetChange = () => {}; };
      }
    };
    manager._wasmAssetMembershipByNode.set(
      primaryWorklet,
      new Map([[pluginId, plugin]])
    );
    manager._wasmAssetStatesByNode.set(primaryWorklet, new Map([[key, 0]]));
    manager._wasmAssetExpectedRevisionsByNode.set(primaryWorklet, new Map([[key, 1]]));
    manager._wasmAssetExpectedReplayEpochsByNode.set(primaryWorklet, new Map([[key, 0]]));

    let settled = false;
    const waiting = manager.waitForEffectiveActiveWasmAssets(plugin, [slot], {
      primaryWorklet,
      timeoutMs: 1000
    }).then(result => {
      settled = true;
      return result;
    });
    await flushMicrotasks();
    assert.equal(settled, false);

    manager._wasmAssetStatesByNode.get(primaryWorklet).set(key, 3);
    manager._wasmAssetExpectedRevisionsByNode.get(primaryWorklet).set(key, 2);
    notifyAssetChange();
    const result = await waiting;
    assert.equal(result.ready, true);
    assert.equal(result.assets.get(slot), descriptor);
  });
});

test('device settings changes keep Browser playback selected while rebuilding the graph', async () => {
  let resets = 0;
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    ioManager: { browserInput: { selected: true } },
    _doReset: async () => { resets++; return ''; }
  });
  await withGlobals({ window: { electronAPI: {}, audioPreferences: { inputDeviceId: 'old' } } }, async () => {
    assert.equal(await manager._executeReset({ inputDeviceId: 'new' }), '');
    assert.equal(resets, 1);
    assert.equal(manager.ioManager.browserInput.selected, true);
  });
});


test('explicit WASM asset readiness follows an active B owner and invalidates changed or removed B targets', async () => {
  await withAudioManager({ autoRunTimers: false }, async ({ fakes, manager, calls }) => {
    const primary = fakes.workletNode;
    const secondary = createWorkletNode('midiSecondary', calls);
    manager._parallelActive = true;
    manager._parallelWorkletB = secondary;
    const prepare = (node, id, state) => {
      const key = manager._wasmAssetKey(id, 0);
      const descriptor = { operationRevision: 1, payload: new ArrayBuffer(4) };
      let notify = () => {};
      const plugin = { id,
        getWasmAssets: () => new Map([[0, descriptor]]),
        getWasmAssetRevisionDescriptor: () => descriptor,
        addWasmAssetSnapshotChangeListener(listener) { notify = listener; return () => { notify = () => {}; }; }
      };
      manager._wasmAssetMembershipByNode.set(node, new Map([[id, plugin]]));
      manager._wasmAssetStatesByNode.set(node, new Map([[key, state]]));
      manager._wasmAssetExpectedRevisionsByNode.set(node, new Map([[key, 1]]));
      manager._wasmAssetExpectedReplayEpochsByNode.set(node, new Map([[key, 0]]));
      return { key, plugin, notify: () => notify() };
    };
    const a = prepare(primary, 8, 3);
    assert.equal((await manager.waitForEffectiveActiveWasmAssets(a.plugin, [0])).ready, true);
    const ready = prepare(secondary, 7, 3);
    assert.equal((await manager.waitForEffectiveActiveWasmAssets(ready.plugin, [0], { primaryWorklet: secondary })).ready, true);
    const pending = prepare(secondary, 7, 2);
    let settled = false;
    const waiting = manager.waitForEffectiveActiveWasmAssets(pending.plugin, [0], { primaryWorklet: secondary })
      .then(result => { settled = true; return result; });
    await flushMicrotasks();
    assert.equal(settled, false);
    manager._wasmAssetStatesByNode.get(secondary).set(pending.key, 3);
    pending.notify();
    assert.equal((await waiting).ready, true);
    const swapped = prepare(secondary, 7, 2);
    const swapWait = manager.waitForEffectiveActiveWasmAssets(swapped.plugin, [0], { primaryWorklet: secondary });
    manager._wasmAssetMembershipByNode.set(secondary, new Map([[7, { id: 7 }]]));
    swapped.notify();
    assert.equal((await swapWait).stale, true);
    const removed = prepare(secondary, 7, 2);
    const removeWait = manager.waitForEffectiveActiveWasmAssets(removed.plugin, [0], { primaryWorklet: secondary });
    manager._parallelActive = false;
    manager._parallelWorkletB = null;
    manager.dispatchEvent('parallelInvalidated', { reason: 'removed' });
    const removal = await removeWait;
    assert.equal(removal.ready, false);
    assert.equal(removal.stale, true);
    assert.equal((await manager.waitForEffectiveActiveWasmAssets(a.plugin, [0])).ready, true);
  });
});

test('network output port, local delay and requester reach the primary worklet and follow its recreation', async () => {
  await withAudioManager({}, async ({ calls, manager }) => {
    const primaryPort = manager.contextManager.workletNode.port;
    const transfers = [];
    const originalPost = primaryPort.postMessage.bind(primaryPort);
    primaryPort.postMessage = (message, transfer) => {
      transfers.push(transfer);
      originalPost(message);
    };
    const sendPort = { closed: 0, close() { this.closed++; } };
    manager.setNetworkOutputPort(sendPort);
    assert.deepEqual(calls.at(-1), ['postMessage', 'workletA', { type: 'setNetworkOutputPort', port: sendPort }]);
    assert.deepEqual(transfers.at(-1), [sendPort], 'the MessagePort is transferred');
    assert.equal(sendPort.closed, 0);
    manager.setNetworkOutputPort(null);
    assert.deepEqual(calls.at(-1), ['postMessage', 'workletA', { type: 'setNetworkOutputPort', port: null }]);
    assert.deepEqual(transfers.at(-1), []);

    manager.dspPipelineLatencySamples = 100;
    assert.equal(manager.getTotalPipelineLatencySamples(), 100);
    manager.setNetworkOutputLocalDelay(true, 10);
    assert.deepEqual(calls.at(-1), ['postMessage', 'workletA', { type: 'setNetworkOutputLocalDelay', active: true, delayMs: 10, localEnabled: true, requestId: 1 }]);
    acknowledgeNetworkDelay(manager, 480);
    assert.equal(manager.getTotalPipelineLatencySamples(), 580, 'L0 adds 10 ms at 48 kHz');
    manager.setNetworkOutputLocalDelay(false, 10);
    acknowledgeNetworkDelay(manager, 0);
    assert.equal(manager.getTotalPipelineLatencySamples(), 100);
    manager.setNetworkOutputLocalDelay(true, Number.NaN);
    assert.deepEqual(calls.at(-1)[2], { type: 'setNetworkOutputLocalDelay', active: true, delayMs: 0, localEnabled: true, requestId: 3 });

    let requested = 0;
    manager.setNetworkOutputPortRequester(() => requested++);
    assert.equal(requested, 1, 'an existing primary worklet is requested immediately');

    manager.setNetworkOutputLocalDelay(true, 20, false);
    const delayMessages = () => manager.workletNode.port.messages
      .filter(message => message.type === 'setNetworkOutputLocalDelay');
    const postedBefore = primaryPort.messages.filter(message => message.type === 'setNetworkOutputLocalDelay').length;
    assert.equal(await manager.initializeAudioWorklet(), '');
    assert.equal(delayMessages().length, postedBefore + 1, 'the held L0 delay is resent once');
    assert.deepEqual(delayMessages().at(-1), { type: 'setNetworkOutputLocalDelay', active: true, delayMs: 20, localEnabled: false, requestId: 4 });
    assert.equal(requested, 2, 'a new primary worklet asks for a fresh port');

    manager.setNetworkOutputPortRequester(null);
    assert.equal(await manager.initializeAudioWorklet(), '');
    assert.equal(requested, 2);
  });

  await withAudioManager({ workletNode: null }, async ({ manager }) => {
    const sendPort = { closed: 0, close() { this.closed++; } };
    manager.setNetworkOutputPort(sendPort);
    assert.equal(sendPort.closed, 1, 'without a primary worklet the port is closed');
    let requested = 0;
    manager.setNetworkOutputPortRequester(() => requested++);
    assert.equal(requested, 0, 'nothing to request until a primary worklet exists');
  });
});

test('the Double-Blind Test pauses network output sending and keeps the L0 delay on both worklets', async () => {
  await withAudioManager({}, async ({ manager }) => {
    manager.setNetworkOutputLocalDelay(true, 10);
    const primaryMessages = manager.contextManager.workletNode.port.messages;
    assert.equal(await manager.enableParallelPipelines('B'), true);
    const branchMessages = manager._parallelWorkletB.port.messages;
    const delayMessages = messages => messages.filter(message => message.type === 'setNetworkOutputLocalDelay');
    assert.deepEqual(delayMessages(branchMessages), [{ type: 'setNetworkOutputLocalDelay', active: true, delayMs: 10, localEnabled: true, requestId: 1 }]);
    assert.deepEqual(primaryMessages.filter(message => message.type === 'setNetworkOutputSendPaused'),
      [{ type: 'setNetworkOutputSendPaused', paused: true }]);
    manager.setNetworkOutputLocalDelay(true, 30, false);
    const changed = { type: 'setNetworkOutputLocalDelay', active: true, delayMs: 30, localEnabled: false, requestId: 2 };
    assert.deepEqual(delayMessages(branchMessages).at(-1), changed, 'a change during the test reaches branch B');
    assert.deepEqual(delayMessages(primaryMessages).at(-1), changed, 'and the primary');
    assert.equal(await manager.disableParallelPipelines(), true);
    assert.deepEqual(primaryMessages.filter(message => message.type === 'setNetworkOutputSendPaused'),
      [{ type: 'setNetworkOutputSendPaused', paused: true }, { type: 'setNetworkOutputSendPaused', paused: false }]);
  });
});

test('a failed Double-Blind Test start resumes network output sending on the primary worklet', async () => {
  await withAudioManager({
    sourceNodeOptions: { throwConnect: true }
  }, async ({ manager }) => {
    manager.setNetworkOutputLocalDelay(true, 10);
    const primaryMessages = manager.contextManager.workletNode.port.messages;
    assert.equal(await manager.enableParallelPipelines('A'), false);
    assert.deepEqual(primaryMessages.filter(message => message.type === 'setNetworkOutputSendPaused'),
      [{ type: 'setNetworkOutputSendPaused', paused: true }, { type: 'setNetworkOutputSendPaused', paused: false }],
      'the teardown that follows the failure resumes sending');
  });
});

function acknowledgeNetworkDelay(manager, localDelaySamples) {
  manager.handleWorkletMessage({ data: { type: 'networkDelayApplied',
    requestId: manager._networkOutputLocalDelay.requestId, localDelaySamples } }, manager.contextManager.workletNode);
}

test('visual sync uses the shared network target with this computer off and counts the output delay once', async () => {
  await withAudioManager({}, async ({ manager }) => {
    const primary = manager.contextManager.workletNode;
    manager.visualSyncEnabled = true;
    manager.visualizerSourcesByTap.set('viz-1', { tapId: 'viz-1', type: 'LevelMeterPlugin', params: {} });
    manager._appliedOutputDelayFrames.set(primary, 4800);
    manager.visualSyncDelayFrames = 4800;
    const corrected = manager._resolveVisualSyncDue('viz-1', 96000);
    assert.equal(corrected, 2100, 'the applied output delay (100 ms at 48 kHz) is added while L0 is inactive');
    manager.setNetworkOutputLocalDelay(true, 2300, false, 2000);
    acknowledgeNetworkDelay(manager, 110400);
    manager.networkPaths = { localDelaySamples: 110400 };
    assert.equal(manager._resolveVisualSyncDue('viz-1', 96000), 4100, 'a tap before the output delay counts both stages');
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'network' }), 4100,
      'the send tap already includes the output delay');
    assert.equal(manager._resolveVisualSyncDue('viz-1', 211200, undefined, { visualizerTapStage: 'local' }), null,
      'a packet from the old local tap does not get scheduled on the shared timeline');
    manager.networkRoute = { receiveActive: true, localDelaySamples: 110400 };
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'network' }), 4400,
      'a receive-only session uses its local delay because rebroadcast is disabled');
    manager.networkRoute = null;
    const context = manager.contextManager.audioContext;
    context.getOutputTimestamp = () => { throw new Error('the shared target uses the render clock'); };
    assert.equal(manager._visualSyncNow(), context.currentTime * 1000);
    manager.visualSyncEnabled = false;
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'network' }), null);
    manager.visualSyncEnabled = true;
    manager.setNetworkOutputLocalDelay(false, 0);
    acknowledgeNetworkDelay(manager, 0);
    manager.networkPaths = { localDelaySamples: 0 };
    assert.equal(manager._resolveVisualSyncDue('viz-1', 96000), corrected, 'releasing L0 restores the correction');
  });
});

test('output visualizer uses its capture stage when marker paths are active', async () => {
  await withAudioManager({}, async ({ manager }) => {
    manager.visualSyncEnabled = true;
    manager.setNetworkOutputLocalDelay(true, 2000, true, 2000);
    acknowledgeNetworkDelay(manager, 96000);
    manager.visualizerSourcesByTap.set('viz-1', { tapId: 'viz-1', type: 'LevelMeterPlugin', params: {} });
    manager.networkRoute = { sendId: 1, receiveId: null, revision: 4 };
    manager.networkPaths = { revision: 4, outputDelaySamples: 4800, localDelaySamples: 96000, taps: {} };
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'network' }), 4100);
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'local' }), null);
    // Final PCM includes an effect after the intermediate send and follows the local path.
    manager.networkPaths.tapRevision = 8;
    manager.networkPaths.taps = { 1: { input: { localSamples: 240, networkSamples: 0 } },
      2: { output: { localSamples: 0, networkSamples: null } } };
    manager.networkPaths.send = manager.networkPaths.taps[1].input;
    manager.setNetworkOutputLocalDelay(true, 0, false, 2000);
    acknowledgeNetworkDelay(manager, 0);
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'send' }), 4100);
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'network' }), null);
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'pipeline' }), null);
    // With every target off, the send tap still reaches this computer after downstream effects, output delay and L0.
    manager.setNetworkOutputLocalDelay(true, 0, true, 0);
    acknowledgeNetworkDelay(manager, 0);
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'send' }),
      (100800 + 240 + 4800 + 96000) / 48);
    manager.setNetworkOutputLocalDelay(true, 2000, true, 2000);
    acknowledgeNetworkDelay(manager, 96000);
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'send' }), 4100);
    assert.equal(manager._resolveVisualSyncDue('viz-1', 100800, undefined, { visualizerTapStage: 'network' }), 4100);
  });
});

test('opening Visualizer during Live Audio Send queues the first analyzer frame until the shared target', async () => {
  await withAudioManager({ autoRunTimers: false }, async ({ manager }) => {
    const hub = manager.telemetryHub;
    const primary = manager.contextManager.workletNode;
    const context = manager.contextManager.audioContext;
    manager.visualSyncEnabled = true;
    hub.setVisualSyncResolver((...args) => manager._resolveVisualSyncDue(...args));
    manager.setNetworkOutputLocalDelay(true, 2300, true, 2000);
    acknowledgeNetworkDelay(manager, 110400);
    manager.handleWorkletMessage({ data: { type: 'networkRoute', sendId: 1, generation: 0, revision: 4 } }, primary);
    manager.handleWorkletMessage({ data: { type: 'networkPaths', revision: 4, outputDelaySamples: 4800,
      localDelaySamples: 110400, send: { localSamples: 0, networkSamples: 0 }, taps: {} } }, primary);

    const tapId = 0xf0000000;
    const delivered = [];
    let dispatch;
    hub.schedule = callback => { dispatch = callback; return 1; };
    hub.cancel = () => {};
    manager.setVisualizerSources([{ tapId, type: 'LevelMeterPlugin' }]);
    hub.subscribe(tapId, 1, frame => delivered.push(frame.tapId));
    const packet = new ArrayBuffer(TELEMETRY_HEADER_BYTES);
    const view = new DataView(packet);
    view.setUint16(0, 1, true);
    view.setUint16(2, 1, true);
    view.setUint32(4, tapId, true);
    context.currentTime = 10;
    manager.handleWorkletMessage({ data: { type: 'dspTelemetry', packet, bytes: packet.byteLength, recycle: false,
      endFrame: 480000, routeRevision: 4, visualizerTapStage: 'send' } }, primary);
    assert.deepEqual(delivered, []);
    assert.equal(hub.visualSyncQueue[0].due, 12000);
    context.currentTime = 11.999;
    dispatch();
    assert.deepEqual(delivered, []);
    context.currentTime = 12;
    dispatch();
    assert.deepEqual(delivered, [tapId]);
  });
});

test('legacy network trim updates retain queued visual measurements', async () => {
  await withAudioManager({}, async ({ manager }) => {
    const primary = manager.contextManager.workletNode;
    let cleared = 0;
    manager.telemetryHub.clearVisualSyncQueue = () => { cleared++; };
    manager.handleWorkletMessage({ data: { type: 'networkRoute', generation: 0, revision: 4 } }, primary);
    const paths = { type: 'networkPaths', revision: 4, outputDelaySamples: 0,
      localDelaySamples: 0, localDelayRevision: 1, taps: {} };
    manager.handleWorkletMessage({ data: paths }, primary);
    const before = cleared;
    manager.handleWorkletMessage({ data: { ...paths, localDelaySamples: 480, localDelayRevision: 2 } }, primary);
    assert.equal(cleared, before);
    manager.handleWorkletMessage({ data: { ...paths, outputDelaySamples: 128 } }, primary);
    assert.equal(cleared, before + 1);
  });
});

test('applied network timing follows worklet acknowledgements, including queued status and Player speed', async () => {
  await withAudioManager({}, async ({ manager }) => {
    const primary = manager.contextManager.workletNode;
    manager.visualSyncEnabled = true;
    manager.visualizerSourcesByTap.set(7, { tapId: 7, type: 'LevelMeterPlugin', params: {} });
    manager.setNetworkOutputLocalDelay(true, 2300, true, 2000, 1);
    const first = manager._networkOutputLocalDelay.requestId;
    manager.setNetworkOutputLocalDelay(true, 3400, true, 3000, 2);
    const second = manager._networkOutputLocalDelay.requestId;
    assert.equal(manager.getTotalPipelineLatencySamples(), 0);
    manager.handleWorkletMessage({ data: { type: 'networkDelayApplied', requestId: first, localDelaySamples: 110400 } }, primary);
    assert.equal(manager.getTotalPipelineLatencySamples(), 110400);
    assert.equal(manager._resolveVisualSyncDue(7, 96000), 4000);
    assert.equal(manager.getAudiblePlaybackPosition(10, 2), 5.4);
    manager.handleWorkletMessage({ data: { type: 'networkDelayApplied', requestId: second, localDelaySamples: 163200 } }, primary);
    assert.equal(manager._resolveVisualSyncDue(7, 96000), 5000);
    assert.equal(manager.getAudiblePlaybackPosition(10, 2), 3.2);
    manager.handleWorkletMessage({ data: { type: 'networkDelayApplied', requestId: first, localDelaySamples: 110400 } }, primary);
    assert.equal(manager.getTotalPipelineLatencySamples(), 163200);
  });
});

test('disabled Network Output with a Send marker retains the local visual clock', async () => {
  await withAudioManager({}, async ({ manager }) => {
    manager.visualSyncEnabled = true;
    manager.visualizerSourcesByTap.set(7, { tapId: 7, type: 'LevelMeterPlugin', params: {} });
    const context = manager.contextManager.audioContext;
    context.currentTime = 4;
    context.getOutputTimestamp = () => ({ contextTime: 3, performanceTime: performance.now() });
    const baselineClock = manager._visualSyncNow();
    const baselineDue = manager._resolveVisualSyncDue(7, 96000);
    manager.networkRoute = { sendId: 10, receiveId: null, receiveActive: false };
    assert.ok(Math.abs(manager._visualSyncNow() - baselineClock) < 1);
    assert.equal(manager._resolveVisualSyncDue(7, 96000), baselineDue);
  });
});

test('Live Audio Send schedules upstream analyzers against the shared target before receiver feedback', async () => {
  await withAudioManager({}, async ({ manager }) => {
    class AnalogMeterPlugin {}
    manager.visualSyncEnabled = true;
    manager.pipeline = [Object.assign(new AnalogMeterPlugin(), { id: 2, md: 'VU' })];
    manager.dspLatencyTaps = { 2: { output: 4800 } };
    const primary = manager.contextManager.workletNode;
    manager.handleWorkletMessage({ data: { type: 'networkRoute', sendId: 1, generation: 0, revision: 4 } }, primary);
    manager.handleWorkletMessage({ data: { type: 'networkPaths', revision: 4, outputDelaySamples: 4800,
      localDelaySamples: 110400, taps: { 2: { output: { localSamples: 4800, networkSamples: 480 } } } } }, primary);
    assert.equal(manager.networkPaths.revision, 4);
    manager.setNetworkOutputLocalDelay(true, 2300, true, 2000);
    acknowledgeNetworkDelay(manager, 110400);
    assert.equal(manager._resolveVisualSyncDue(2, 96000), 4010, 'use the path to Live Audio Send even with local output enabled');
    manager.setNetworkOutputLocalDelay(true, 0, false, 2000);
    assert.equal(manager._resolveVisualSyncDue(2, 96000), 4010, 'local muting and missing receiver feedback do not advance the meter');
    const timing = { version: 1, generation: 0, frameIndex: 0, captureEndFrame: 96000,
      windowAgeFrames: 480, completionFrames: 0, tapDelayFrames: 4800 };
    assert.equal(manager._resolveVisualSyncDue(2, 96128, 'spectrumOverlay', { timing }), 4000,
      'the overlay uses its exact capture time and the path to the send point');
  });
});

test('telemetry lead is the analysis age under visual sync and everything downstream of the tap otherwise', async () => {
  await withAudioManager({}, async ({ manager }) => {
    class RhythmAnalyzerPlugin {}
    manager.contextManager.audioContext.outputLatency = 0.01;
    manager.pipeline = [Object.assign(new RhythmAnalyzerPlugin(), { id: 2 })];
    manager.dspLatencyTaps = { 2: { input: 24000, output: 24000 } };
    manager.dspPipelineLatencySamples = 30000;
    manager._appliedOutputDelayFrames.set(manager.contextManager.workletNode, 4800);
    assert.equal(manager.getTelemetryLeadSeconds(2), (24000 + 4800 + 480) / 48000,
      'downstream plugins, the output delay and the device, without the upstream latency');
    manager.visualSyncEnabled = true;
    manager.visualSyncDelayFrames = 4800;
    assert.equal(manager.getTelemetryLeadSeconds(2), 768 / 48000, 'held frames lead only by the onset analysis');
    assert.equal(manager.getTelemetryLeadSeconds(99), 0, 'an unknown tap has no lead');
  });
});

test('6 seconds of network visual sync draws continuously and same-delay resync clears old frames', async () => {
  await withAudioManager({}, async ({ manager }) => {
    const hub = manager.telemetryHub;
    const context = manager.contextManager.audioContext;
    const delivered = [];
    let timer;
    hub.schedule = (callback, delay) => { timer = { callback, due: hub.now() + delay }; return 1; };
    hub.cancel = () => { timer = null; };
    manager.visualizerSourcesByTap.set(7, { tapId: 7, type: 'LevelMeterPlugin', params: {} });
    hub.subscribe(7, 1, frame => delivered.push(frame.payload.getUint32(0, true)));
    manager.visualSyncEnabled = true;
    hub.setVisualSyncResolver((...args) => manager._resolveVisualSyncDue(...args));
    manager.setNetworkOutputLocalDelay(true, 8000, false, 6000, 1);
    acknowledgeNetworkDelay(manager, 384000);
    manager.networkPaths = { localDelaySamples: 0 };

    const tick = index => {
      context.currentTime = index / 60;
      if (timer?.due <= hub.now() + 1e-8) timer.callback();
    };
    const send = index => {
      const packet = new ArrayBuffer(TELEMETRY_HEADER_BYTES + 4);
      const view = new DataView(packet);
      view.setUint16(0, 1, true);
      view.setUint16(2, 1, true);
      view.setUint32(4, 7, true);
      view.setUint16(12, 4, true);
      view.setUint32(TELEMETRY_HEADER_BYTES, index, true);
      hub.handleMessage({ type: 'dspTelemetry', packet, bytes: packet.byteLength, recycle: false,
        endFrame: index * 800, visualizerTapStage: 'network' });
    };
    for (let index = 0; index < 900; index++) {
      tick(index);
      send(index);
      assert.ok(Math.abs(delivered.length - Math.max(0, index - 359)) <= 1, 'frames continue arriving at 60 Hz');
    }
    assert.deepEqual(delivered, Array.from({ length: delivered.length }, (_, index) => index));
    assert.equal(hub.getStats().visualSyncDropped, 0);
    const count = delivered.length;
    assert.ok(hub.visualSyncQueue.length > 256);

    manager.setNetworkOutputLocalDelay(true, 8000, false, 6000, 2);
    acknowledgeNetworkDelay(manager, 384000);
    assert.equal(hub.visualSyncQueue.length, 0);
    assert.equal(timer, null);
    tick(900);
    send(900);
    tick(1259);
    assert.equal(delivered.length, count, 'no frame from the previous stream was drawn after resync');
    tick(1260);
    assert.deepEqual(delivered.slice(count), [900]);
  });
});
