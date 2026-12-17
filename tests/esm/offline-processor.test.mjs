import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';

import { AudioEncoder } from '../../js/audio/audio-encoder.js';
import { OfflineProcessor } from '../../js/audio/offline-processor.js';
import { decodeDspPipelineDescriptor } from '../../js/audio/dsp-pipeline-descriptor.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { instantiateDsp } from '../../js/audio/dsp-wasm-loader.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { compileAcceptanceInstrument, createAcceptanceCostWorkerPool } from '../helpers/sfz-native-acceptance.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class SectionPlugin {
  constructor(enabled = true) {
    this.id = `section-${enabled}`;
    this.enabled = enabled;
  }
}

function createConsole(calls) {
  return {
    ...console,
    warn(...args) {
      calls.push(['consoleWarn', ...args]);
    },
    error(...args) {
      calls.push(['consoleError', ...args]);
    }
  };
}

async function withOfflineGlobals(options, callback) {
  const calls = [];
  const performanceValues = [...(options.performanceValues ?? [20, 40, 60, 80, 100])];

  return withGlobals({
    window: options.window,
    console: createConsole(calls),
    performance: {
      now() {
        const value = performanceValues.length > 0 ? performanceValues.shift() : 1000;
        calls.push(['performanceNow', value]);
        return value;
      }
    },
    requestAnimationFrame(callbackFn) {
      calls.push(['requestAnimationFrame']);
      callbackFn();
      return calls.length;
    },
    setTimeout(callbackFn, delay) {
      calls.push(['setTimeout', delay]);
      callbackFn();
      return calls.length;
    }
  }, async () => callback({ calls }));
}

function createAudioBuffer(channelValues, sampleRate = 48000) {
  const channels = channelValues.map(values => Float32Array.from(values));
  return {
    numberOfChannels: channels.length,
    length: channels[0]?.length ?? 0,
    sampleRate,
    getChannelData(index) {
      return channels[index];
    }
  };
}

function createGeneratedAudioBuffer(numberOfChannels, length, sampleRate = 48000) {
  const channels = Array.from({ length: numberOfChannels }, (_, channelIndex) =>
    Array.from({ length }, (_, sampleIndex) => channelIndex + sampleIndex / 100)
  );
  return createAudioBuffer(channels, sampleRate);
}

function createMutableAudioBuffer(numberOfChannels, length, sampleRate) {
  return createAudioBuffer(
    Array.from({ length: numberOfChannels }, () => Array.from({ length }, () => 0)),
    sampleRate
  );
}

function createOfflineContext(calls, options = {}) {
  const context = {
    destination: { id: 'destination' },
    createdBuffers: [],
    sourceNode: null,
    createBuffer(numberOfChannels, length, sampleRate) {
      calls.push(['createBuffer', numberOfChannels, length, sampleRate]);
      const buffer = createMutableAudioBuffer(numberOfChannels, length, sampleRate);
      context.createdBuffers.push(buffer);
      return buffer;
    },
    createBufferSource() {
      calls.push(['createBufferSource']);
      context.sourceNode = {
        buffer: null,
        connect(destination) {
          calls.push(['sourceConnect', destination]);
        },
        start() {
          calls.push(['sourceStart']);
          if (options.startError) throw options.startError;
        },
        disconnect() {
          calls.push(['sourceDisconnect']);
          if (options.sourceDisconnectError) throw options.sourceDisconnectError;
        }
      };
      return context.sourceNode;
    },
    async startRendering() {
      calls.push(['startRendering']);
      if (options.renderError) throw options.renderError;
      if ('renderedBuffer' in options) return options.renderedBuffer;
      return context.sourceNode?.buffer;
    }
  };
  return context;
}

function createHarness(calls, options = {}) {
  const offlineContexts = [];
  const audioBuffer = options.audioBuffer ?? createGeneratedAudioBuffer(2, 4);
  const encoded = [];
  const contextManager = {
    audioContext: {
      async decodeAudioData(arrayBuffer) {
        calls.push(['decodeAudioData', arrayBuffer.byteLength]);
        if (options.decodeError) throw options.decodeError;
        return audioBuffer;
      },
      createBuffer(numberOfChannels, length, sampleRate) {
        calls.push(['createAudioBuffer', numberOfChannels, length, sampleRate]);
        return createMutableAudioBuffer(numberOfChannels, length, sampleRate);
      }
    },
    createOfflineContext(numberOfChannels, length, sampleRate) {
      calls.push(['createOfflineContext', numberOfChannels, length, sampleRate]);
      if (options.createOfflineContextError) throw options.createOfflineContextError;
      const context = createOfflineContext(calls, options.offlineContextOptions);
      offlineContexts.push(context);
      return context;
    }
  };
  const audioEncoder = options.audioEncoder ?? {
    encodeWAV(buffer) {
      calls.push(['encodeWAV', buffer.length, buffer.numberOfChannels]);
      const result = { encodedBuffer: buffer, index: encoded.length };
      encoded.push(result);
      return result;
    }
  };
  const file = {
    async arrayBuffer() {
      calls.push(['arrayBuffer']);
      if (options.arrayBufferError) throw options.arrayBufferError;
      assert.equal(processorRef?.isProcessing(), true);
      return new ArrayBuffer(options.arrayBufferLength ?? 8);
    }
  };

  let processorRef = null;
  const processor = new OfflineProcessor(
    contextManager,
    audioEncoder,
    options.offlineProcessorOptions
  );
  processorRef = processor;
  return { processor, file, encoded, offlineContexts };
}

function createPlugin(calls, options = {}) {
  class OfflineTestPlugin {}
  const plugin = new OfflineTestPlugin();
  plugin.id = options.id ?? 'plugin';
  plugin.enabled = options.enabled ?? true;
  plugin.inputBus = options.inputBus;
  plugin.outputBus = options.outputBus;
  plugin.channel = options.channel;

  if (!options.noGetParameters) {
    let callIndex = 0;
    plugin.getParameters = ({ sampleRate }) => {
      const parameters = typeof options.parameters === 'function'
        ? options.parameters(callIndex, sampleRate)
        : (options.parameters ?? {});
      calls.push(['getParameters', plugin.id, callIndex, sampleRate, parameters]);
      callIndex++;
      return parameters;
    };
  }

  plugin.executeProcessor = (context, buffer, parameters, currentTime) => {
    calls.push([
      'executeProcessor',
      plugin.id,
      buffer.length,
      parameters.channelCount,
      parameters.blockSize,
      parameters.initialized,
      currentTime
    ]);
    if (options.throwOnExecute) throw options.throwOnExecute;
    if (options.execute) {
      return options.execute(context, buffer, parameters, currentTime);
    }
    return buffer;
  };

  return plugin;
}

function createFakeDspBinding(calls, options = {}) {
  const floatCapacity = 8 * 128;
  const combined = new Float32Array(floatCapacity);
  const buses = new Map([
    [0, combined],
    [1, new Float32Array(floatCapacity)],
    [2, new Float32Array(floatCapacity)],
    [3, new Float32Array(floatCapacity)],
    [4, new Float32Array(floatCapacity)]
  ]);
  const scratch = {
    allChannels: new Float32Array(floatCapacity),
    mixing: new Float32Array(floatCapacity),
    stereo: new Float32Array(2 * 128),
    mono: new Float32Array(128)
  };
  const pointerViews = new Map();
  const parameters = new Map();
  const instances = new Map();
  let descriptorNodes = [];
  let nextInstanceId = 1;
  let nextPointer = 4096;
  let parameterCallCount = 0;

  const binding = {
    live: true,
    createEngine() {
      calls.push(['dspCreateEngine']);
      return options.createEngineResult ?? 1;
    },
    prepare(sampleRate, channels, frames, ringBytes) {
      calls.push(['dspPrepare', sampleRate, channels, frames, ringBytes]);
      return options.prepareStatus ?? 0;
    },
    getArenaViews() {
      calls.push(['dspGetArenaViews']);
      if (typeof options.getArenaViews === 'function') {
        return options.getArenaViews({ combined, buses, scratch });
      }
      return { combined, buses, scratch };
    },
    createInstance(typeName) {
      calls.push(['dspCreateInstance', typeName]);
      const createResult = typeof options.createInstanceResult === 'function'
        ? options.createInstanceResult(typeName)
        : options.createInstanceResult;
      if (createResult === 0) return 0;
      const instanceId = nextInstanceId++;
      instances.set(instanceId, typeName);
      return instanceId;
    },
    destroyInstance(instanceId) {
      calls.push(['dspDestroyInstance', instanceId]);
      instances.delete(instanceId);
    },
    instanceSetParams(instanceId, packed, hash) {
      parameterCallCount++;
      calls.push(['dspSetParams', instanceId, [...packed], hash]);
      const status = typeof options.parameterStatus === 'function'
        ? options.parameterStatus(parameterCallCount, instanceId, packed)
        : (options.parameterStatus ?? 0);
      if (status === 0) parameters.set(instanceId, new Float32Array(packed));
      return status;
    },
    instanceSetParamBytes(instanceId, packed, hash) {
      calls.push(['dspSetParamBytes', instanceId, [...packed], hash]);
      return options.paramBytesStatus ?? 0;
    },
    instanceSetAsset(instanceId, slot, payload, descriptor, formatTag) {
      calls.push([
        'dspSetAsset', instanceId, slot, payload.byteLength,
        descriptor.processingChannels, formatTag
      ]);
      return typeof options.assetStatus === 'function'
        ? options.assetStatus(instanceId, slot, payload, descriptor, formatTag)
        : (options.assetStatus ?? 0);
    },
    instanceAssetState(instanceId, slot) {
      calls.push(['dspAssetState', instanceId, slot]);
      return typeof options.assetState === 'function'
        ? options.assetState(instanceId, slot)
        : (options.assetState ?? 3);
    },
    resetInstance(instanceId) {
      calls.push(['dspResetInstance', instanceId]);
      return typeof options.resetStatus === 'function'
        ? options.resetStatus(instanceId)
        : (options.resetStatus ?? 0);
    },
    pointerForArenaView(view) {
      const pointer = nextPointer;
      nextPointer += view.byteLength + 16;
      pointerViews.set(pointer, view);
      calls.push(['dspPointerForArenaView', view.length, pointer]);
      return options.pointerUnavailable ? null : pointer;
    },
    instanceProcess(instanceId, pointer, channels, frames, time) {
      calls.push(['dspInstanceProcess', instanceId, channels, frames, time]);
      const view = pointerViews.get(pointer);
      const status = typeof options.instanceProcessStatus === 'function'
        ? options.instanceProcessStatus(view, instanceId, channels, frames, time)
        : (options.instanceProcessStatus ?? 0);
      if (status !== 0) return status;
      const gain = parameters.get(instanceId)?.[0] ?? 1;
      for (let index = 0; index < channels * frames; index++) view[index] *= gain;
      return 0;
    },
    pipelineConfigure(descriptor) {
      calls.push(['dspPipelineConfigure', [...descriptor]]);
      const status = typeof options.pipelineConfigureStatus === 'function'
        ? options.pipelineConfigureStatus(descriptor)
        : (options.pipelineConfigureStatus ?? 0);
      if (status === 0) descriptorNodes = decodeDspPipelineDescriptor(descriptor).nodes;
      return status;
    },
    pipelineProcess(channels, frames, time, masterBypass) {
      calls.push(['dspPipelineProcess', channels, frames, time, masterBypass]);
      const status = typeof options.pipelineProcessStatus === 'function'
        ? options.pipelineProcessStatus(combined, channels, frames)
        : (options.pipelineProcessStatus ?? 0);
      if (status !== 0 || masterBypass) return status;

      const totalSize = channels * frames;
      for (let bus = 1; bus <= 4; bus++) buses.get(bus).fill(0, 0, totalSize);
      for (const node of descriptorNodes) {
        if (!node.enabled || !node.sectionGate) continue;
        const input = buses.get(node.inputBus);
        const output = buses.get(node.outputBus);
        const gain = parameters.get(node.instanceId)?.[0] ?? 1;
        let firstChannel = 0;
        let routedChannels = 1;
        if (node.channelSpec === -2) {
          routedChannels = channels;
        } else if (node.channelSpec === -1) {
          routedChannels = 2;
        } else if (node.channelSpec >= 16) {
          firstChannel = (node.channelSpec - 16) * 2;
          routedChannels = 2;
        } else {
          firstChannel = node.channelSpec;
        }
        if (firstChannel + routedChannels > channels) continue;

        for (let channel = firstChannel; channel < firstChannel + routedChannels; channel++) {
          const channelOffset = channel * frames;
          for (let frame = 0; frame < frames; frame++) {
            const index = channelOffset + frame;
            const value = input[index] * gain;
            if (node.inputBus === node.outputBus) output[index] = value;
            else output[index] += value;
          }
        }
      }
      return 0;
    },
    close() {
      calls.push(['dspClose']);
    }
  };
  return binding;
}

function createFakeDspRuntime(calls, options = {}) {
  const hash = options.hash ?? 0x12345678;
  const packerHash = options.packerHash ?? hash;
  const typeName = options.typeName ?? 'OfflineTestPlugin';
  const moduleInfo = {
    module: { name: 'cached-test-module' },
    meta: {
      abiVersion: 1,
      kernels: [{
        name: typeName,
        hash,
        byteCapacity: options.byteCapacity ?? 0
      }]
    },
    paramPackers: new Map([[
      typeName,
      {
        hash: packerHash,
        pack(parameters) {
          calls.push(['dspPackParams', parameters.gain ?? 1]);
          if (typeof options.pack === 'function') return options.pack(parameters);
          return Float32Array.of(parameters.gain ?? 1);
        },
        ...(options.structuredBytes ? {
          byteCapacity: options.byteCapacity ?? 3076,
          packBytes(parameters) {
            const packed = typeof options.structuredBytes === 'function'
              ? options.structuredBytes(parameters)
              : options.structuredBytes;
            calls.push(['dspPackParamBytes', [...packed]]);
            return Uint8Array.from(packed);
          }
        } : {})
      }
    ]])
  };
  const bindings = [];
  const dependencies = {
    async getModuleInfo() {
      calls.push(['dspGetModuleInfo']);
      if (options.moduleInfoError) throw options.moduleInfoError;
      return options.moduleInfo === null ? null : moduleInfo;
    },
    async loadDspModule(loadOptions) {
      calls.push(['dspLoadModule', loadOptions]);
      return options.loadResult === undefined ? moduleInfo : options.loadResult;
    },
    getDspRolloutConfig(rolloutOptions) {
      calls.push(['dspRollout', Boolean(rolloutOptions.meta)]);
      if (options.forceOff) return { forceOff: true, enabledTypes: [] };
      return {
        forceOff: false,
        enabledTypes: rolloutOptions.meta ? [typeName] : []
      };
    },
    async instantiateDsp(modulePayload) {
      calls.push(['dspInstantiate', modulePayload]);
      if (options.instantiateError) throw options.instantiateError;
      const binding = createFakeDspBinding(calls, options.bindingOptions);
      bindings.push(binding);
      return binding;
    },
    warning(message) {
      calls.push(['dspWarning', message]);
    }
  };
  return { dependencies, bindings, moduleInfo };
}

function createGainPlugin(calls, options = {}) {
  return createPlugin(calls, {
    ...options,
    parameters: {
      ...(options.parameters || {}),
      gain: options.gain ?? 1
    },
    execute(context, buffer, parameters) {
      return Float32Array.from(buffer, value => value * parameters.gain);
    }
  });
}

test('helper methods resolve routing, bus, parameter, cancellation, and section logic', async () => {
  await withOfflineGlobals({ window: undefined }, async ({ calls }) => {
    const { processor } = createHarness(calls);

    assert.equal(processor.getOfflineOutputChannelCount(1), 2);
    assert.equal(processor.getOfflineOutputChannelCount(4), 4);

    await withGlobals({ window: { audioPreferences: { outputChannels: '6' } } }, async () => {
      assert.equal(processor.getOfflineOutputChannelCount(2), 6);
    });
    await withGlobals({ window: { electronIntegration: { audioPreferences: { outputChannels: 'bad' } } } }, async () => {
      assert.equal(processor.getOfflineOutputChannelCount(2), 2);
    });
    await withGlobals({ window: { audioPreferences: { outputChannels: 1 } } }, async () => {
      assert.equal(processor.getOfflineOutputChannelCount(4), 4);
    });

    const parameterPlugin = {
      inputBus: 3,
      getParameters(options) {
        calls.push(['directGetParameters', options]);
        return { outputBus: 4 };
      }
    };
    assert.deepEqual(processor.getPluginParameters(parameterPlugin, 96000), { outputBus: 4 });
    assert.deepEqual(processor.getPluginParameters({}), {});
    assert.equal(processor.getOfflineBusIndex({ inputBus: 1 }, parameterPlugin, 'inputBus'), 1);
    assert.equal(processor.getOfflineBusIndex({}, parameterPlugin, 'inputBus'), 3);
    assert.equal(processor.getOfflineBusIndex({}, {}, 'inputBus'), 0);

    assert.deepEqual(processor.getOfflineChannelRouting('A', 4), {
      processMode: 'all',
      numProcessingChannels: 4,
      pairStartChannel: -1,
      singleChannelIndex: -1,
      invalid: false
    });
    assert.deepEqual(processor.getOfflineChannelRouting('L', 2).singleChannelIndex, 0);
    assert.deepEqual(processor.getOfflineChannelRouting('R', 2).singleChannelIndex, 1);
    assert.deepEqual(processor.getOfflineChannelRouting(null, 2).pairStartChannel, 0);
    assert.deepEqual(processor.getOfflineChannelRouting(undefined, 2).pairStartChannel, 0);
    assert.deepEqual(processor.getOfflineChannelRouting('34', 4).pairStartChannel, 2);
    assert.deepEqual(processor.getOfflineChannelRouting('56', 6).pairStartChannel, 4);
    assert.deepEqual(processor.getOfflineChannelRouting('78', 8).pairStartChannel, 6);
    assert.deepEqual(processor.getOfflineChannelRouting('3', 4).singleChannelIndex, 2);
    for (const [channel, first] of [['910', 8], ['1112', 10], ['1314', 12], ['1516', 14]]) {
      assert.equal(processor.getOfflineChannelRouting(channel, 16).pairStartChannel, first);
      assert.equal(processor.getOfflineChannelRouting(channel, first + 1).processMode, 'skip');
    }
    assert.equal(processor.getOfflineChannelRouting('16', 16).singleChannelIndex, 15);

    for (const [channel, count] of [['A', 0], ['L', 0], ['R', 1], [null, 1], ['34', 2], ['56', 4], ['78', 6]]) {
      assert.equal(processor.getOfflineChannelRouting(channel, count).processMode, 'skip');
    }
    assert.equal(processor.getOfflineChannelRouting('bad', 2).invalid, true);
    assert.equal(processor.getOfflineChannelRouting('0', 2).invalid, true);
    assert.equal(processor.getOfflineChannelRouting('9', 2).invalid, true);

    processor.cancelProcessing();
    assert.equal(processor.isCancelled, true);
    assert.equal(processor.isProcessing(), false);

    const enabledSection = new SectionPlugin(true);
    const disabledSection = new SectionPlugin(false);
    const before = createPlugin(calls, { id: 'before' });
    const insideDisabled = createPlugin(calls, { id: 'inside-disabled' });
    const insideEnabled = createPlugin(calls, { id: 'inside-enabled' });
    const disabledPlain = createPlugin(calls, { id: 'disabled', enabled: false });
    assert.deepEqual(
      processor.getSectionAwareActivePlugins([
        before,
        disabledPlain,
        disabledSection,
        insideDisabled,
        enabledSection,
        insideEnabled
      ]),
      [before, enabledSection, insideEnabled]
    );
  });
});

test('applyOfflineRoutingResult applies additive and in-place routing modes', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const { processor } = createHarness(calls);
    const blockSize = 2;
    const totalSize = 8;

    let output = new Float32Array(totalSize);
    processor.applyOfflineRoutingResult(
      output,
      Float32Array.from([1, 2, 3, 4, 5, 6, 7, 8]),
      { processMode: 'all' },
      0,
      1,
      blockSize,
      totalSize
    );
    assert.deepEqual([...output], [1, 2, 3, 4, 5, 6, 7, 8]);

    output = new Float32Array(totalSize);
    processor.applyOfflineRoutingResult(
      output,
      Float32Array.from([10, 11, 12, 13]),
      { processMode: 'pair', pairStartChannel: 1 },
      0,
      1,
      blockSize,
      totalSize
    );
    assert.deepEqual([...output], [0, 0, 10, 11, 12, 13, 0, 0]);

    output = new Float32Array(totalSize);
    processor.applyOfflineRoutingResult(
      output,
      Float32Array.from([20, 21]),
      { processMode: 'single', singleChannelIndex: 3 },
      0,
      1,
      blockSize,
      totalSize
    );
    assert.deepEqual([...output], [0, 0, 0, 0, 0, 0, 20, 21]);

    output = Float32Array.from([1, 1, 1, 1]);
    processor.applyOfflineRoutingResult(output, output, { processMode: 'all' }, 0, 0, 2, 4);
    assert.deepEqual([...output], [1, 1, 1, 1]);

    output = new Float32Array(4);
    processor.applyOfflineRoutingResult(output, Float32Array.from([2, 3, 4, 5]), { processMode: 'all' }, 0, 0, 2, 4);
    assert.deepEqual([...output], [2, 3, 4, 5]);

    output = new Float32Array(6);
    processor.applyOfflineRoutingResult(output, Float32Array.from([6, 7, 8, 9]), { processMode: 'pair', pairStartChannel: 1 }, 0, 0, 2, 6);
    assert.deepEqual([...output], [0, 0, 6, 7, 8, 9]);

    output = new Float32Array(6);
    processor.applyOfflineRoutingResult(output, Float32Array.from([30, 31]), { processMode: 'single', singleChannelIndex: 2 }, 0, 0, 2, 6);
    assert.deepEqual([...output], [0, 0, 0, 0, 30, 31]);
  });
});

test('processAudioFile encodes directly when no enabled processing plugins exist', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const audioBuffer = createGeneratedAudioBuffer(2, 4);
    const { processor, file, encoded } = createHarness(calls, { audioBuffer });

    const result = await processor.processAudioFile(file, [
      new SectionPlugin(true),
      createPlugin(calls, { id: 'disabled', enabled: false })
    ]);

    assert.equal(result, encoded[0]);
    assert.equal(result.encodedBuffer, audioBuffer);
    assert.equal(processor.isProcessing(), false);
    assert.equal(calls.some(call => call[0] === 'createOfflineContext'), false);
  });
});

test('processAudioFile widens no-effect WAV output and leaves added channels silent', async () => {
  await withOfflineGlobals({
    window: { audioPreferences: { outputChannels: 6 } }
  }, async ({ calls }) => {
    const audioBuffer = createAudioBuffer([[1, 2, 3], [10, 20, 30]], 48000);
    const { processor, file } = createHarness(calls, { audioBuffer });

    const result = await processor.processAudioFile(
      file,
      [createPlugin(calls, { id: 'disabled', enabled: false })],
      null,
      { format: 'wav', sampleRate: 48000, wavSampleFormat: 'pcm24' }
    );

    assert.equal(result.encodedBuffer.numberOfChannels, 6);
    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [1, 2, 3]);
    assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [10, 20, 30]);
    for (let channel = 2; channel < 6; channel++) {
      assert.deepEqual([...result.encodedBuffer.getChannelData(channel)], [0, 0, 0]);
    }
    assert.deepEqual(calls.find(call => call[0] === 'createAudioBuffer'), [
      'createAudioBuffer', 6, 3, 48000
    ]);
    assert.equal(calls.some(call => call[0] === 'createOfflineContext'), false);
    assert.equal(calls.some(call => call[0] === 'executeProcessor'), false);
  });
});

test('processAudioFile rejects preferred 16-channel FLAC before assets or rendering', async () => {
  await withOfflineGlobals({
    window: { audioPreferences: { outputChannels: 16 } }
  }, async ({ calls }) => {
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]], 48000)
    });
    const plugin = createPlugin(calls, { id: 'asset-plugin' });
    plugin.resolveOfflineDspAssetRequirement = async () => {
      calls.push(['resolveOfflineDspAssetRequirement']);
      return { required: true };
    };

    await assert.rejects(
      processor.processAudioFile(
        file,
        [plugin],
        null,
        { format: 'flac', sampleRate: 48000 }
      ),
      error => error?.userMessageKey === 'error.offlineOutput.unsupportedChannels' &&
        error.userMessageValues?.format === 'FLAC' && error.userMessageValues?.maxChannels === 8
    );
    assert.equal(calls.some(call => call[0] === 'createAudioBuffer'), false);
    assert.equal(calls.some(call => call[0] === 'createOfflineContext'), false);
    assert.equal(calls.some(call => call[0] === 'resolveOfflineDspAssetRequirement'), false);
    assert.equal(calls.some(call => call[0] === 'executeProcessor'), false);
    assert.equal(calls.some(call => call[0] === 'encodeWAV'), false);
  });
});

test('processAudioFile aborts an active encoder and returns no partial output', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const encodingStarted = deferred();
    const audioEncoder = {
      async encode(_audioBuffer, _settings, { signal }) {
        encodingStarted.resolve(signal);
        await new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            const error = new Error('encoding canceled');
            error.userMessageKey = 'status.processingCanceled';
            reject(error);
          }, { once: true });
        });
      }
    };
    const { processor, file } = createHarness(calls, { audioEncoder });

    const processing = processor.processAudioFile(file, []);
    const signal = await encodingStarted.promise;
    processor.cancelProcessing();

    assert.equal(await processing, null);
    assert.equal(signal.aborted, true);
    assert.equal(processor.isProcessing(), false);
  });
});

test('processAudioFile rejects concurrent calls without replacing active operation state', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const arrayBufferStarted = deferred();
    const releaseArrayBuffer = deferred();
    const { processor, file, encoded } = createHarness(calls);
    file.arrayBuffer = async () => {
      calls.push(['arrayBuffer']);
      arrayBufferStarted.resolve();
      return releaseArrayBuffer.promise;
    };

    const firstProcessing = processor.processAudioFile(file, []);
    await arrayBufferStarted.promise;
    await assert.rejects(
      processor.processAudioFile(file, []),
      /Offline processing is already in progress/
    );
    assert.equal(processor.isProcessing(), true);

    releaseArrayBuffer.resolve(new ArrayBuffer(8));
    assert.equal(await firstProcessing, encoded[0]);
    assert.equal(processor.isProcessing(), false);
    assert.equal(calls.filter(call => call[0] === 'decodeAudioData').length, 1);
    assert.equal(calls.filter(call => call[0] === 'encodeWAV').length, 1);
  });
});

test('processAudioFile rejects unsupported FLAC channels before plugin rendering', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const audioBuffer = createGeneratedAudioBuffer(9, 4);
    const { processor, file } = createHarness(calls, {
      audioBuffer,
      audioEncoder: new AudioEncoder()
    });

    await assert.rejects(
      processor.processAudioFile(
        file,
        [createPlugin(calls, { id: 'enabled', parameters: { channel: 'A' } })],
        null,
        { format: 'flac', sampleRate: 48000 }
      ),
      error => error?.userMessageKey === 'error.offlineOutput.unsupportedChannels' &&
        error.userMessageValues?.format === 'FLAC' && error.userMessageValues?.maxChannels === 8
    );
    assert.equal(calls.some(call => call[0] === 'createOfflineContext'), false);
    assert.equal(calls.some(call => call[0] === 'executeProcessor'), false);
    assert.equal(calls.some(call => call[0] === 'encodeWAV'), false);
  });
});

test('processAudioFile rejects WAV oversized after resampling before allocating render buffers', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const audioBuffer = {
      numberOfChannels: 2,
      length: Math.floor((0xffffffff - 36) / (2 * 4 * 2)) + 1,
      sampleRate: 48000,
      getChannelData() {
        throw new Error('WAV preflight must not read sample data');
      }
    };
    const { processor, file } = createHarness(calls, { audioBuffer });

    await assert.rejects(
      processor.processAudioFile(
        file,
        [createPlugin(calls, { id: 'enabled', parameters: { channel: 'A' } })],
        null,
        { format: 'wav', sampleRate: 96000, wavSampleFormat: 'float32' }
      ),
      error => error?.userMessageKey === 'error.offlineOutput.invalidOutput'
    );
    assert.equal(calls.some(call => call[0] === 'createOfflineContext'), false);
    assert.equal(calls.some(call => call[0] === 'createBuffer'), false);
    assert.equal(calls.some(call => call[0] === 'executeProcessor'), false);
  });
});

test('processAudioFile fails closed when its required-at-start plugin is disabled during decode',
  async () => {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const { processor, file } = createHarness(calls);
      const plugin = createGainPlugin(calls, { id: 'required-disabled-during-decode' });
      plugin.offlineDspAssetRequired = true;
      const decodeAudioData = processor.contextManager.audioContext.decodeAudioData.bind(
        processor.contextManager.audioContext
      );
      processor.contextManager.audioContext.decodeAudioData = async arrayBuffer => {
        const audioBuffer = await decodeAudioData(arrayBuffer);
        plugin.enabled = false;
        return audioBuffer;
      };

      await assert.rejects(
        processor.processAudioFile(file, [plugin]),
        error => error?.userMessageKey === 'irReverb.error.prepare'
      );
      assert.equal(calls.some(call => call[0] === 'encodeWAV'), false);
      assert.equal(calls.some(call => call[0] === 'createOfflineContext'), false);
      assert.ok(calls.some(call => call[0] === 'consoleWarn' &&
        call[1].includes('required asset preparation failed')));
    });
  });

test('processAudioFile writes expected samples for in-place and side-bus routing', async () => {
  await withOfflineGlobals({
    window: { audioPreferences: { outputChannels: 4 } }
  }, async ({ calls }) => {
    const audioBuffer = createAudioBuffer([
      [1, 2, 3],
      [10, 20, 30],
      [100, 200, 300],
      [1000, 2000, 3000]
    ]);
    const { processor, file } = createHarness(calls, { audioBuffer });

    const doubleLeft = createPlugin(calls, {
      id: 'double-left',
      parameters: { channel: 'L' },
      execute(context, buffer) {
        return Float32Array.from(buffer, value => value * 2);
      }
    });
    const copyPairToSideBus = createPlugin(calls, {
      id: 'copy-pair-to-side-bus',
      parameters: { inputBus: 0, outputBus: 1, channel: '34' },
      execute(context, buffer) {
        return Float32Array.from(buffer, value => value + 5);
      }
    });
    const mergePairBackToMain = createPlugin(calls, {
      id: 'merge-pair-back-to-main',
      parameters: { inputBus: 1, outputBus: 0, channel: '34' }
    });

    const result = await processor.processAudioFile(file, [
      doubleLeft,
      copyPairToSideBus,
      mergePairBackToMain
    ]);
    const rendered = result.encodedBuffer;

    assert.deepEqual([...rendered.getChannelData(0)], [2, 4, 6]);
    assert.deepEqual([...rendered.getChannelData(1)], [10, 20, 30]);
    assert.deepEqual([...rendered.getChannelData(2)], [205, 405, 605]);
    assert.deepEqual([...rendered.getChannelData(3)], [2005, 4005, 6005]);
  });
});

test('processAudioFile renders enabled plugins through buses, sections, progress, and cleanup', async () => {
  await withOfflineGlobals({
    window: { audioPreferences: { outputChannels: 4 } },
    performanceValues: [20, 40]
  }, async ({ calls }) => {
    const audioBuffer = createGeneratedAudioBuffer(2, 130);
    const { processor, file, offlineContexts } = createHarness(calls, { audioBuffer });
    processor.offlineWorkletNode = {
      disconnect() {
        calls.push(['offlineWorkletDisconnect']);
      }
    };
    const progress = [];

    const allPlugin = createPlugin(calls, {
      id: 'all',
      parameters: { inputBus: 0, outputBus: 1, channel: 'A' },
      execute(context, buffer, parameters) {
        const result = new Float32Array(buffer.length);
        result.set(buffer);
        result[0] += parameters.initialized ? 2 : 1;
        return result;
      }
    });
    const pairPlugin = createPlugin(calls, {
      id: 'pair',
      parameters: { inputBus: 1, outputBus: 0, channel: '34' }
    });
    const singlePlugin = createPlugin(calls, {
      id: 'single',
      parameters: { inputBus: 0, outputBus: 0, channel: 'L' },
      execute() {
        return undefined;
      }
    });
    const badChannelPlugin = createPlugin(calls, {
      id: 'bad-channel',
      parameters: { channel: 'bad' }
    });
    const unsupportedPairPlugin = createPlugin(calls, {
      id: 'unsupported-pair',
      parameters: { channel: '78' }
    });
    const skippedInDisabledSection = createPlugin(calls, {
      id: 'skipped-section',
      parameters: { inputBus: 5, outputBus: 6 }
    });

    const result = await processor.processAudioFile(file, [
      createPlugin(calls, { id: 'disabled', enabled: false }),
      new SectionPlugin(false),
      skippedInDisabledSection,
      new SectionPlugin(true),
      allPlugin,
      pairPlugin,
      singlePlugin,
      badChannelPlugin,
      unsupportedPairPlugin
    ], value => progress.push(value));

    assert.equal(result.encodedBuffer, offlineContexts[0].sourceNode.buffer);
    assert.equal(processor.offlineContext, null);
    assert.equal(processor.offlineWorkletNode, null);
    assert.equal(processor.isProcessing(), false);
    assert.ok(progress.some(value => value > 0 && value < 100));
    assert.equal(progress.at(-1), 100);
    assert.ok(progress.every(value => Number.isFinite(value) && value >= 0 && value <= 100));
    assert.ok(calls.some(call => call[0] === 'consoleWarn' && String(call[1]).includes('bad')));
    assert.ok(calls.some(call => call[0] === 'offlineWorkletDisconnect'));
    assert.ok(calls.some(call => call[0] === 'executeProcessor' && call[1] === 'all' && call[5] === false));
    assert.ok(calls.some(call => call[0] === 'executeProcessor' && call[1] === 'all' && call[5] === true));
    assert.equal(calls.some(call => call[0] === 'executeProcessor' && call[1] === 'skipped-section'), false);
  });
});

for (const progressTime of [20, 0]) {
  test(`processAudioFile completes while animation frames are paused (progress time ${progressTime})`, async () => {
    const nativeSetTimeout = globalThis.setTimeout;
    const nativeClearTimeout = globalThis.clearTimeout;
    await withOfflineGlobals({ window: {}, performanceValues: [progressTime] }, async ({ calls }) => {
      const frames = [];
      await withGlobals({
        requestAnimationFrame(callback) {
          frames.push(callback);
          return frames.length;
        }
      }, async () => {
        const { processor, file, encoded } = createHarness(calls);
        const progress = [];
        const processing = processor.processAudioFile(file, [
          createGainPlugin(calls, { gain: 2 })
        ], value => progress.push(value));
        let guard;
        try {
          const result = await Promise.race([
            processing,
            new Promise((_, reject) => {
              guard = nativeSetTimeout(() => reject(new Error('Processing waited for an animation frame')), 1000);
            })
          ]);
          assert.equal(result, encoded[0]);
          assert.equal(progress.at(-1), 100);
          assert.equal(processor.isProcessing(), false);
          assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [...Float32Array.of(0, 0.02, 0.04, 0.06)]);
        } finally {
          nativeClearTimeout(guard);
          processor.cancelProcessing();
          for (const callback of frames) callback();
          await processing;
        }
      });
    });
  });
}

test('processAudioFile keeps rendering after dynamic bus and plugin processing failures', async () => {
  await withOfflineGlobals({
    window: {},
    performanceValues: [20]
  }, async ({ calls }) => {
    const changingInputPlugin = createPlugin(calls, {
      id: 'missing-input',
      parameters(index) {
        return index === 0 ? { inputBus: 3, outputBus: 0 } : { inputBus: 4, outputBus: 0 };
      }
    });
    const changingOutputPlugin = createPlugin(calls, {
      id: 'missing-output',
      parameters(index) {
        return index === 0 ? { inputBus: 0, outputBus: 5, channel: 'R' } : { inputBus: 0, outputBus: 6, channel: 'R' };
      },
      execute(context, buffer) {
        return new Float32Array(buffer);
      }
    });
    const nullOutputPlugin = createPlugin(calls, {
      id: 'null-output',
      parameters: { outputBus: 0 },
      execute() {
        return null;
      }
    });
    const wrongLengthPlugin = createPlugin(calls, {
      id: 'wrong-length',
      parameters: { outputBus: 0 },
      execute() {
        return new Float32Array(1);
      }
    });
    const throwingMainPlugin = createPlugin(calls, {
      id: 'throw-main',
      parameters: { outputBus: 0 },
      throwOnExecute: new Error('main failed')
    });
    const throwingSidePlugin = createPlugin(calls, {
      id: 'throw-side',
      parameters: { outputBus: 1 },
      throwOnExecute: new Error('side failed')
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createGeneratedAudioBuffer(4, 4)
    });
    const progress = [];

    const result = await processor.processAudioFile(file, [
      changingInputPlugin,
      changingOutputPlugin,
      nullOutputPlugin,
      wrongLengthPlugin,
      throwingMainPlugin,
      throwingSidePlugin
    ], value => progress.push(value));

    assert.equal(result.index, 0);
    assert.deepEqual(progress, [90, 90, 100]);
    assert.ok(calls.some(call => call[0] === 'consoleError' && String(call[1]).includes('input bus 4')));
    assert.ok(calls.filter(call => call[0] === 'consoleError' && call[1] === 'Plugin processing error:').length >= 3);
  });
});

test('processAudioFile cleans up after file, context, and render failures', async () => {
  const failureCases = [
    {
      name: 'array buffer read',
      options: { arrayBufferError: new Error('read failed') },
      pattern: /File processing error: read failed/
    },
    {
      name: 'decode',
      options: { decodeError: new Error('decode failed') },
      pattern: /File processing error: decode failed/
    },
    {
      name: 'offline context',
      options: { createOfflineContextError: new Error('context failed') },
      pattern: /File processing error: context failed/
    },
    {
      name: 'render empty',
      options: { offlineContextOptions: { renderedBuffer: createGeneratedAudioBuffer(2, 0) } },
      pattern: /File processing error: Processing failed: Rendering produced empty buffer/
    },
    {
      name: 'render null',
      options: { offlineContextOptions: { renderedBuffer: null } },
      pattern: /File processing error: Processing failed: Rendering produced empty buffer/
    },
    {
      name: 'render throws',
      options: { offlineContextOptions: { renderError: new Error('render failed') } },
      pattern: /File processing error: Processing failed: render failed/
    },
    {
      name: 'start throws',
      options: { offlineContextOptions: { startError: new Error('start failed') } },
      pattern: /File processing error: Processing failed: start failed/
    }
  ];

  for (const failureCase of failureCases) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const { processor, file } = createHarness(calls, {
        audioBuffer: createGeneratedAudioBuffer(2, 4),
        ...failureCase.options
      });
      await assert.rejects(
        () => processor.processAudioFile(file, [
          createPlugin(calls, { id: failureCase.name, parameters: { channel: 'A' } })
        ]),
        failureCase.pattern
      );
      assert.equal(processor.isProcessing(), false);
      assert.equal(processor.offlineContext, null);
      assert.equal(processor.offlineWorkletNode, null);
    });
  }
});

test('processAudioFile cancels without rendering and releases offline resources', async () => {
  await withOfflineGlobals({
    window: {},
    performanceValues: [20]
  }, async ({ calls }) => {
    const { processor, file } = createHarness(calls, {
      audioBuffer: createGeneratedAudioBuffer(2, 4)
    });
    processor.offlineWorkletNode = {
      disconnect() {
        calls.push(['offlineWorkletDisconnect']);
      }
    };

    const result = await processor.processAudioFile(file, [
      createPlugin(calls, {
        id: 'cancel-after-progress',
        parameters: { channel: 'A' }
      })
    ], () => processor.cancelProcessing());

    assert.equal(result, null);
    assert.equal(processor.isProcessing(), false);
    assert.equal(processor.offlineContext, null);
    assert.equal(processor.offlineWorkletNode, null);
    assert.equal(calls.some(call => call[0] === 'startRendering'), false);
    assert.equal(calls.some(call => call[0] === 'encodeWAV'), false);
    assert.equal(calls.some(call => call[0] === 'offlineWorkletDisconnect'), true);
  });
});

test('offline descriptor execution matches JavaScript routing across buses, channels, and sections', async () => {
  await withOfflineGlobals({
    window: { audioPreferences: { outputChannels: 4 } }
  }, async ({ calls }) => {
    const audioBuffer = createAudioBuffer([
      [1, 2, 3],
      [10, 20, 30],
      [100, 200, 300],
      [1000, 2000, 3000]
    ]);
    const createPipeline = () => [
      createGainPlugin(calls, { id: 'left', gain: 2, parameters: { channel: 'L' } }),
      createGainPlugin(calls, { id: 'right', gain: 3, parameters: { channel: 'R' } }),
      createGainPlugin(calls, {
        id: 'send-34',
        gain: 0.5,
        parameters: { inputBus: 0, outputBus: 1, channel: '34' }
      }),
      createGainPlugin(calls, {
        id: 'return-34',
        gain: 2,
        parameters: { inputBus: 1, outputBus: 0, channel: '34' }
      }),
      new SectionPlugin(false),
      createGainPlugin(calls, { id: 'section-skipped', gain: 99, parameters: { channel: 'A' } }),
      new SectionPlugin(true),
      createGainPlugin(calls, { id: 'after-section', gain: 0.5, parameters: { channel: 'A' } })
    ];

    const jsRuntime = createFakeDspRuntime(calls, { forceOff: true });
    const jsHarness = createHarness(calls, {
      audioBuffer,
      offlineProcessorOptions: jsRuntime.dependencies
    });
    const jsResult = await jsHarness.processor.processAudioFile(jsHarness.file, createPipeline());

    const wasmRuntime = createFakeDspRuntime(calls);
    const wasmHarness = createHarness(calls, {
      audioBuffer,
      offlineProcessorOptions: wasmRuntime.dependencies
    });
    const wasmResult = await wasmHarness.processor.processAudioFile(wasmHarness.file, createPipeline());

    for (let channel = 0; channel < 4; channel++) {
      assert.deepEqual(
        [...wasmResult.encodedBuffer.getChannelData(channel)],
        [...jsResult.encodedBuffer.getChannelData(channel)]
      );
    }
    assert.ok(calls.some(call => call[0] === 'dspPipelineConfigure'));
    assert.ok(calls.some(call => call[0] === 'dspPipelineProcess'));
    assert.equal(
      calls.some(call => call[0] === 'executeProcessor' && call[1] === 'section-skipped'),
      false
    );
  });
});

test('offline hybrid dispatch runs ready instances in WASM and JavaScript islands in place', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls);
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const wasmPlugin = createGainPlugin(calls, { id: 'wasm', gain: 2 });
    const jsPlugin = createGainPlugin(calls, { id: 'island', gain: 3 });
    class OfflineJsIslandPlugin {}
    Object.defineProperty(jsPlugin, 'constructor', { value: OfflineJsIslandPlugin });

    const result = await processor.processAudioFile(file, [wasmPlugin, jsPlugin]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [6, 12]);
    assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [60, 120]);
    assert.ok(calls.some(call => call[0] === 'dspInstanceProcess'));
    assert.equal(calls.some(call => call[0] === 'dspPipelineProcess'), false);
    assert.equal(calls.some(call => call[0] === 'executeProcessor' && call[1] === 'wasm'), false);
    assert.ok(calls.some(call => call[0] === 'executeProcessor' && call[1] === 'island'));
  });
});

test('offline DSP sessions use target-specific plugin assets and parameter snapshots', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls);
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]], 96000),
      offlineProcessorOptions: runtime.dependencies
    });
    const plugin = createGainPlugin(calls, { id: 'offline-state', gain: 9 });
    plugin.offlineDspAssetRequired = true;
    plugin.getWasmAssets = () => { throw new Error('live assets must not be read'); };
    plugin.createOfflineDspState = async options => {
      calls.push(['createOfflineDspState', options, options.isCurrent()]);
      return {
        parameters: { gain: 2, channel: 'A' },
        assets: new Map([[0, {
          payload: new ArrayBuffer(16),
          formatTag: 1,
          processingChannels: options.outputChannelCount,
          footprintBytes: 16
        }]])
      };
    };

    const result = await processor.processAudioFile(file, [plugin]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [2, 4]);
    assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [20, 40]);
    const offlineStateOptions = calls.find(call => call[0] === 'createOfflineDspState')[1];
    assert.deepEqual(
      {
        sampleRate: offlineStateOptions.sampleRate,
        outputChannelCount: offlineStateOptions.outputChannelCount
      },
      { sampleRate: 96000, outputChannelCount: 2 }
    );
    assert.equal(typeof offlineStateOptions.isCurrent, 'function');
    assert.equal(calls.find(call => call[0] === 'createOfflineDspState')[2], true);
    assert.equal(offlineStateOptions.isCurrent(), false);
    assert.ok(calls.some(call => call[0] === 'dspSetAsset' && call[4] === 2));
    assert.equal(calls.filter(call => call[0] === 'dspGetArenaViews').length, 4);
    assert.equal(calls.filter(call => call[0] === 'dspPackParams').every(call => call[1] === 2), true);
  });
});

test('offline asset warmup uses the routed processing channel count', async () => {
  await withOfflineGlobals({
    window: { audioPreferences: { outputChannels: 4 } }
  }, async ({ calls }) => {
    let assetState = 2;
    const runtime = createFakeDspRuntime(calls, {
      typeName: 'RoomEqPlugin',
      bindingOptions: {
        assetState() {
          return assetState;
        },
        instanceProcessStatus(view, instanceId, channels) {
          if (channels === 1) assetState = 3;
          return 0;
        }
      }
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const plugin = createGainPlugin(calls, { id: 'room-eq-left', gain: 1 });
    class RoomEqPlugin {}
    Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
    plugin.offlineDspAssetRequired = true;
    plugin.createOfflineDspState = async () => ({
      parameters: { gain: 1, channel: 'L' },
      assets: new Map([[0, {
        payload: new ArrayBuffer(16),
        footprintBytes: 16,
        processingChannels: 1,
        formatTag: 1
      }]]),
      offlineDspAssetRequired: true
    });

    const result = await processor.processAudioFile(file, [plugin]);

    assert.equal(result.encodedBuffer.numberOfChannels, 4);
    assert.ok(calls.some(call => call[0] === 'dspInstanceProcess' && call[2] === 1));
  });
});

test('offline required-asset preflight uses the decoded 4-, 8-, and 16-channel render width', async () => {
  for (const outputChannelCount of [4, 8, 16]) {
    await withOfflineGlobals({
      window: { audioPreferences: { outputChannels: outputChannelCount } }
    }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls);
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: `width-${outputChannelCount}`, gain: 1 });
      const preflightWidths = [];
      plugin.isOfflineDspAssetRequired = context => {
        preflightWidths.push(context.outputChannelCount);
        return context.outputChannelCount >= 4;
      };
      plugin.createOfflineDspState = async options => ({
        assets: new Map([[0, {
          payload: new ArrayBuffer(16),
          footprintBytes: 16,
          processingChannels: options.outputChannelCount,
          formatTag: 1,
          warmupSamples: 256
        }]])
      });

      const result = await processor.processAudioFile(file, [plugin]);
      assert.equal(result.encodedBuffer.numberOfChannels, outputChannelCount);
      assert.deepEqual(preflightWidths, [outputChannelCount]);
      assert.ok(calls.some(call => call[0] === 'dspSetAsset' && call[4] === outputChannelCount));
    });

    await withOfflineGlobals({
      window: { audioPreferences: { outputChannels: outputChannelCount } }
    }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, { forceOff: true });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: `width-failure-${outputChannelCount}` });
      const preflightWidths = [];
      plugin.isOfflineDspAssetRequired = context => {
        preflightWidths.push(context.outputChannelCount);
        return context.outputChannelCount >= 4;
      };
      plugin.createOfflineDspState = async () => ({ assets: new Map() });

      await assert.rejects(
        processor.processAudioFile(file, [plugin]),
        error => error?.userMessageKey === 'irReverb.error.prepare'
      );
      assert.deepEqual(preflightWidths, [outputChannelCount]);
      assert.equal(calls.some(call => call[0] === 'encodeWAV'), false);
    });
  }
});

test('offline DSP asset admission enforces one safe 128 MiB session budget before staging', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls);
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const accepted = createGainPlugin(calls, { id: 'asset-accepted', gain: 2 });
    accepted.createOfflineDspState = async () => ({
      assets: new Map([[0, {
        payload: new ArrayBuffer(16),
        footprintBytes: 80 * 1024 * 1024,
        processingChannels: 2,
        formatTag: 1
      }]])
    });
    const rejected = createGainPlugin(calls, { id: 'asset-over-budget', gain: 3 });
    rejected.createOfflineDspState = async () => ({
      assets: new Map([[0, {
        payload: new ArrayBuffer(16),
        footprintBytes: 49 * 1024 * 1024,
        processingChannels: 2,
        formatTag: 1
      }]])
    });

    const result = await processor.processAudioFile(file, [accepted, rejected]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [6, 12]);
    assert.equal(calls.filter(call => call[0] === 'dspSetAsset').length, 1);
    assert.equal(calls.filter(call => call[0] === 'dspDestroyInstance').length, 2);
    assert.ok(calls.some(call => call[0] === 'dspWarning' &&
      call[1].includes('asset budget exceeded')));
    assert.equal(calls.some(call =>
      call[0] === 'executeProcessor' && call[1] === 'asset-accepted'), false);
    assert.ok(calls.some(call =>
      call[0] === 'executeProcessor' && call[1] === 'asset-over-budget'));
  });
});

test('offline DSP asset admission rejects missing, undersized, and unsafe footprints', async () => {
  const invalidFootprints = [undefined, 15, Number.MAX_SAFE_INTEGER + 1];
  for (const footprintBytes of invalidFootprints) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls);
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: `invalid-${footprintBytes}`, gain: 2 });
      plugin.createOfflineDspState = async () => ({
        assets: new Map([[0, {
          payload: new ArrayBuffer(16),
          footprintBytes,
          processingChannels: 2,
          formatTag: 1
        }]])
      });

      const result = await processor.processAudioFile(file, [plugin]);

      assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [2, 4]);
      assert.equal(calls.some(call => call[0] === 'dspSetAsset'), false);
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('asset admission failed')));
    });
  }
});

test('offline asset staging refreshes grown arenas and isolates status and throw failures', async () => {
  for (const failure of ['status', 'throw']) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
      const runtime = createFakeDspRuntime(calls, {
        bindingOptions: {
          assetStatus() {
            const previousBuffer = memory.buffer;
            memory.grow(1);
            assert.equal(previousBuffer.byteLength, 0);
            calls.push(['dspMemoryGrow']);
            if (failure === 'throw') throw new Error('staging threw');
            return -1;
          },
          getArenaViews({ combined, buses }) {
            return {
              combined,
              buses,
              scratch: {
                allChannels: new Float32Array(memory.buffer, 0, 8 * 128),
                mixing: new Float32Array(memory.buffer, 4096, 8 * 128),
                stereo: new Float32Array(memory.buffer, 8192, 2 * 128),
                mono: new Float32Array(memory.buffer, 9216, 128)
              }
            };
          }
        }
      });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const retained = createGainPlugin(calls, { id: `retained-${failure}`, gain: 2 });
      const failed = createGainPlugin(calls, { id: `asset-${failure}`, gain: 3 });
      failed.createOfflineDspState = async () => ({
        assets: new Map([[0, {
          payload: new ArrayBuffer(16),
          footprintBytes: 16,
          processingChannels: 2,
          formatTag: 1
        }]])
      });

      const result = await processor.processAudioFile(file, [retained, failed]);

      assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [6, 12]);
      assert.ok(calls.some(call => call[0] === 'dspMemoryGrow'));
      assert.equal(calls.filter(call => call[0] === 'dspGetArenaViews').length, 4);
      assert.ok(calls.some(call => call[0] === 'dspDestroyInstance'));
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === `retained-${failure}`), false);
      assert.ok(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === `asset-${failure}`));
    });
  }
});

test('offline state hook failures skip only that plugin and preserve earlier WASM entries', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls);
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const retained = createGainPlugin(calls, { id: 'retained-hook', gain: 2 });
    const failed = createGainPlugin(calls, { id: 'failed-hook', gain: 3 });
    failed.createOfflineDspState = async () => {
      throw new Error('offline hook failed');
    };

    const result = await processor.processAudioFile(file, [retained, failed]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [6, 12]);
    assert.equal(calls.filter(call => call[0] === 'dspCreateInstance').length, 1);
    assert.equal(calls.some(call =>
      call[0] === 'executeProcessor' && call[1] === 'retained-hook'), false);
    assert.ok(calls.some(call =>
      call[0] === 'executeProcessor' && call[1] === 'failed-hook'));
    assert.ok(calls.some(call => call[0] === 'dspWarning' &&
      call[1].includes('offline state preparation failed')));
  });
});

test('offline required assets fail closed across every DSP preparation step', async () => {
  const asset = {
    payload: new ArrayBuffer(16),
    footprintBytes: 16,
    processingChannels: 2,
    formatTag: 1
  };
  const scenarios = [
    {
      name: 'offline state hook',
      configure(plugin) {
        plugin.createOfflineDspState = async () => {
          throw new Error('offline hook failed internally');
        };
      }
    },
    {
      name: 'empty asset snapshot',
      configure(plugin) {
        plugin.createOfflineDspState = async () => ({ assets: new Map() });
      }
    },
    {
      name: 'asset intent clears while awaiting initial resolution',
      configure(plugin) {
        let required = true;
        Object.defineProperty(plugin, 'offlineDspAssetRequired', {
          configurable: true,
          get() { return required; }
        });
        plugin.createOfflineDspState = async () => {
          required = false;
          return { assets: new Map() };
        };
      }
    },
    {
      name: 'instance creation',
      bindingOptions: { createInstanceResult: 0 }
    },
    {
      name: 'parameter update',
      bindingOptions: { parameterStatus: -2 }
    },
    {
      name: 'asset staging',
      bindingOptions: { assetStatus: -2 }
    },
    {
      name: 'asset warmup',
      bindingOptions: { assetState: 4 }
    },
    {
      name: 'asset reset',
      bindingOptions: { resetStatus: -2 }
    }
  ];

  for (const scenario of scenarios) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, {
        bindingOptions: scenario.bindingOptions
      });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: `required-${scenario.name}`, gain: 2 });
      plugin.offlineDspAssetRequired = true;
      plugin.createOfflineDspState = async () => ({
        assets: new Map([[0, asset]])
      });
      scenario.configure?.(plugin);

      await assert.rejects(
        processor.processAudioFile(file, [plugin]),
        error => error?.userMessageKey === 'irReverb.error.prepare',
        `${scenario.name} must reject the file render`
      );
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === plugin.id), false,
        `${scenario.name} must not use the dry JavaScript fallback`);
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset preparation failed')));
    });
  }
});

test('bypassed effects require no offline assets or design work for the render format', async () => {
  for (const [channel, sampleRate] of [['L', 48000], ['34', 48000], [null, 32000]]) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]], sampleRate),
        offlineProcessorOptions: createFakeDspRuntime(calls).dependencies
      });
      const plugin = createPlugin(calls, { channel });
      plugin.executionCapabilities = {
        requiresWasm: true, supportedChannelModes: ['stereo-pair'], supportedSampleRates: [48000]
      };
      plugin.offlineDspAssetRequired = true;
      plugin.resolveOfflineDspAssetRequirement = async () => {
        calls.push(['resolveRequirement']);
        return { required: true };
      };
      const { encodedBuffer } = await processor.processAudioFile(file, [plugin]);
      assert.deepEqual([...encodedBuffer.getChannelData(0)], [1, 2]);
      assert.deepEqual([...encodedBuffer.getChannelData(1)], [10, 20]);
      assert.equal(calls.some(([name]) => name === 'resolveRequirement' || name === 'executeProcessor'), false);
    });
  }
});

test('only SFZ players routed within the output width enter offline preparation', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    class SoundFontPlayerPlugin {}
    const runtime = createFakeDspRuntime(calls, { typeName: SoundFontPlayerPlugin.name });
    const { processor, file } = createHarness(calls, { offlineProcessorOptions: runtime.dependencies });
    const players = ['34', null].map((channel, id) => Object.assign(new SoundFontPlayerPlugin(), {
      channel, id, enabled: true, sf: 'test', offlineDspAssetRequired: true,
      getParameters: () => ({ channel }),
      getWasmAssets: () => new Map([[0, {
        payload: new ArrayBuffer(64), footprintBytes: 64, processingChannels: 2, formatTag: 1
      }]])
    }));
    const prepared = [];
    processor.prepareOfflineSfzAsset = (session, plugin, type, asset) => {
      prepared.push(plugin.id);
      return asset;
    };
    await processor.processAudioFile(file, players);
    assert.deepEqual(prepared, [1]);
    assert.equal(calls.filter(([name]) => name === 'dspCreateInstance').length, 1);
    const midi = Uint8Array.from([77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 3, 232,
      77, 84, 114, 107, 0, 0, 0, 12, 0, 144, 69, 127, 1, 128, 69, 0, 0, 255, 47, 0]);
    await assert.rejects(processor.processAudioFile({
      name: 'notes.mid', size: midi.byteLength, arrayBuffer: async () => midi.buffer
    }, [players[0]], null, { sampleRate: 48000 }), { userMessageKey: 'sfzPlayer.error.offlineInstrument' });
  });
});

test('Room EQ offline snapshot removes stale required intent when its measurement is missing',
  async () => {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, { typeName: 'RoomEqPlugin' });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: 'room-eq-missing', gain: 1 });
      class RoomEqPlugin {}
      Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
      plugin.offlineDspAssetErrorMessageKey = 'roomEq.error.design';
      plugin.isOfflineDspAssetRequired = () => true;
      plugin.resolveOfflineDspAssetRequirement = async () => ({ required: false });
      plugin.createOfflineDspState = async () => ({
        parameters: { gain: 1 },
        assets: new Map(),
        offlineDspAssetRequired: false
      });

      const result = await processor.processAudioFile(file, [plugin]);

      assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [1, 2]);
      assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [10, 20]);
      assert.equal(calls.some(call => call[0] === 'dspSetAsset'), false);
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === plugin.id), false);
      assert.equal(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset')), false);
    });
  });

test('Room EQ offline snapshot adds required intent before a valid asset staging failure',
  async () => {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, {
        typeName: 'RoomEqPlugin',
        bindingOptions: { assetStatus: -2 }
      });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: 'room-eq-resolved', gain: 1 });
      class RoomEqPlugin {}
      Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
      plugin.offlineDspAssetErrorMessageKey = 'roomEq.error.design';
      plugin.isOfflineDspAssetRequired = () => false;
      plugin.resolveOfflineDspAssetRequirement = async () => ({ required: true });
      plugin.createOfflineDspState = async () => ({
        parameters: { gain: 1 },
        assets: new Map([[0, {
          payload: new ArrayBuffer(16),
          footprintBytes: 16,
          processingChannels: 2,
          formatTag: 1
        }]]),
        offlineDspAssetRequired: true
      });

      await assert.rejects(
        processor.processAudioFile(file, [plugin]),
        error => error?.userMessageKey === 'roomEq.error.design'
      );
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === plugin.id), false);
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset preparation failed')));
    });
  });

test('Room EQ missing snapshots bypass DSP preflight failures resolved after DB lookup', async () => {
  const scenarios = [
    {
      name: 'missing measurement with WASM disabled',
      window: { audioPreferences: { useWasmDsp: false } },
      runtimeOptions: { typeName: 'RoomEqPlugin' },
      provisionalRequired: true,
      boundaryCall: 'dspRollout'
    },
    {
      name: 'null store with no module',
      window: {},
      runtimeOptions: {
        typeName: 'RoomEqPlugin',
        moduleInfo: null,
        loadResult: null
      },
      provisionalRequired: true,
      boundaryCall: 'dspGetModuleInfo'
    },
    {
      name: 'no selection with engine prepare failure',
      window: {},
      runtimeOptions: {
        typeName: 'RoomEqPlugin',
        bindingOptions: { prepareStatus: -1 }
      },
      provisionalRequired: false,
      boundaryCall: 'dspPrepare'
    }
  ];

  for (const scenario of scenarios) {
    await withOfflineGlobals({ window: scenario.window }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, scenario.runtimeOptions);
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: scenario.name, gain: 1 });
      class RoomEqPlugin {}
      Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
      plugin.offlineDspAssetErrorMessageKey = 'roomEq.error.design';
      plugin.isOfflineDspAssetRequired = () => scenario.provisionalRequired;
      plugin.resolveOfflineDspAssetRequirement = async () => {
        calls.push(['roomEqResolveRequirement', scenario.name]);
        return { required: false };
      };
      plugin.createOfflineDspState = async () => {
        calls.push(['roomEqCreateOfflineState', scenario.name]);
        return {
          parameters: { gain: 1 },
          assets: new Map(),
          offlineDspAssetRequired: false
        };
      };

      const result = await processor.processAudioFile(file, [plugin]);

      assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [1, 2], scenario.name);
      const requirementIndex = calls.findIndex(call => call[0] === 'roomEqResolveRequirement');
      const boundaryIndex = calls.findIndex(call => call[0] === scenario.boundaryCall);
      assert.ok(requirementIndex >= 0 && requirementIndex < boundaryIndex, scenario.name);
      assert.equal(calls.some(call => call[0] === 'roomEqCreateOfflineState'), false,
        scenario.name);
      assert.equal(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset')), false, scenario.name);
    });
  }
});

test('Room EQ valid snapshots fail closed across DSP preflight boundaries', async () => {
  const scenarios = [
    {
      name: 'WASM disabled',
      window: { audioPreferences: { useWasmDsp: false } },
      runtimeOptions: { typeName: 'RoomEqPlugin' },
      boundaryCall: 'dspRollout'
    },
    {
      name: 'module unavailable',
      window: {},
      runtimeOptions: {
        typeName: 'RoomEqPlugin',
        moduleInfo: null,
        loadResult: null
      },
      boundaryCall: 'dspGetModuleInfo'
    },
    {
      name: 'engine prepare failure',
      window: {},
      runtimeOptions: {
        typeName: 'RoomEqPlugin',
        bindingOptions: { prepareStatus: -1 }
      },
      boundaryCall: 'dspPrepare'
    }
  ];

  for (const scenario of scenarios) {
    await withOfflineGlobals({ window: scenario.window }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, scenario.runtimeOptions);
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: `valid-${scenario.name}`, gain: 1 });
      class RoomEqPlugin {}
      Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
      plugin.offlineDspAssetErrorMessageKey = 'roomEq.error.design';
      plugin.isOfflineDspAssetRequired = () => false;
      plugin.resolveOfflineDspAssetRequirement = async () => {
        calls.push(['roomEqResolveRequirement', scenario.name]);
        return { required: true };
      };
      plugin.createOfflineDspState = async () => {
        calls.push(['roomEqCreateOfflineState', scenario.name]);
        throw new Error('asset design should follow successful DSP preflight');
      };

      await assert.rejects(
        processor.processAudioFile(file, [plugin]),
        error => error?.userMessageKey === 'roomEq.error.design',
        scenario.name
      );
      const requirementIndex = calls.findIndex(call => call[0] === 'roomEqResolveRequirement');
      const boundaryIndex = calls.findIndex(call => call[0] === scenario.boundaryCall);
      assert.ok(requirementIndex >= 0 && requirementIndex < boundaryIndex, scenario.name);
      assert.equal(calls.some(call => call[0] === 'roomEqCreateOfflineState'), false,
        scenario.name);
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === plugin.id), false, scenario.name);
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset preparation failed')), scenario.name);
    });
  }
});

test('Room EQ cancellation while resolving its requirement returns null without a design error',
  async () => {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, { typeName: 'RoomEqPlugin' });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: 'room-eq-cancel-requirement', gain: 1 });
      class RoomEqPlugin {}
      Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
      plugin.offlineDspAssetErrorMessageKey = 'roomEq.error.design';
      plugin.isOfflineDspAssetRequired = () => true;
      const started = deferred();
      const release = deferred();
      plugin.resolveOfflineDspAssetRequirement = async options => {
        started.resolve(options);
        await release.promise;
        if (!options.isCurrent()) {
          const error = new Error('Room EQ settings changed during offline filter preparation.');
          error.userMessageKey = 'roomEq.error.design';
          throw error;
        }
        return { required: true };
      };
      plugin.createOfflineDspState = async () => {
        throw new Error('offline state must not start after cancellation');
      };

      const pending = processor.processAudioFile(file, [plugin]);
      const requirementOptions = await started.promise;
      assert.equal(requirementOptions.isCurrent(), true);
      processor.cancelProcessing();
      assert.equal(requirementOptions.isCurrent(), false);
      release.resolve();

      assert.equal(await pending, null);
      assert.equal(processor.isProcessing(), false);
      assert.equal(processor.offlineContext, null);
      assert.equal(calls.some(call => call[0] === 'dspRollout'), false);
      assert.equal(calls.some(call => call[0] === 'dspWarning'), false);
      assert.equal(calls.some(call => call[0] === 'encodeWAV'), false);
    });
  });

test('Room EQ cancellation while creating offline state releases its DSP session and returns null',
  async () => {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, { typeName: 'RoomEqPlugin' });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      processor.offlineWorkletNode = {
        disconnect() {
          calls.push(['offlineWorkletDisconnect']);
        }
      };
      const plugin = createGainPlugin(calls, { id: 'room-eq-cancel-state', gain: 1 });
      class RoomEqPlugin {}
      Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
      plugin.offlineDspAssetErrorMessageKey = 'roomEq.error.design';
      plugin.isOfflineDspAssetRequired = () => true;
      plugin.resolveOfflineDspAssetRequirement = async () => ({ required: true });
      const started = deferred();
      const release = deferred();
      plugin.createOfflineDspState = async options => {
        started.resolve(options);
        await release.promise;
        if (!options.isCurrent()) {
          const error = new Error('Room EQ settings changed during offline filter preparation.');
          error.userMessageKey = 'roomEq.error.design';
          throw error;
        }
        return {
          parameters: { gain: 1 },
          assets: new Map(),
          offlineDspAssetRequired: true
        };
      };

      const pending = processor.processAudioFile(file, [plugin]);
      const stateOptions = await started.promise;
      assert.equal(stateOptions.isCurrent(), true);
      assert.notEqual(processor.offlineContext, null);
      processor.cancelProcessing();
      assert.equal(stateOptions.isCurrent(), false);
      release.resolve();

      assert.equal(await pending, null);
      assert.equal(processor.isProcessing(), false);
      assert.equal(processor.offlineContext, null);
      assert.equal(processor.offlineWorkletNode, null);
      assert.equal(calls.filter(call => call[0] === 'dspClose').length, 1);
      assert.equal(calls.some(call => call[0] === 'offlineWorkletDisconnect'), true);
      assert.equal(calls.some(call => call[0] === 'dspWarning'), false);
      assert.equal(calls.some(call => call[0] === 'encodeWAV'), false);
    });
  });

test('failed instance creation refreshes grown-memory arena and preserves earlier WASM entries',
  async () => {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
      let createCount = 0;
      const runtime = createFakeDspRuntime(calls, {
        bindingOptions: {
          createInstanceResult() {
            createCount++;
            if (createCount !== 2) return undefined;
            const previousBuffer = memory.buffer;
            memory.grow(1);
            assert.equal(previousBuffer.byteLength, 0);
            calls.push(['dspMemoryGrow']);
            return 0;
          },
          getArenaViews({ combined, buses }) {
            return {
              combined,
              buses,
              scratch: {
                allChannels: new Float32Array(memory.buffer, 0, 8 * 128),
                mixing: new Float32Array(memory.buffer, 4096, 8 * 128),
                stereo: new Float32Array(memory.buffer, 8192, 2 * 128),
                mono: new Float32Array(memory.buffer, 9216, 128)
              }
            };
          }
        }
      });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const first = createGainPlugin(calls, { id: 'wasm-before-grow', gain: 2 });
      const failed = createGainPlugin(calls, { id: 'failed-after-grow', gain: 3 });

      const result = await processor.processAudioFile(file, [first, failed]);

      assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [6, 12]);
      assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [60, 120]);
      assert.equal(calls.filter(call => call[0] === 'dspGetArenaViews').length, 3);
      assert.ok(calls.some(call => call[0] === 'dspMemoryGrow'));
      assert.ok(calls.some(call => call[0] === 'dspInstanceProcess'));
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === 'wasm-before-grow'), false);
      assert.ok(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === 'failed-after-grow'));
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('instance creation failed')));
    });
  });

test('offline WASM staging sends structured parameter bytes after numeric parameters', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls, {
      byteCapacity: 3076,
      structuredBytes: Uint8Array.of(1, 0, 2, 0, 0, 0, 0, 1, 1, 0)
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const result = await processor.processAudioFile(file, [
      createGainPlugin(calls, { id: 'structured', gain: 2 })
    ]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [2, 4]);
    assert.ok(calls.some(call => call[0] === 'dspSetParams'));
    assert.ok(calls.some(call => call[0] === 'dspSetParamBytes' &&
      String(call[2]) === '1,0,2,0,0,0,0,1,1,0'));
  });
});

test('offline structured parameter failures disable the instance and use JavaScript', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls, {
      byteCapacity: 3076,
      structuredBytes: Uint8Array.of(1, 0, 0, 0),
      bindingOptions: { paramBytesStatus: -2 }
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const result = await processor.processAudioFile(file, [
      createGainPlugin(calls, { id: 'structured-fallback', gain: 3 })
    ]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [3, 6]);
    assert.ok(calls.some(call => call[0] === 'dspDestroyInstance'));
    assert.ok(calls.some(call => call[0] === 'dspWarning' &&
      call[1].includes('structured parameter update failed')));
  });
});

test('pipeline configuration failure falls back to per-instance WASM processing', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls, {
      bindingOptions: { pipelineConfigureStatus: -6 }
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });

    const result = await processor.processAudioFile(file, [
      createGainPlugin(calls, { id: 'gain', gain: 2 })
    ]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [2, 4]);
    assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [20, 40]);
    assert.ok(calls.some(call => call[0] === 'dspPipelineConfigure'));
    assert.ok(calls.some(call => call[0] === 'dspInstanceProcess'));
    assert.equal(calls.some(call => call[0] === 'executeProcessor'), false);
  });
});

test('pipeline configuration refreshes a detached WASM arena before offline processing', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 2 });
    const floatCapacity = 8 * 128;
    const runtime = createFakeDspRuntime(calls, {
      typeName: 'RoomEqPlugin',
      bindingOptions: {
        getArenaViews() {
          const buffer = memory.buffer;
          const view = (byteOffset, length) => new Float32Array(buffer, byteOffset, length);
          const combined = view(0, floatCapacity);
          const buses = new Map([
            [0, combined],
            [1, view(4096, floatCapacity)],
            [2, view(8192, floatCapacity)],
            [3, view(12288, floatCapacity)],
            [4, view(16384, floatCapacity)]
          ]);
          return {
            combined,
            buses,
            scratch: {
              allChannels: view(20480, floatCapacity),
              mixing: view(24576, floatCapacity),
              stereo: view(28672, 2 * 128),
              mono: view(29696, 128)
            }
          };
        },
        pipelineConfigureStatus() {
          const previousBuffer = memory.buffer;
          memory.grow(1);
          assert.equal(previousBuffer.byteLength, 0);
          calls.push(['dspMemoryGrow']);
          return 0;
        }
      }
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const plugin = createGainPlugin(calls, { id: 'room-eq-memory-grow', gain: 1 });
    class RoomEqPlugin {}
    Object.defineProperty(plugin, 'constructor', { value: RoomEqPlugin });
    plugin.offlineDspAssetRequired = true;
    plugin.offlineDspAssetErrorMessageKey = 'roomEq.error.design';
    plugin.createOfflineDspState = async () => ({
      assets: new Map([[0, {
        payload: new ArrayBuffer(16),
        footprintBytes: 16,
        processingChannels: 2,
        formatTag: 1
      }]]),
      offlineDspAssetRequired: true
    });

    const result = await processor.processAudioFile(file, [plugin]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [1, 2]);
    assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [10, 20]);
    assert.ok(calls.some(call => call[0] === 'dspMemoryGrow'));
    assert.equal(calls.filter(call => call[0] === 'dspGetArenaViews').length, 4);
    assert.equal(calls.some(call => call[0] === 'executeProcessor'), false);
    assert.equal(calls.some(call => call[0] === 'dspWarning'), false);
  });
});

test('pipeline processing failure discards mutated arena audio and falls back to JavaScript', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls, {
      bindingOptions: {
        pipelineProcessStatus(combined) {
          combined.fill(999);
          return -2;
        }
      }
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });

    const result = await processor.processAudioFile(file, [
      createGainPlugin(calls, { id: 'gain', gain: 2 })
    ]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [2, 4]);
    assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [20, 40]);
    assert.ok(calls.some(call => call[0] === 'executeProcessor' && call[1] === 'gain'));
    assert.equal(calls.filter(call => call[0] === 'dspDestroyInstance').length, 1);
    assert.equal(calls.filter(call => call[0] === 'dspClose').length, 1);
  });
});

test('required-at-start assets fail closed when pipeline execution or parameters fail later', async () => {
  const asset = {
    payload: new ArrayBuffer(16),
    footprintBytes: 16,
    processingChannels: 2,
    formatTag: 1
  };
  const scenarios = [
    {
      name: 'pipeline process',
      runtimeOptions: { bindingOptions: { pipelineProcessStatus: -2 } }
    },
    {
      name: 'parameter pack',
      createRuntimeOptions() {
        let packCount = 0;
        return {
          pack(parameters) {
            if (++packCount > 1) throw new Error('runtime parameter packing failed');
            return Float32Array.of(parameters.gain ?? 1);
          }
        };
      }
    },
    {
      name: 'parameter update',
      runtimeOptions: {
        bindingOptions: {
          parameterStatus(callCount) {
            return callCount > 1 ? -2 : 0;
          }
        }
      }
    }
  ];

  for (const scenario of scenarios) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(
        calls,
        scenario.createRuntimeOptions?.() || scenario.runtimeOptions
      );
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const plugin = createGainPlugin(calls, { id: `required-runtime-${scenario.name}`, gain: 2 });
      let required = true;
      Object.defineProperty(plugin, 'offlineDspAssetRequired', {
        configurable: true,
        get() { return required; }
      });
      plugin.createOfflineDspState = async () => {
        required = false;
        return { assets: new Map([[0, asset]]) };
      };

      await assert.rejects(
        processor.processAudioFile(file, [plugin]),
        error => error?.userMessageKey === 'irReverb.error.prepare',
        `${scenario.name} must reject the file render`
      );
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === plugin.id), false);
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset execution failed')));
    });
  }
});

test('hybrid instance failure preserves the JavaScript input block and disables only that instance', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls, {
      bindingOptions: {
        instanceProcessStatus(view) {
          view.fill(999);
          return -1;
        }
      }
    });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const wasmPlugin = createGainPlugin(calls, { id: 'wasm-fallback', gain: 2 });
    const jsPlugin = createGainPlugin(calls, { id: 'island', gain: 3 });
    class OfflineJsIslandPlugin {}
    Object.defineProperty(jsPlugin, 'constructor', { value: OfflineJsIslandPlugin });

    const result = await processor.processAudioFile(file, [wasmPlugin, jsPlugin]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [6, 12]);
    assert.deepEqual([...result.encodedBuffer.getChannelData(1)], [60, 120]);
    assert.ok(calls.some(call => call[0] === 'executeProcessor' && call[1] === 'wasm-fallback'));
    assert.equal(calls.filter(call => call[0] === 'dspDestroyInstance').length, 1);
    assert.equal(calls.filter(call => call[0] === 'dspWarning').length, 1);
  });
});

test('required-at-start asset fails closed after hybrid instance or arena failure', async () => {
  for (const failure of ['status', 'arena']) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const memory = failure === 'arena'
        ? new WebAssembly.Memory({ initial: 1, maximum: 2 })
        : null;
      const runtime = createFakeDspRuntime(calls, {
        bindingOptions: failure === 'status'
          ? { instanceProcessStatus: -1 }
          : {
              getArenaViews({ combined, buses }) {
                return {
                  combined,
                  buses,
                  scratch: {
                    allChannels: new Float32Array(memory.buffer, 0, 8 * 128),
                    mixing: new Float32Array(memory.buffer, 4096, 8 * 128),
                    stereo: new Float32Array(memory.buffer, 8192, 2 * 128),
                    mono: new Float32Array(memory.buffer, 9216, 128)
                  }
                };
              },
              resetStatus() {
                memory.grow(1);
                calls.push(['dspMemoryGrow']);
                return 0;
              }
            }
      });
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const requiredPlugin = createGainPlugin(calls, {
        id: `required-hybrid-${failure}`,
        gain: 2
      });
      requiredPlugin.offlineDspAssetRequired = true;
      requiredPlugin.createOfflineDspState = async () => ({
        assets: new Map([[0, {
          payload: new ArrayBuffer(16),
          footprintBytes: 16,
          processingChannels: 2,
          formatTag: 1
        }]])
      });
      const jsPlugin = createGainPlugin(calls, { id: `island-${failure}`, gain: 3 });
      class OfflineJsIslandPlugin {}
      Object.defineProperty(jsPlugin, 'constructor', { value: OfflineJsIslandPlugin });

      await assert.rejects(
        processor.processAudioFile(file, [requiredPlugin, jsPlugin]),
        error => error?.userMessageKey === 'irReverb.error.prepare'
      );
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === requiredPlugin.id), false);
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset execution failed')));
    });
  }
});

test('required-at-start asset fails closed when hybrid membership changes before execution', async () => {
  const scenarios = [
    {
      name: 'disabled',
      buildPipeline(requiredPlugin, jsPlugin, assetState) {
        requiredPlugin.createOfflineDspState = async () => {
          requiredPlugin.enabled = false;
          return assetState;
        };
        return [requiredPlugin, jsPlugin];
      }
    },
    {
      name: 'disabled-section',
      buildPipeline(requiredPlugin, jsPlugin, assetState) {
        const section = new SectionPlugin(true);
        requiredPlugin.createOfflineDspState = async () => {
          section.enabled = false;
          return assetState;
        };
        return [section, requiredPlugin, jsPlugin];
      }
    },
    {
      name: 'removed',
      buildPipeline(requiredPlugin, jsPlugin, assetState) {
        const pipeline = [requiredPlugin, jsPlugin];
        requiredPlugin.createOfflineDspState = async () => {
          pipeline.splice(pipeline.indexOf(requiredPlugin), 1);
          return assetState;
        };
        return pipeline;
      }
    },
    {
      name: 'reordered-out',
      buildPipeline(requiredPlugin, jsPlugin, assetState) {
        const pipeline = [jsPlugin, requiredPlugin];
        const executeProcessor = jsPlugin.executeProcessor;
        let reordered = false;
        jsPlugin.executeProcessor = (...args) => {
          if (!reordered) {
            reordered = true;
            pipeline.splice(pipeline.indexOf(requiredPlugin), 1);
            pipeline.unshift(requiredPlugin);
          }
          return executeProcessor(...args);
        };
        requiredPlugin.createOfflineDspState = async () => assetState;
        return pipeline;
      }
    }
  ];

  for (const scenario of scenarios) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls);
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });
      const requiredPlugin = createGainPlugin(calls, {
        id: `required-hybrid-membership-${scenario.name}`,
        gain: 2
      });
      requiredPlugin.offlineDspAssetRequired = true;
      const jsPlugin = createGainPlugin(calls, { id: `island-${scenario.name}`, gain: 3 });
      class OfflineJsIslandPlugin {}
      Object.defineProperty(jsPlugin, 'constructor', { value: OfflineJsIslandPlugin });
      const assetState = {
        assets: new Map([[0, {
          payload: new ArrayBuffer(16),
          footprintBytes: 16,
          processingChannels: 2,
          formatTag: 1
        }]])
      };
      const pipeline = scenario.buildPipeline(requiredPlugin, jsPlugin, assetState);

      await assert.rejects(
        processor.processAudioFile(file, pipeline),
        error => error?.userMessageKey === 'irReverb.error.prepare',
        `${scenario.name} must reject the file render`
      );
      assert.equal(calls.some(call =>
        call[0] === 'executeProcessor' && call[1] === requiredPlugin.id), false);
      assert.ok(calls.some(call => call[0] === 'dspWarning' &&
        call[1].includes('required asset execution failed')));
    });
  }
});

test('offline rollout validates parameter hashes before creating an engine', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls, { packerHash: 0x87654321 });
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });

    const result = await processor.processAudioFile(file, [
      createGainPlugin(calls, { id: 'hash-mismatch', gain: 2 })
    ]);

    assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [2, 4]);
    assert.equal(calls.some(call => call[0] === 'dspInstantiate'), false);
    assert.ok(calls.some(call => call[0] === 'executeProcessor'));
  });
});

test('offline preference prevents WASM instantiation', async () => {
  await withOfflineGlobals({
    window: { audioPreferences: { useWasmDsp: false } }
  }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls);
    const { processor, file } = createHarness(calls, {
      audioBuffer: createGeneratedAudioBuffer(2, 2),
      offlineProcessorOptions: runtime.dependencies
    });

    await processor.processAudioFile(file, [
      createGainPlugin(calls, { id: 'javascript-only', gain: 2 })
    ]);

    assert.equal(calls.some(call => call[0] === 'dspInstantiate'), false);
    assert.ok(calls.some(call => call[0] === 'executeProcessor'));
  });
});

test('offline setup failures remain JavaScript-only and release partially prepared engines', async () => {
  const cases = [
    { runtimeOptions: { moduleInfoError: new Error('module lookup failed') }, closes: 0 },
    { runtimeOptions: { instantiateError: new Error('instantiate failed') }, closes: 0 },
    { runtimeOptions: { bindingOptions: { prepareStatus: -1 } }, closes: 1 },
    { runtimeOptions: { bindingOptions: { parameterStatus: -5 } }, closes: 1 }
  ];

  for (const failureCase of cases) {
    await withOfflineGlobals({ window: {} }, async ({ calls }) => {
      const runtime = createFakeDspRuntime(calls, failureCase.runtimeOptions);
      const { processor, file } = createHarness(calls, {
        audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
        offlineProcessorOptions: runtime.dependencies
      });

      const result = await processor.processAudioFile(file, [
        createGainPlugin(calls, { id: 'setup-fallback', gain: 2 })
      ]);

      assert.deepEqual([...result.encodedBuffer.getChannelData(0)], [2, 4]);
      assert.ok(calls.some(call => call[0] === 'executeProcessor'));
      assert.ok(calls.some(call => call[0] === 'dspWarning'));
      assert.equal(calls.filter(call => call[0] === 'dspClose').length, failureCase.closes);
    });
  }
});

test('each offline export gets a fresh engine from the cached module and destroys it', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls);
    const { processor, file } = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: runtime.dependencies
    });
    const plugin = createGainPlugin(calls, { id: 'gain', gain: 2 });

    await processor.processAudioFile(file, [plugin]);
    await processor.processAudioFile(file, [plugin]);

    assert.equal(runtime.bindings.length, 2);
    assert.equal(calls.filter(call => call[0] === 'dspInstantiate').length, 2);
    assert.equal(calls.filter(call => call[0] === 'dspCreateEngine').length, 2);
    assert.equal(calls.filter(call => call[0] === 'dspClose').length, 2);
    assert.equal(calls.some(call => call[0] === 'dspLoadModule'), false);
  });
});

test('offline cancellation and render errors destroy active WASM instances and engines', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const cancellationRuntime = createFakeDspRuntime(calls);
    const cancellationHarness = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: cancellationRuntime.dependencies
    });
    const cancelled = await cancellationHarness.processor.processAudioFile(
      cancellationHarness.file,
      [createGainPlugin(calls, { id: 'cancelled', gain: 2 })],
      () => cancellationHarness.processor.cancelProcessing()
    );
    assert.equal(cancelled, null);

    const errorRuntime = createFakeDspRuntime(calls);
    const errorHarness = createHarness(calls, {
      audioBuffer: createAudioBuffer([[1, 2], [10, 20]]),
      offlineProcessorOptions: errorRuntime.dependencies,
      offlineContextOptions: { renderError: new Error('render failed') }
    });
    await assert.rejects(
      () => errorHarness.processor.processAudioFile(errorHarness.file, [
        createGainPlugin(calls, { id: 'render-error', gain: 2 })
      ]),
      /File processing error: Processing failed: render failed/
    );

    assert.equal(calls.filter(call => call[0] === 'dspDestroyInstance').length, 2);
    assert.equal(calls.filter(call => call[0] === 'dspClose').length, 2);
  });
});


test('streamed offline export preloads before activation and resumes the same graph block', async () => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls);
    const instantiate = runtime.dependencies.instantiateDsp;
    let resident = false, pending = null, commits = 0, attempts = 0, closes = 0;
    const generation = { low: 7, high: 2 };
    runtime.dependencies.instantiateDsp = async payload => {
      const binding = await instantiate(payload);
      binding.hasOfflineGraph = binding.hasSfzSampleStreaming = () => true;
      binding.configureSfzSampleStream = () => { calls.push(['streamConfigure']); return 0; };
      binding.publishSfzSamplePage = () => { resident = true; return 0; };
      const assetState = binding.instanceAssetState;
      binding.instanceAssetState = (...args) => {
        assert.equal(resident, true, 'activation must wait for resident pages');
        return assetState(...args);
      };
      binding.graphConfigureOffline = () => { calls.push(['graphConfigure']); return 0; };
      binding.graphPrepareOffline = () => generation;
      binding.takeSfzSampleRequests = () => [{ generation: 1, sample: 0, pageIndex: 2 }];
      binding.graphProcessOffline = (channels, frames, time, token) => {
        attempts++;
        assert.equal(token, generation);
        const combined = binding.getArenaViews().combined;
        if (!pending) {
          pending = { channels, frames, time, input: combined.slice(0, channels * frames) };
          combined.fill(999);
          return 1;
        }
        assert.deepEqual({ channels, frames, time }, {
          channels: pending.channels, frames: pending.frames, time: pending.time
        });
        assert.equal(combined[0], -88, 'host must not recopy the input on retry');
        combined.set(pending.input.map(value => value * 2));
        pending = null;
        commits++;
        return 0;
      };
      return binding;
    };
    const { processor, file } = createHarness(calls, {
      audioBuffer: createGeneratedAudioBuffer(2, 259), offlineProcessorOptions: runtime.dependencies
    });
    const plugin = createGainPlugin(calls, { id: 'streamed' });
    plugin.offlineDspAssetRequired = true;
    plugin.getWasmAssets = () => new Map([[0, {
      payload: new Uint8Array(16), footprintBytes: 16, processingChannels: 2,
      async sampleProviderFactory({ onProvider, publish }) {
        const provider = {
          async requestPages(requests) {
            assert.equal(requests[0].pageIndex, 2);
            runtime.bindings[0].getArenaViews().combined.fill(-88);
            await Promise.resolve();
          },
          close() { closes++; }
        };
        onProvider(provider);
        assert.ok(calls.some(call => call[0] === 'streamConfigure'));
        assert.equal(calls.some(call => call[0] === 'dspAssetState'), false);
        assert.equal(await publish({}), true);
        return provider;
      }
    }]]);
    const result = await processor.processAudioFile(file, [plugin]);
    assert.equal(commits, 3);
    assert.equal(attempts, 6);
    assert.equal(closes, 1);
    assert.equal(calls.filter(call => call[0] === 'graphConfigure').length, 1);
    assert.equal(calls.some(call => call[0] === 'dspPipelineProcess'), false);
    assert.equal(calls.some(call => call[0] === 'executeProcessor'), false);
    assert.equal(result.encodedBuffer.getChannelData(1)[258], Math.fround(Math.fround(3.58) * 2));
  });
});

test('cancel while a sample provider opens closes it before the factory resolves', async () => {
  const opened = deferred(), released = deferred();
  const workers = createAcceptanceCostWorkerPool();
  const bytes = await fs.readFile(new URL('../../plugins/dsp/effetune-dsp.wasm', import.meta.url));
  const meta = JSON.parse(await fs.readFile(new URL('../../plugins/dsp/effetune-dsp.meta.json', import.meta.url)));
  const asset = await compileAcceptanceInstrument('<region> sample=tone.wav key=60', {
    stream: true, samples: new Map([['tone.wav', { frames: 4096, channels: 1, sampleRate: 48000,
      revision: 'a'.repeat(64) }]])
  });
  let closes = 0, destroyed = 0;
  let factoryReturned = false;
  asset.sampleProviderFactory = async ({ onProvider }) => {
    const provider = { close() { closes++; released.resolve(); } };
    onProvider(provider); opened.resolve();
    await released.promise;
    factoryReturned = true;
    return provider;
  };
  class SoundFontPlayerPlugin {
    constructor() { this.id = 1; this.enabled = true; this.channel = 'A'; }
    getParameters() { return { enabled: true, channel: 'A', inputBus: 0, outputBus: 0,
      mc: 0, pl: 64, og: 0 }; }
    getWasmAssets() { return new Map([[0, asset]]); }
  }
  const processor = new OfflineProcessor({}, {}, {
    getModuleInfo: async () => ({ bytes, meta, paramPackers: DSP_PARAM_PACKERS }),
    async instantiateDsp(...args) {
      const binding = await instantiateDsp(...args), destroy = binding.destroyInstance.bind(binding);
      binding.destroyInstance = id => { destroyed++; return destroy(id); };
      return binding;
    }, warning: message => assert.fail(message)
  });
  let guard;
  try {
    await withGlobals({ Worker: workers.Worker, window: { audioPreferences: { useWasmDsp: true } } }, async () => {
      const staging = processor.createOfflineDspSession([new SoundFontPlayerPlugin()], 48000, 2);
      await Promise.race([opened.promise, staging.then(() => assert.fail('Provider must open before staging completes')),
        new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('Sample provider did not open')), 10000); })]);
      clearTimeout(guard);
      const session = processor.offlineDspSession;
      assert.equal(factoryReturned, false);
      processor.cancelProcessing();
      assert.equal(closes, 1);
      assert.equal(factoryReturned, false, 'cancellation closes the provider before its factory resumes');
      assert.equal(await staging, null);
      assert.equal(destroyed, 1);
      assert.equal(session.closed, true);
    });
  } finally {
    clearTimeout(guard);
    processor.cancelProcessing();
    await workers.close();
  }
});

test('terminal offline graph failure flushes script diagnostics before plain export failure and cleanup', async t => {
  await withOfflineGlobals({ window: {} }, async ({ calls }) => {
    const runtime = createFakeDspRuntime(calls), instantiate = runtime.dependencies.instantiateDsp;
    let terminal = false, read = false;
    const text = new TextEncoder().encode('script fault at private pc=9');
    const packet = new Uint8Array((24 + text.length + 3) & ~3), view = new DataView(packet.buffer);
    view.setUint16(0, 33, true); view.setUint16(2, 1, true);
    view.setUint16(12, 8 + text.length, true); view.setUint16(20, text.length, true); packet.set(text, 24);
    t.mock.method(console, 'debug', (...args) => calls.push(['scriptDiagnostic', ...args]));
    runtime.dependencies.instantiateDsp = async payload => {
      const binding = await instantiate(payload);
      binding.hasOfflineGraph = () => true;
      binding.graphConfigureOffline = () => 0;
      binding.graphPrepareOffline = () => ({ low: 1, high: 0 });
      binding.graphProcessOffline = () => { terminal = true; return -2; };
      binding.instanceMidiState = () => terminal ? 8 : 0;
      binding.telemetryRead = target => {
        if (read) return 0;
        read = true; target.set(packet); return packet.length;
      };
      return binding;
    };
    const { processor, file } = createHarness(calls, { audioBuffer: createGeneratedAudioBuffer(2, 259),
      offlineProcessorOptions: runtime.dependencies });
    const plugin = createGainPlugin(calls, { id: 'terminal' });
    plugin.offlineDspAssetRequired = true;
    plugin.getWasmAssets = () => new Map([[0, { payload: new Uint8Array(16), footprintBytes: 16, processingChannels: 2 }]]);
    await assert.rejects(processor.processAudioFile(file, [plugin]), error => {
      assert.equal(error.userMessageKey, 'sfzNotePlayer.error.playback');
      assert.doesNotMatch(error.message, /pc=|script fault|-2/);
      return true;
    });
    const diagnostic = calls.findIndex(call => call[0] === 'scriptDiagnostic');
    assert.ok(diagnostic >= 0);
    assert.ok(diagnostic < calls.findIndex(call => call[0] === 'dspClose'));
    assert.equal(calls.filter(call => call[0] === 'dspClose').length, 1);
    assert.equal(calls.some(call => call[0] === 'encodeAudio'), false);
  });
});
