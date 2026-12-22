import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AudioIOManager,
  MIC_DENIED_PREFIX
} from '../../js/audio/audio-io-manager.js';
import {
  NO_AUDIO_INPUT_DEVICE_ID,
  SYSTEM_AUDIO_INPUT_DEVICE_ID
} from '../../js/audio/audio-device-constants.js';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';

class FakeNode {
  constructor(name, calls, options = {}) {
    this.name = name;
    this.calls = calls;
    this.options = options;
    this.connections = [];
    this.gain = { value: 1 };
    this.channelCount = options.channelCount ?? 2;
    this.channelCountMode = 'max';
    this.channelInterpretation = 'speakers';
  }

  connect(target) {
    this.calls.push(['connect', this.name, target?.name ?? target?.constructor?.name ?? 'target']);
    this._connectCount = (this._connectCount || 0) + 1;
    if (this.options.failConnectAfter && this._connectCount >= this.options.failConnectAfter) {
      throw new Error(`${this.name} connect failed`);
    }
    if (this.options.failConnect) {
      throw new Error(`${this.name} connect failed`);
    }
    this.connections.push(target);
    return { from: this, to: target };
  }

  disconnect(target) {
    this.calls.push(['disconnect', this.name, target?.name ?? 'all']);
    if (this.options.failDisconnect) {
      throw new Error(`${this.name} disconnect failed`);
    }
    this.connections = [];
  }

  start() {
    this.calls.push(['start', this.name]);
    if (this.options.failStart) {
      throw new Error(`${this.name} start failed`);
    }
  }

  stop() {
    this.calls.push(['stop', this.name]);
  }
}

function createAudioContext(calls, options = {}) {
  const destination = new FakeNode('destination', calls, { channelCount: options.channelCount ?? 2 });
  const audioContext = {
    sampleRate: options.sampleRate ?? 48000,
    destination,
    state: options.state ?? 'running',
    sinkId: options.sinkId ?? 'default',
    createGain() {
      if (options.failCreateGain) throw new Error('createGain failed');
      return new FakeNode('gain', calls, options.gainOptions);
    },
    createBuffer(channels, length, rate) {
      calls.push(['createBuffer', channels, length, rate]);
      if (options.failCreateBuffer) throw new Error('createBuffer failed');
      return { channels, length, rate };
    },
    createBufferSource() {
      return new FakeNode('bufferSource', calls, options.bufferSourceOptions);
    },
    createMediaStreamSource(stream) {
      calls.push(['createMediaStreamSource', stream?.id]);
      if (options.failCreateMediaStreamSource) throw new Error('media source failed');
      return new FakeNode('mediaStreamSource', calls);
    },
    resume: async () => {
      calls.push(['resume']);
      if (options.resumeReject) throw new Error('resume failed');
      if (options.resumeToRunning !== false) audioContext.state = 'running';
    }
  };
  if (options.mediaDestination !== false) {
    audioContext.createMediaStreamDestination = () => {
      calls.push(['createMediaStreamDestination']);
      if (options.failMediaDestination) throw new Error('destination failed');
      return {
        name: 'mediaDestination',
        stream: Object.prototype.hasOwnProperty.call(options, 'destinationStream') ? options.destinationStream : { id: 'stream' }
      };
    };
  }
  if (options.scriptProcessor !== false) {
    audioContext.createScriptProcessor = (...args) => {
      calls.push(['createScriptProcessor', ...args]);
      return new FakeNode('scriptProcessor', calls, options.scriptProcessorOptions);
    };
  }
  if (options.javaScriptNode) {
    delete audioContext.createScriptProcessor;
    audioContext.createJavaScriptNode = (...args) => {
      calls.push(['createJavaScriptNode', ...args]);
      return new FakeNode('javaScriptNode', calls, options.scriptProcessorOptions);
    };
  }
  if (options.contextSetSinkId) {
    audioContext.setSinkId = async sinkId => {
      calls.push(['ctx.setSinkId', sinkId]);
      if (options.contextSetSinkIdReject) throw new Error('ctx sink failed');
      audioContext.sinkId = sinkId;
    };
  }
  return audioContext;
}

function createAudioClass(calls, options = {}) {
  return class FakeAudio {
    constructor() {
      if (options.constructorThrows) throw new Error('Audio constructor failed');
      this.name = 'audioElement';
      this.autoplay = false;
      this.volume = 0;
      this.muted = true;
      this.paused = options.paused ?? true;
      this.readyState = options.readyState ?? 4;
      this.sinkId = options.initialSinkId ?? '';
      this.srcObject = null;
      this.listeners = new Map();
      if (!options.noSinkId) {
        this.setSinkId = async sinkId => {
          calls.push(['audio.setSinkId', sinkId]);
          const rejection = options.rejectSinkIds?.get?.(sinkId) ?? options.rejectSinkId;
          if (rejection) throw new Error(`sink ${sinkId} failed`);
          this.sinkId = sinkId;
        };
      }
    }

    async play() {
      calls.push(['audio.play']);
      if (options.playReject) throw new Error('play failed');
      this.paused = false;
    }

    pause() {
      calls.push(['audio.pause']);
      this.paused = true;
    }

    addEventListener(type, listener) {
      calls.push(['audio.addEventListener', type]);
      this.listeners.set(type, listener);
    }

    dispatch(type, event = {}) {
      this.listeners.get(type)?.({ target: this, ...event });
    }
  };
}

function createContextManager(calls, options = {}) {
  const audioContext = createAudioContext(calls, options.audioContext);
  return {
    audioContext,
    workletNode: Object.prototype.hasOwnProperty.call(options, 'workletNode')
      ? options.workletNode
      : new FakeNode('worklet', calls, options.workletOptions),
    isFirstLaunch: Boolean(options.isFirstLaunch)
  };
}

function createStream(id = 'mic') {
  const tracks = [{ stopped: false, stop() { this.stopped = true; } }];
  return { id, tracks, getTracks: () => tracks };
}

function createDisplayStream(id = 'display', { audioReadyState = 'live' } = {}) {
  const makeTrack = kind => ({
    kind,
    readyState: kind === 'audio' ? audioReadyState : 'live',
    stopped: false,
    stop() { this.stopped = true; this.readyState = 'ended'; },
    addEventListener() {},
    removeEventListener() {}
  });
  let tracks = [makeTrack('video'), makeTrack('audio')];
  const stream = {
    id,
    get tracks() { return tracks; },
    videoTrack: tracks[0],
    audioTrack: tracks[1],
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter(track => track.kind === 'audio'),
    getVideoTracks: () => tracks.filter(track => track.kind === 'video'),
    removeTrack(track) { tracks = tracks.filter(entry => entry !== track); }
  };
  return stream;
}

function createWindow(calls, options = {}) {
  let preferences = options.preferences ?? null;
  return {
    electronAPI: options.electronAPI ?? null,
    electronIntegration: options.electronIntegration ?? (options.electron ? {
      isElectron: true,
      isElectronEnvironment: () => true,
      loadAudioPreferences: async () => {
        calls.push(['loadAudioPreferences']);
        if (options.loadPrefsReject) throw new Error('prefs failed');
        return preferences;
      },
      async saveAudioPreferences(nextPreferences, saveOptions) {
        calls.push(['saveAudioPreferences', { ...nextPreferences }, { ...saveOptions }]);
        preferences = nextPreferences;
        this.audioPreferences = nextPreferences;
        return options.savePrefsResult ?? true;
      }
    } : null),
    audioPreferences: options.audioPreferences,
    audioManager: Object.prototype.hasOwnProperty.call(options, 'audioManager')
      ? options.audioManager
      : {
          reset: async prefs => calls.push(['audioManager.reset', prefs]),
          rebuildPipeline: async force => calls.push(['audioManager.rebuildPipeline', force])
        },
    app: options.app ?? null,
    originalConnectMethod: options.originalConnectMethod
  };
}

function createNavigator(calls, options = {}) {
  return {
    mediaDevices: {
      getUserMedia: async constraints => {
        calls.push(['getUserMedia', JSON.parse(JSON.stringify(constraints))]);
        const next = options.getUserMediaQueue?.shift?.();
        if (next instanceof Error) throw next;
        if (next) return next;
        if (options.getUserMediaReject) throw options.getUserMediaReject;
        return createStream();
      },
      getDisplayMedia: async constraints => {
        calls.push(['getDisplayMedia', JSON.parse(JSON.stringify(constraints))]);
        const next = options.getDisplayMediaQueue?.shift?.();
        if (next instanceof Error) throw next;
        return next ?? createDisplayStream();
      },
      enumerateDevices: async () => {
        calls.push(['enumerateDevices']);
        if (options.enumerateReject) throw new Error('enumerate failed');
        return options.devices ?? [];
      }
    }
  };
}

async function withAudioIO(options, callback) {
  const calls = [];
  const intervals = new Map();
  let nextTimerId = 1;
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const contextManager = createContextManager(calls, options.context ?? {});
  const windowRef = createWindow(calls, options.window ?? {});
  const navigatorRef = createNavigator(calls, options.navigator ?? {});
  const AudioClass = createAudioClass(calls, options.audio ?? {});
  let consoleErrorCalls = 0;
  await withGlobals({
    window: windowRef,
    navigator: navigatorRef,
    Audio: AudioClass,
    setInterval: (callbackFn, ms) => {
      const id = nextTimerId++;
      intervals.set(id, { callbackFn, ms });
      calls.push(['setInterval', ms]);
      return id;
    },
    clearInterval: id => {
      calls.push(['clearInterval', id]);
      intervals.delete(id);
    },
    setTimeout: (callbackFn, ms, ...args) => {
      if (options.immediateTimeouts) {
        const id = nextTimerId++;
        Promise.resolve().then(() => callbackFn(...args));
        return id;
      }
      return realSetTimeout(callbackFn, ms, ...args);
    },
    clearTimeout: id => {
      if (!options.immediateTimeouts) realClearTimeout(id);
    },
    console: {
      log: (...args) => calls.push(['console.log', ...args]),
      warn: (...args) => calls.push(['console.warn', ...args]),
      error: (...args) => {
        calls.push(['console.error', ...args]);
        consoleErrorCalls += 1;
        const injectedError = options.consoleErrorFailure?.(consoleErrorCalls, args);
        if (injectedError) throw injectedError;
      }
    }
  }, async () => {
    const manager = new AudioIOManager(contextManager);
    await callback({ manager, contextManager, calls, intervals, windowRef, navigatorRef });
  });
}

function permissionError(name = 'NotAllowedError') {
  const error = new Error(name);
  error.name = name;
  return error;
}

test('constructor and audio input handle success, fallbacks, permission recovery, and fatal setup errors', async () => {
  await withAudioIO({}, async ({ manager, calls }) => {
    assert.equal(manager.stream, null);
    const result = await manager.initAudioInput();
    assert.equal(result, '');
    assert.ok(calls.some(call => call[0] === 'createMediaStreamSource'));
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {
        requestMicrophoneAccess: async () => {}
      },
      preferences: { inputDeviceId: 'saved' }
    },
    navigator: {
      getUserMediaQueue: [permissionError(), createStream('default')]
    }
  }, async ({ manager, calls }) => {
    assert.equal(await manager.initAudioInput(), '');
    assert.deepEqual(calls.filter(call => call[0] === 'getUserMedia').map(call => call[1].audio.deviceId), [
      { exact: 'saved' },
      undefined
    ]);
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {
        clearMicrophonePermission: async () => {}
      },
      preferences: { inputDeviceId: 'saved' }
    },
    navigator: {
      getUserMediaQueue: [permissionError(), permissionError(), createStream('recovered')]
    }
  }, async ({ manager }) => {
    assert.equal(await manager.initAudioInput(), '');
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {
        clearMicrophonePermission: async () => { throw new Error('clear failed'); }
      }
    },
    navigator: {
      getUserMediaReject: permissionError('PermissionDeniedError')
    }
  }, async ({ manager }) => {
    const result = await manager.initAudioInput();
    assert.ok(result.startsWith(MIC_DENIED_PREFIX));
  });

  await withAudioIO({
    navigator: {
      getUserMediaReject: new Error('offline')
    }
  }, async ({ manager }) => {
    const result = await manager.initAudioInput();
    assert.ok(result.startsWith(MIC_DENIED_PREFIX));
    assert.equal(manager.sourceNode.name, 'gain');
  });

  await withAudioIO({
    context: { audioContext: { failCreateBuffer: true } },
    navigator: {
      getUserMediaReject: new Error('offline')
    }
  }, async ({ manager }) => {
    assert.match(await manager.initAudioInput(), /^Audio Error: createBuffer failed/);
  });
});

test('a stream is stopped exactly once when its media source node cannot be created', async () => {
  const tracks = Array.from({ length: 2 }, () => ({
    readyState: 'live',
    stopCount: 0,
    stop() {
      this.stopCount++;
      this.readyState = 'ended';
    }
  }));
  const stream = { id: 'unadoptable', getTracks: () => tracks };
  await withAudioIO({
    context: { audioContext: { failCreateMediaStreamSource: true } },
    navigator: { getUserMediaQueue: [stream] }
  }, async ({ manager }) => {
    await assert.rejects(
      manager.beginReacquireAudioInput({ requireVisible: false, preferences: {} }),
      /media source failed/
    );
    assert.deepEqual(tracks.map(track => track.stopCount), [1, 1]);
    assert.equal(manager.inputStream, null);
    manager._stopStreamTracksOnce(stream);
    assert.deepEqual(tracks.map(track => track.stopCount), [1, 1]);
  });
});

test('audio input handles saved-device permission failures and non-permission fallbacks', async () => {
  let requestedMicrophoneAccess = false;
  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {
        requestMicrophoneAccess: async () => {
          requestedMicrophoneAccess = true;
        }
      },
      preferences: { inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID }
    }
  }, async ({ manager, calls }) => {
    assert.equal(await manager.initAudioInput(), '');
    assert.equal(calls.some(call => call[0] === 'getUserMedia'), false);
    assert.equal(requestedMicrophoneAccess, false);
    assert.equal(manager.sourceNode.name, 'gain');
    const runningSilentSource = manager.sourceNode;
    assert.equal(manager.silentInputGainNode, runningSilentSource);
    assert.equal(manager.silentInputBufferSource.buffer.channels, 2);
    assert.equal(manager.silentInputBufferSource.loop, true);
    const startCount = calls.filter(call => call[0] === 'start' &&
      call[1] === 'bufferSource').length;
    assert.equal(manager.ensureSilentSourceFallback(), runningSilentSource);
    assert.equal(calls.filter(call => call[0] === 'start' &&
      call[1] === 'bufferSource').length, startCount);

    const replacementSilentInput = manager.createSilentSourceFallback();
    assert.notEqual(replacementSilentInput, runningSilentSource);

    manager.contextManager.workletNode = new FakeNode('worklet', calls);
    manager.outputGainNode = new FakeNode('outputGain', calls);
    assert.equal(await manager.connectAudioNodes(), '');
    assert.ok(calls.some(call => call[0] === 'connect' && call[1] === 'gain' && call[2] === 'worklet'));
    assert.ok(calls.some(call => call[0] === 'connect' && call[1] === 'worklet' && call[2] === 'outputGain'));
  });

  await withAudioIO({
    window: {
      audioPreferences: { inputDeviceId: 'web-mic' }
    }
  }, async ({ manager, calls }) => {
    assert.equal(await manager.initAudioInput({
      inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID
    }), '');
    assert.equal(calls.some(call => call[0] === 'getUserMedia'), false);
    assert.equal(manager.sourceNode.name, 'gain');
  });

  await withAudioIO({
    window: {
      audioPreferences: { inputDeviceId: 'web-mic' }
    }
  }, async ({ manager, calls }) => {
    assert.equal(await manager.initAudioInput(), '');
    assert.deepEqual(calls.find(call => call[0] === 'getUserMedia')[1].audio.deviceId, { exact: 'web-mic' });
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {
        clearMicrophonePermission: async () => { throw new Error('clear failed'); }
      },
      preferences: { inputDeviceId: 'saved' }
    },
    navigator: {
      getUserMediaQueue: [permissionError(), permissionError()]
    }
  }, async ({ manager }) => {
    assert.ok((await manager.initAudioInput()).startsWith(MIC_DENIED_PREFIX));
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {},
      preferences: { inputDeviceId: 'saved' }
    },
    navigator: {
      getUserMediaQueue: [permissionError(), permissionError('PermissionDeniedError')]
    }
  }, async ({ manager }) => {
    assert.ok((await manager.initAudioInput()).startsWith(MIC_DENIED_PREFIX));
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {},
      preferences: { inputDeviceId: 'saved' }
    },
    navigator: {
      getUserMediaQueue: [permissionError(), new Error('device gone')]
    }
  }, async ({ manager }) => {
    assert.ok((await manager.initAudioInput()).startsWith(MIC_DENIED_PREFIX));
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {
        clearMicrophonePermission: async () => {}
      }
    },
    navigator: {
      getUserMediaQueue: [permissionError(), createStream('after-clear')]
    }
  }, async ({ manager }) => {
    assert.equal(await manager.initAudioInput(), '');
  });

  await withAudioIO({
    window: {
      electron: true,
      electronAPI: {}
    },
    navigator: {
      getUserMediaReject: permissionError()
    }
  }, async ({ manager }) => {
    assert.ok((await manager.initAudioInput()).startsWith(MIC_DENIED_PREFIX));
  });
});

test('a wider processing bus connects directly to the discrete stereo destination', async () => {
  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true, channelCount: 2 } },
    window: {
      electron: true,
      electronAPI: { platform: 'linux' },
      preferences: { outputDeviceId: 'speaker', outputChannels: 16 }
    }
  }, async ({ manager, contextManager, calls }) => {
    contextManager.outputChannelCount = 16;
    manager.sourceNode = new FakeNode('source', calls);
    assert.equal(await manager.initAudioOutput(), '');
    assert.equal(await manager.connectAudioNodes(), '');
    assert.equal(manager.directOutputMode, true);
    assert.equal(manager.destinationNode, null);
    assert.equal(manager.audioElement, null);
    assert.equal(contextManager.audioContext.destination.channelCount, 2);
    assert.equal(contextManager.audioContext.destination.channelInterpretation, 'discrete');
    assert.equal(contextManager.audioContext.destination.channelCountMode, 'explicit');
    assert.deepEqual(manager.outputGainNode.connections, [contextManager.audioContext.destination]);
    manager.cleanupAudio();
  });
});

test('Linux widens media output only for an exact, uniquely identified PulseAudio sink', async t => {
  const speaker = { kind: 'audiooutput', deviceId: 'speaker', groupId: 'group', label: 'Surround DAC' };
  const defaultDevice = { kind: 'audiooutput', deviceId: 'default', groupId: 'group', label: 'Default' };
  const nativeSink = { id: 'pulse-sink', name: speaker.label, channels: 6, isDefault: true };
  for (const fixture of [
    { name: 'explicit match', selected: 'speaker', expected: 6 },
    { name: 'context sink fails but media can select the confirmed device', selected: 'speaker', rejectContextSink: true, expected: 6 },
    { name: 'verified default alias', selected: 'default', expected: 6 },
    { name: 'medium keeps the processing prefix', selected: 'speaker', nativeSinks: [{...nativeSink, channels: 12}], expected: 8 },
    { name: 'media capacity stays independent of the processing width', selected: 'speaker', processing: 4,
      nativeSinks: [{...nativeSink, channels: 12}], expected: 4, capacity: 8 },
    { name: 'stereo sink', selected: 'speaker', nativeSinks: [{...nativeSink, channels: 2}], expected: 0 },
    { name: 'no matching label', selected: 'speaker', nativeSinks: [{...nativeSink, name: 'Unrelated DAC'}], expected: 0 },
    { name: 'ambiguous browser description', selected: 'speaker', browserDevices: [defaultDevice, speaker, {...speaker, deviceId: 'duplicate'}], expected: 0 },
    { name: 'ambiguous native description', selected: 'speaker', nativeSinks: [nativeSink, {...nativeSink, id: 'duplicate'}], expected: 0 },
    { name: 'unverified default', selected: 'default', nativeSinks: [{...nativeSink, isDefault: false}], expected: 0 },
    { name: 'unmatched default group', selected: 'default', browserDevices: [{...defaultDevice, groupId: ''}, speaker], expected: 0 },
    { name: 'non-PulseAudio listing', selected: 'speaker', backend: 'ALSA', expected: 0 },
    { name: 'unavailable listing', selected: 'speaker', unavailable: true, expected: 0 },
    { name: 'direct route wide enough', selected: 'speaker', physical: 8, expected: 0 }
  ]) {
    await t.test(fixture.name, async () => {
      let listCalls = 0;
      await withAudioIO({
        context: { audioContext: { contextSetSinkId: true, contextSetSinkIdReject: fixture.rejectContextSink,
          channelCount: fixture.physical || 2 } },
        navigator: { devices: fixture.browserDevices || [defaultDevice, speaker] },
        window: {
          electron: true,
          electronAPI: { platform: 'linux', audioEngine: { async list() {
            listCalls++;
            if (fixture.unavailable) throw new Error('Native list unavailable');
            return { ok: true, backend: fixture.backend || 'PulseAudio', outputs: fixture.nativeSinks || [nativeSink] };
          } } },
          preferences: { outputDeviceId: fixture.selected, outputChannels: fixture.processing || 16 }
        }
      }, async ({ manager, contextManager, calls }) => {
        contextManager.outputChannelCount = fixture.processing || 16;
        manager.sourceNode = new FakeNode('source', calls);
        assert.equal(await manager.initAudioOutput(), '');
        assert.equal(await manager.connectAudioNodes(), '');
        assert.equal(manager.directOutputMode, !fixture.expected);
        assert.equal(manager.currentOutputDeviceId, fixture.selected);
        if (fixture.expected) {
          assert.equal(manager.audioElement.sinkId, fixture.selected);
          assert.equal(manager.audioElement.muted, false);
          assert.equal(manager.destinationNode.channelCount, fixture.expected);
          assert.equal(manager.destinationNode.channelCountMode, 'explicit');
          assert.equal(manager.destinationNode.channelInterpretation, 'discrete');
          if (fixture.capacity) assert.equal(manager.getPhysicalOutputChannelCapacity(fixture.selected), fixture.capacity);
          assert.deepEqual(manager.outputGainNode.connections, [manager.destinationNode]);
        } else {
          assert.equal(manager.destinationNode, null);
          assert.deepEqual(manager.outputGainNode.connections, [contextManager.audioContext.destination]);
        }
        if (fixture.physical) assert.equal(listCalls, 0);
        manager.cleanupAudio();
      });
    });
  }
});

test('confirmed Linux media output falls back to the direct selected sink on startup failure', async () => {
  const stream = createStream('surround-output');
  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true, channelCount: 2, destinationStream: stream } },
    audio: { playReject: true },
    navigator: { devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Surround DAC' }] },
    window: { electron: true, electronAPI: { platform: 'linux', audioEngine: { async list() {
      return { ok: true, backend: 'PulseAudio', outputs: [{ name: 'Surround DAC', channels: 6 }] };
    } } }, preferences: { outputDeviceId: 'speaker', outputChannels: 12 } }
  }, async ({ manager, contextManager, calls, windowRef }) => {
    contextManager.outputChannelCount = 12;
    manager.sourceNode = new FakeNode('source', calls);
    assert.equal(await manager.initAudioOutput(), '');
    assert.equal(manager.currentOutputDeviceId, 'speaker');
    assert.equal(manager.audioElement, null);
    assert.equal(stream.tracks[0].stopped, true);
    assert.equal(await manager.connectAudioNodes(), '');
    assert.deepEqual(manager.outputGainNode.connections, [contextManager.audioContext.destination]);
    assert.equal((await windowRef.electronIntegration.loadAudioPreferences()).outputDeviceId, 'speaker');
  });
});

test('Linux multichannel media output is not reused when the physical sink becomes stereo', async () => {
  let physicalChannels = 6;
  let listCalls = 0;
  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true, channelCount: 2 } },
    navigator: { devices: [{kind: 'audiooutput', deviceId: 'speaker', label: 'DAC'}] },
    window: { electron: true, electronAPI: { platform: 'linux', audioEngine: { async list() {
      listCalls++;
      return {ok: true, backend: 'PulseAudio', outputs: [{name: 'DAC', channels: physicalChannels}]};
    } } }, preferences: { outputDeviceId: 'speaker', outputChannels: 16 } }
  }, async ({ manager, contextManager, calls, intervals, navigatorRef, windowRef }) => {
    let deviceChange;
    navigatorRef.mediaDevices.addEventListener = (type, handler) => {
      assert.equal(type, 'devicechange');
      deviceChange = handler;
    };
    navigatorRef.mediaDevices.removeEventListener = (type, handler) => {
      assert.equal(type, 'devicechange');
      assert.equal(handler, deviceChange);
      deviceChange = null;
    };
    contextManager.outputChannelCount = 16;
    assert.equal(await manager.initAudioOutput(), '');
    assert.equal(manager.destinationNode.channelCount, 6);
    const poll = [...intervals.values()][0].callbackFn;
    await poll();
    assert.equal(listCalls, 1, 'steady-state polling does not enumerate native sinks again');
    windowRef.audioManager.powerPolicyController = { enabled: true, getEffectiveState: () => 'SUSPENDED' };
    const unchanged = deviceChange();
    assert.equal(manager.audioElement.paused, true, 'devicechange pauses an open wide stream synchronously');
    assert.equal(await manager.playOutputBridgeForGesture(), false, 'no gesture play until the physical route is confirmed');
    await unchanged;
    assert.equal(listCalls, 2);
    assert.equal(manager.audioElement.paused, true, 'same geometry is confirmed without resuming a suspended route');
    assert.equal(await manager.playOutputBridgeForGesture(), true);
    physicalChannels = 2;
    const changed = deviceChange();
    assert.equal(manager.audioElement.paused, true);
    assert.equal(await manager.playOutputBridgeForGesture(), false);
    await changed;
    assert.equal(listCalls, 3);
    assert.equal(manager.audioElement.paused, true);
    assert.ok(calls.some(call => call[0] === 'audioManager.reset'));
    // Until a reset actually replaces the graph, the unconfirmed wider stream must stay paused.
    await poll();
    assert.equal(listCalls, 4);
    assert.equal(manager.audioElement.paused, true);
    assert.equal(await manager.playOutputBridgeForGesture(), false);
    assert.equal(await manager.reapplyOutputDevice('speaker'), false);
    assert.equal(calls.filter(call => call[0] === 'audio.setSinkId').length, 1);
    manager.cleanupAudio();
    assert.equal(deviceChange, null);
  });
});

test('Linux suspended wide output binds a replacement sink before permitting gesture playback', async () => {
  const devices = [{kind:'audiooutput', deviceId:'old', groupId:'dac-old', label:'DAC'}];
  await withAudioIO({
    context: {audioContext:{contextSetSinkId:true,channelCount:2}},
    navigator: {devices},
    window: {electron:true,electronAPI:{platform:'linux',audioEngine:{async list() {
      return {ok:true,backend:'PulseAudio',outputs:[{name:'DAC',channels:6}]};
    }}},preferences:{outputDeviceId:'old',outputDeviceLabel:'DAC',outputChannels:16}}
  }, async ({manager,contextManager,calls,navigatorRef,windowRef}) => {
    let deviceChange;
    navigatorRef.mediaDevices.addEventListener = (_type,handler) => {deviceChange=handler;};
    contextManager.outputChannelCount = 16;
    assert.equal(await manager.initAudioOutput(), '');
    const element = manager.audioElement;
    assert.equal(element.sinkId, 'old');
    const playCalls = calls.filter(call=>call[0]==='audio.play').length;
    windowRef.audioManager.powerPolicyController = {enabled:true,getEffectiveState:()=> 'SUSPENDED'};
    const setSinkId = element.setSinkId;
    let startBind, finishBind;
    const bindingStarted = new Promise(resolve=>{startBind=resolve;});
    const bindingGate = new Promise(resolve=>{finishBind=resolve;});
    element.setSinkId = async id => {
      if (id==='new') {startBind(); await bindingGate;}
      return setSinkId.call(element,id);
    };
    devices[0] = {kind:'audiooutput',deviceId:'new',groupId:'dac-new',label:'DAC'};
    const checking = deviceChange();
    assert.equal(element.paused,true);
    await bindingStarted;
    assert.equal(element.sinkId,'old');
    assert.equal(await manager.playOutputBridgeForGesture(),false);
    assert.equal(calls.filter(call=>call[0]==='audio.play').length,playCalls);
    finishBind();
    await checking;
    assert.equal(element.sinkId,'new');
    assert.equal(manager.currentOutputDeviceId,'new');
    assert.equal(element.paused,true,'rebinding does not resume suspended playback');
    assert.equal(calls.filter(call=>call[0]==='audio.play').length,playCalls);
    assert.ok(!calls.some(call=>call[0]==='audioManager.reset'));
    assert.equal(await manager.playOutputBridgeForGesture(),true);
    assert.equal(element.paused,false);
    manager.cleanupAudio();
  });
});

test('Linux direct default fallback retries an unopenable wide preferred sink before considering a reset', async () => {
  const rejectedMediaDevices = new Map([['surround',true]]);
  let preferredAvailable = false;
  await withAudioIO({
    context: {audioContext:{contextSetSinkId:true,channelCount:2}},
    audio: {rejectSinkIds:rejectedMediaDevices},
    navigator: {devices:[{kind:'audiooutput',deviceId:'surround',label:'DAC'}]},
    window: {electron:true,electronAPI:{platform:'linux',audioEngine:{async list() {
      return {ok:true,backend:'PulseAudio',outputs:[{name:'DAC',channels:6}]};
    }}},preferences:{outputDeviceId:'surround',outputDeviceLabel:'DAC',outputChannels:16}}
  }, async ({manager,contextManager,calls,intervals,windowRef}) => {
    contextManager.outputChannelCount=16;
    const ctx = contextManager.audioContext;
    ctx.setSinkId=async id=>{
      calls.push(['ctx.setSinkId',id]);
      if (id==='surround' && !preferredAvailable) throw new Error('preferred output unavailable');
      ctx.sinkId=id;
    };
    manager.sourceNode=new FakeNode('source',calls);
    assert.equal(await manager.initAudioOutput(),'');
    assert.equal(await manager.connectAudioNodes(),'');
    assert.equal(manager.currentOutputDeviceId,'default');
    assert.equal(manager.audioElement,null);
    assert.deepEqual(manager.outputGainNode.connections,[ctx.destination]);
    const poll = [...intervals.values()][0].callbackFn;
    const originalAttempts = calls.filter(call=>call[0]==='ctx.setSinkId'&&call[1]==='surround').length;
    for (let i=0;i<3;i++) await poll();
    assert.equal(calls.filter(call=>call[0]==='ctx.setSinkId'&&call[1]==='surround').length,originalAttempts+3);
    assert.ok(!calls.some(call=>call[0]==='audioManager.reset'));
    assert.equal(manager.currentOutputDeviceId,'default');
    assert.deepEqual(manager.outputGainNode.connections,[ctx.destination]);
    preferredAvailable=true;
    rejectedMediaDevices.delete('surround');
    windowRef.audioManager.reset=async()=>{
      calls.push(['audioManager.reset']);
      manager.cleanupAudio();
      return manager.initAudioOutput();
    };
    await poll();
    assert.equal(manager.currentOutputDeviceId,'surround');
    assert.ok(!calls.some(call=>call[0]==='audioManager.reset'),'successful lightweight retry binds before considering geometry');
    await poll();
    assert.equal(calls.filter(call=>call[0]==='audioManager.reset').length,1);
    assert.equal(manager.audioElement.sinkId,'surround');
    assert.equal(manager.destinationNode.channelCount,6);
    manager.cleanupAudio();
  });
});

test('Linux direct output requests graph recovery when the confirmed default route widens', async () => {
  const stereo = {kind:'audiooutput', deviceId:'stereo', groupId:'g-stereo', label:'Stereo DAC'};
  const wide = {kind:'audiooutput', deviceId:'surround', groupId:'g-wide', label:'Surround DAC'};
  const alias = {kind:'audiooutput', deviceId:'default', groupId:'g-stereo', label:'Default'};
  let nativeSink = { name:'Stereo DAC', channels:2, isDefault:true };
  await withAudioIO({
    context: {audioContext:{contextSetSinkId:true, channelCount:2}},
    navigator: {devices:[alias,stereo,wide]},
    window: {electron:true, electronAPI:{platform:'linux',audioEngine:{async list() {
      return {ok:true,backend:'PulseAudio',outputs:[nativeSink]};
    }}}, preferences:{outputDeviceId:'default',outputChannels:16}}
  }, async ({manager,contextManager,calls,navigatorRef}) => {
    let deviceChange;
    navigatorRef.mediaDevices.addEventListener = (_type, handler) => {deviceChange = handler;};
    contextManager.outputChannelCount = 16;
    assert.equal(await manager.initAudioOutput(), '');
    assert.equal(manager.directOutputMode, true);
    assert.equal(await manager.reapplyOutputDevice('default'), true);
    alias.groupId = 'g-wide';
    nativeSink = { name:'Surround DAC', channels:6, isDefault:true };
    await deviceChange();
    assert.ok(calls.some(call => call[0] === 'audioManager.reset'));
    assert.equal(await manager.reapplyOutputDevice('default'), false, 'native widening after sink recovery requests the normal graph reset');
    manager.cleanupAudio();
  });
});

test('desktop output uses the context for every processing width', async () => {
  for (const preferences of [null, { outputDeviceId: 'default' },
    { outputDeviceId: 'speaker', outputChannels: 2, lowLatencyOutput: false },
    { outputDeviceId: 'speaker', outputChannels: 2, lowLatencyOutput: true },
    { outputDeviceId: 'speaker', outputChannels: 8 }]) {
    await withAudioIO({
      context: { audioContext: { contextSetSinkId: true, failMediaDestination: true } },
      audio: { constructorThrows: true },
      window: { electron: true, preferences }
    }, async ({ manager, contextManager, calls, intervals }) => {
      assert.equal(await manager.initAudioOutput(), '');
      assert.equal(manager.outputGainNode.gain.value, 0);
      assert.equal(manager.directOutputMode, true);
      assert.equal(manager.audioContextSinkMode, true);
      assert.equal(manager.audioElement, null);
      assert.equal(manager.destinationNode, null);
      assert.equal(contextManager.audioContext.sinkId, preferences?.outputDeviceId || 'default');
      assert.equal(intervals.size, 1, 'Device recovery must also run for fresh installs and multichannel output');
      manager.sourceNode = new FakeNode('source', calls);
      assert.equal(await manager.connectAudioNodes(), '');
      assert.deepEqual(manager.outputGainNode.connections, [contextManager.audioContext.destination]);
      assert.equal(calls.some(call => call[0] === 'createMediaStreamDestination'), false);
    });
  }
});

test('Web output selects a media element only for a selected stereo sink without AudioContext sink support', async () => {
  for (const contextSetSinkId of [false, true]) {
    for (const outputDeviceId of ['default', 'speaker']) {
      for (const [outputChannels, physicalChannels] of [[2, 2], [6, 2], [6, 6], [16, 6]]) {
        const legacy = !contextSetSinkId && outputDeviceId !== 'default';
        await withAudioIO({
          context: { audioContext: { contextSetSinkId, channelCount: physicalChannels } },
          window: { audioPreferences: { outputDeviceId, outputChannels, lowLatencyOutput: true } }
        }, async ({ manager, calls, contextManager }) => {
          assert.equal(await manager.initAudioOutput(), '');
          assert.equal(manager.directOutputMode, !legacy);
          assert.equal(Boolean(manager.audioElement), legacy);
          assert.equal(Boolean(manager.destinationNode), legacy);
          assert.equal(calls.some(call => call[0] === 'setInterval'), false);
          manager.sourceNode = new FakeNode('source', calls);
          assert.equal(await manager.connectAudioNodes(), '');
          assert.deepEqual(manager.outputGainNode.connections,
            [legacy ? manager.destinationNode : contextManager.audioContext.destination]);
          if (legacy) {
            assert.equal(manager.audioElement.sinkId, 'speaker');
            assert.equal(manager.audioElement.paused, false);
            assert.equal(manager.destinationNode.channelCount, 2);
            assert.equal(manager.destinationNode.channelInterpretation, 'discrete');
            assert.equal(manager.destinationNode.channelCountMode, 'explicit');
          } else if (contextSetSinkId) {
            assert.equal(contextManager.audioContext.sinkId, outputDeviceId);
          } else {
            assert.equal(manager.currentOutputDeviceId, 'default');
          }
        });
      }
    }
  }
});

test('rejected desktop sinks use the default temporarily and recover a saved output with a new ID', async () => {
  const saved = { outputDeviceId: 'missing', outputDeviceLabel: 'USB DAC', outputChannels: 2 };
  let relaunches = 0;
  const devices = [{ kind: 'audiooutput', deviceId: 'default', label: 'System Default' }];
  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } },
    window: { electron: true, electronAPI: { platform: 'darwin' }, preferences: saved,
      app: { _doMacosRelaunch: async () => { relaunches++; } } },
    navigator: { devices }
  }, async ({ manager, contextManager, windowRef, calls, intervals }) => {
    contextManager.diagnosticRequestedOutputId = 'missing';
    let canOpenReconnectedDevice = false;
    contextManager.audioContext.setSinkId = async id => {
      if (id !== 'default' && !(id === 'reconnected' && canOpenReconnectedDevice)) throw new Error('Device not ready');
      contextManager.audioContext.sinkId = id;
    };
    assert.equal(await manager.initAudioOutput(), '');
    assert.equal(manager.currentOutputDeviceId, 'default');
    assert.equal(manager.audioContextSinkMode, true);
    assert.deepEqual(windowRef.audioPreferences, saved);
    assert.equal(calls.some(call => call[0] === 'saveAudioPreferences'), false);
    assert.equal(intervals.size, 1);
    await intervals.values().next().value.callbackFn();
    assert.equal(calls.some(call => call[0] === 'audioManager.reset'), false);
    assert.equal(manager.getDiagnosticDeviceStatus({}).outputMatch, 'fellBackToDefault');
    devices.push({ kind: 'audiooutput', deviceId: 'reconnected', label: 'USB DAC' });
    const poll = intervals.values().next().value.callbackFn;
    await poll();
    assert.equal(manager.currentOutputDeviceId, 'default');
    canOpenReconnectedDevice = true;
    await poll();
    assert.equal(manager.currentOutputDeviceId, 'reconnected');
    assert.equal(contextManager.audioContext.sinkId, 'reconnected');
    assert.equal(manager.getDiagnosticDeviceStatus({}).outputMatch, 'matched');
    await poll();
    assert.equal(relaunches, 0);
    assert.deepEqual(await windowRef.electronIntegration.loadAudioPreferences(), saved);
    assert.equal(calls.some(call => call[0] === 'saveAudioPreferences'), false);
    contextManager.diagnosticRequest = {nativeFeed:true};
    contextManager.audioContext.sinkId = {type:'none'};
    assert.equal(manager.getDiagnosticDeviceStatus({}).outputMatch, 'unknown');
    assert.equal(manager.getDiagnosticDeviceStatus({}).route, 'nativeFeed');
  });
});

test('browser media-output failures fall back to one direct connection and stop the media element', async () => {
  for (const options of [
    { audio: { noSinkId: true } },
    { audio: { constructorThrows: true } },
    { audio: { rejectSinkId: true } },
    { audio: { playReject: true } },
    { context: { audioContext: { failMediaDestination: true } } },
    { context: { audioContext: { mediaDestination: false } } }
  ]) {
    await withAudioIO({ ...options, window: { audioPreferences: { outputDeviceId: 'speaker' } } },
      async ({ manager, calls, contextManager, windowRef }) => {
        assert.equal(await manager.initAudioOutput(), '');
        assert.equal(manager.audioElement, null);
        assert.equal(manager.destinationNode, null);
        assert.equal(manager.directOutputMode, true);
        assert.equal(windowRef.audioPreferences.outputDeviceId, 'default');
        manager.sourceNode = new FakeNode('source', calls);
        assert.equal(await manager.connectAudioNodes(), '');
        assert.deepEqual(manager.outputGainNode.connections, [contextManager.audioContext.destination]);
      });
  }
  await withAudioIO({ window: { audioPreferences: { outputDeviceId: 'speaker' } } }, async ({ manager, calls, contextManager }) => {
    assert.equal(await manager.initAudioOutput(), '');
    const element = manager.audioElement;
    manager.sourceNode = new FakeNode('source', calls);
    await manager.connectAudioNodes();
    element.dispatch('error');
    assert.equal(element.paused, true);
    assert.equal(element.srcObject, null);
    assert.equal(manager.audioElement, null);
    assert.deepEqual(manager.outputGainNode.connections, [contextManager.audioContext.destination]);
  });
  await withAudioIO({ context: { audioContext: { failCreateGain: true } } }, async ({ manager }) => {
    assert.match(await manager.initAudioOutput(), /^Audio Error: createGain failed/);
  });
});

test('connectAudioNodes handles sink modes, web fallback, and error returns', async () => {
  await withAudioIO({
    window: {
      audioPreferences: { outputDeviceId: 'default', outputChannels: 2 }
    }
  }, async ({ manager, contextManager, calls }) => {
    assert.equal(await manager.initAudioOutput(), '');
    assert.equal(manager.audioElement, null);
    manager.sourceNode = new FakeNode('source', calls);
    assert.equal(await manager.connectAudioNodes(), '');
    assert.ok(calls.some(call => call[0] === 'connect' && call[1] === 'gain' && call[2] === 'destination'));

    calls.length = 0;
    const connectSource = source => {
      calls.push(['connectSource', source.name]);
      return true;
    };
    assert.equal(await manager.connectAudioNodes({ connectSource }), '');
    assert.deepEqual(calls.find(call => call[0] === 'connectSource'), ['connectSource', 'source']);
    assert.equal(calls.some(call => call[0] === 'connect' &&
      call[1] === 'source' && call[2] === 'worklet'), false);

    assert.match(
      await manager.connectAudioNodes({ connectSource: () => false }),
      /Pipeline source connection failed/
    );
  });

  await withAudioIO({}, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = contextManager.audioContext.createGain();
    contextManager.audioContext.destination.channelCount = 4;
    assert.equal(await manager.connectAudioNodes(), '');
    assert.equal(contextManager.audioContext.destination.channelCountMode, 'explicit');
  });

  await withAudioIO({
    window: { electron: true, preferences: null }
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = contextManager.audioContext.createGain();
    manager.directOutputMode = true;
    assert.equal(await manager.connectAudioNodes(), '');
    assert.equal(contextManager.audioContext.destination.channelInterpretation, 'discrete');
  });

  await withAudioIO({
    window: { electron: true, preferences: null }
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = contextManager.audioContext.createGain();
    manager.destinationNode = new FakeNode('destinationNode', []);
    assert.equal(await manager.connectAudioNodes(), '');
  });

  await withAudioIO({}, async ({ manager }) => {
    assert.match(await manager.connectAudioNodes(), /missing audio nodes/);
  });

  await withAudioIO({}, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', [], { failConnect: true });
    manager.outputGainNode = contextManager.audioContext.createGain();
    assert.match(await manager.connectAudioNodes(), /Failed to connect audio nodes/);
  });

  await withAudioIO({
    context: { workletOptions: { failConnect: true } }
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = contextManager.audioContext.createGain();
    assert.match(await manager.connectAudioNodes(), /Failed to connect output gain/);
  });

  await withAudioIO({}, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = new FakeNode('gain', [], { failConnect: true });
    assert.match(await manager.connectAudioNodes(), /Failed to connect to default audio destination/);
  });
});

test('connectAudioNodes handles sink-specific failures and web reroute failures', async () => {
  await withAudioIO({
    window: { electron: true, electronAPI: {}, preferences: null }
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = new FakeNode('gain', [], { failConnect: true });
    manager.directOutputMode = true;
    assert.match(await manager.connectAudioNodes(), /Failed to connect to default audio destination/);
  });

  await withAudioIO({
    window: { electron: true, electronAPI: {}, preferences: null }
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = new FakeNode('gain', [], { failConnect: true });
    manager.destinationNode = new FakeNode('destinationNode', []);
    assert.match(await manager.connectAudioNodes(), /Failed to connect to audio destination/);
  });

  await withAudioIO({
    window: {
      electronAPI: {}
    }
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = contextManager.audioContext.createGain();
    assert.equal(await manager.connectAudioNodes(), '');
  });

  await withAudioIO({
    context: { audioContext: { gainOptions: { failDisconnect: true } } }
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = contextManager.audioContext.createGain();
    assert.equal(await manager.connectAudioNodes(), '');
  });

  await withAudioIO({}, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', []);
    manager.outputGainNode = new FakeNode('gain', [], { failConnectAfter: 2 });
    assert.equal(await manager.connectAudioNodes(), '');
  });

  await withAudioIO({}, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', [], { failConnect: true });
    manager.outputGainNode = contextManager.audioContext.createGain();
    assert.match(await manager.connectAudioNodes(), /Failed to connect audio nodes/);
  });

  await withAudioIO({
    consoleErrorFailure: callNumber => callNumber === 1 ? new Error('logger failed') : null
  }, async ({ manager, contextManager }) => {
    manager.sourceNode = new FakeNode('source', [], { failConnect: true });
    manager.outputGainNode = contextManager.audioContext.createGain();
    assert.match(await manager.connectAudioNodes(), /^Audio Error: logger failed/);
  });
});

test('fallback source, output reapply, timeout wrappers, polling, and cleanup maintain lifecycle state', async () => {
  await withAudioIO({}, async ({ manager, calls }) => {
    const node = manager.createFallbackSilentSource();
    assert.equal(node.name, 'gain');
    assert.equal(calls.some(call => call[0] === 'console.warn' && String(call[1]).includes('Source node missing')), true);
  });

  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } }
  }, async ({ manager, contextManager }) => {
    manager.audioContextSinkMode = true;
    assert.equal(await manager.reapplyOutputDevice('ctx'), true);
    contextManager.audioContext.setSinkId = async () => { throw new Error('ctx failed'); };
    assert.equal(await manager.reapplyOutputDevice('ctx'), false);
  });

  await withAudioIO({}, async ({ manager }) => {
    assert.equal(await manager.reapplyOutputDevice('speaker'), false);
    manager.audioElement = new (createAudioClass([], {}))();
    manager.destinationNode = { stream: { id: 'stream' } };
    assert.equal(await manager.reapplyOutputDevice('speaker'), true);
    manager.audioElement.setSinkId = async () => { throw new Error('el failed'); };
    assert.equal(await manager.reapplyOutputDevice('speaker'), false);
  });

  await withAudioIO({}, async ({ manager }) => {
    assert.equal(await manager._setSinkIdWithTimeout({ setSinkId: async () => {} }, 'ok', 20), undefined);
    await assert.rejects(
      manager._setSinkIdWithTimeout({ setSinkId: () => new Promise(() => {}) }, 'hang', 1),
      /timed out/
    );
  });

  await withAudioIO({}, async ({ manager }) => {
    const stream = await manager._acquireStreamWithTimeout(
      () => navigator.mediaDevices.getUserMedia({ audio: true }), 20
    );
    assert.equal(stream.id, 'mic');
  });

  await withAudioIO({
    navigator: {
      getUserMediaQueue: [new Promise(() => {})]
    }
  }, async ({ manager }) => {
    await assert.rejects(manager._acquireStreamWithTimeout(
      () => navigator.mediaDevices.getUserMedia({ audio: true }), 1
    ), /timed out/);
  });

  await withAudioIO({}, async ({ manager, intervals, windowRef }) => {
    manager.startDevicePoll(async () => ({ outputDeviceId: 'speaker' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    }, true);
    assert.equal(intervals.size, 1);
    manager.stopDevicePoll();
    assert.equal(intervals.size, 0);
  });

  await withAudioIO({}, async ({ manager }) => {
    const tracks = [{ stopped: false, stop() { this.stopped = true; } }];
    manager.audioContextSinkMode = true;
    manager.audioElement = new (createAudioClass([], {}))();
    manager.outputGainNode = new FakeNode('gain', []);
    manager.silenceNode = new FakeNode('silence', []);
    manager.stream = { getTracks: () => tracks };
    manager.sourceNode = new FakeNode('source', []);
    manager.destinationNode = {};
    manager.defaultDestinationConnection = {};
    manager.cleanupAudio();
    assert.equal(manager.audioContextSinkMode, false);
    assert.equal(manager.directOutputMode, false);
    assert.equal(tracks[0].stopped, true);
    assert.equal(manager.sourceNode, null);
  });

  await withAudioIO({}, async ({ manager }) => {
    manager.outputGainNode = new FakeNode('gain', [], { failDisconnect: true });
    manager.silenceNode = new FakeNode('silence', [], { failDisconnect: true });
    manager.cleanupAudio();
    assert.equal(manager.outputGainNode, null);
  });
});

test('poll tick handles preference, enumeration, mismatch, reconnect, and play recovery', async () => {
  await withAudioIO({
    window: {
      electronAPI: { platform: 'darwin' },
      app: { _appStartTime: Date.now() }
    }
  }, async ({ manager }) => {
    let called = false;
    await manager._pollTick(async () => { called = true; }, async () => {});
    assert.equal(called, false);
  });

  await withAudioIO({}, async ({ manager, calls }) => {
    await manager._pollTick(async () => { throw new Error('prefs'); }, async () => {});
    await manager._pollTick(async () => null, async () => {});
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
    assert.ok(calls.some(call => call[0] === 'console.warn'));
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'new-id', label: 'HDMI' }]
    },
    immediateTimeouts: true
  }, async ({ manager, windowRef }) => {
    manager.audioElement = new (createAudioClass([], { initialSinkId: 'old-id' }))();
    await manager._pollTick(async () => ({ outputDeviceId: 'missing-id', outputDeviceLabel: 'HDMI' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    });
    await flushMicrotasks();
    assert.equal(windowRef.lastResetPrefs.outputDeviceId, 'new-id');
    // A saved native-driver device is left for the reload instead of being reconciled here.
    windowRef.lastResetPrefs = null;
    await manager._pollTick(async () => ({ audioDriver: 'wasapi', outputDeviceId: 'native-id', outputDeviceLabel: 'HDMI' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    });
    assert.equal(windowRef.lastResetPrefs, null);
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    },
    immediateTimeouts: true
  }, async ({ manager, contextManager, windowRef }) => {
    manager.audioContextSinkMode = true;
    contextManager.audioContext.state = 'suspended';
    contextManager.audioContext.sinkId = 'speaker';
    contextManager.audioContext.resume = async () => {
      contextManager.audioContext.state = 'suspended';
    };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    });
    assert.equal(windowRef.lastResetPrefs.outputDeviceId, 'speaker');
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    },
    immediateTimeouts: true
  }, async ({ manager }) => {
    manager.audioElement = new (createAudioClass([], { initialSinkId: 'speaker', paused: true, readyState: 1 }))();
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
    assert.equal(manager.audioElement.paused, false);
  });
});

test('polling callbacks handle interval guards and device recovery fallbacks', async () => {
  await withAudioIO({
    window: {
      electronIntegration: { isElectronEnvironment: () => false }
    }
  }, async ({ manager, intervals }) => {
    manager.startDevicePoll(async () => ({ outputDeviceId: 'speaker' }), async () => {});
    await intervals.values().next().value.callbackFn();
    manager._pollRunning = true;
    await intervals.values().next().value.callbackFn();
    assert.equal(manager._pollRunning, true);
  });

  await withAudioIO({
    navigator: { enumerateReject: true }
  }, async ({ manager }) => {
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager }) => {
    manager.audioContextSinkMode = true;
    manager.contextManager.audioContext = null;
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager }) => {
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    },
    immediateTimeouts: true
  }, async ({ manager, contextManager }) => {
    manager.audioContextSinkMode = true;
    manager._pollDeviceWasAbsent = true;
    contextManager.audioContext.sinkId = 'speaker';
    contextManager.audioContext.state = 'running';
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {
      throw new Error('unused');
    });
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    },
    immediateTimeouts: true
  }, async ({ manager, contextManager, calls }) => {
    manager.audioContextSinkMode = true;
    manager._pollDeviceWasAbsent = true;
    contextManager.audioContext.sinkId = 'speaker';
    contextManager.audioContext.state = 'closed';
    manager._setSinkIdWithTimeout = async (target, sinkId) => {
      calls.push(['toggleSink', sinkId]);
      target.sinkId = sinkId;
    };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
    assert.ok(calls.some(call => call[0] === 'audioManager.rebuildPipeline'));
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    },
    immediateTimeouts: true
  }, async ({ manager, calls }) => {
    manager._pollDeviceWasAbsent = true;
    manager.destinationNode = { stream: { id: 'stream' } };
    manager.audioElement = new (createAudioClass(calls, { initialSinkId: 'speaker' }))();
    manager._setSinkIdWithTimeout = async (target, sinkId) => {
      calls.push(['toggleSink', sinkId]);
      target.sinkId = sinkId;
    };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
    assert.equal(manager.audioElement.srcObject.id, 'stream');
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    },
    immediateTimeouts: true
  }, async ({ manager, windowRef }) => {
    manager._pollDeviceWasAbsent = true;
    manager.audioElement = new (createAudioClass([], { initialSinkId: 'speaker' }))();
    manager._setSinkIdWithTimeout = async () => { throw new Error('toggle failed'); };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    });
    assert.equal(windowRef.lastResetPrefs.outputDeviceId, 'speaker');
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, windowRef }) => {
    manager.audioElement = new (createAudioClass([], {
      initialSinkId: 'speaker',
      paused: true,
      readyState: 4,
      playReject: true
    }))();
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    });
    assert.equal(windowRef.lastResetPrefs.outputDeviceId, 'speaker');
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'other', label: 'Other' }]
    },
    immediateTimeouts: true
  }, async ({ manager, windowRef }) => {
    manager.audioElement = new (createAudioClass([], { initialSinkId: 'old' }))();
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {
      throw new Error('reset failed');
    });
    assert.equal(windowRef.lastResetPrefs, undefined);
  });
});

test('init-registered poll callbacks ignore non-critical recovery errors', async () => {
  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } },
    window: {
      electron: true,
      electronAPI: { platform: 'darwin' },
      app: { _doMacosRelaunch: async () => {} },
      preferences: { outputDeviceId: 'ctx-device', outputDeviceLabel: 'Ctx', outputChannels: 2 }
    },
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'ctx-device', label: 'Ctx' }]
    }
  }, async ({ manager, contextManager, intervals, calls }) => {
    assert.equal(await manager.initAudioOutput(), '');
    contextManager.audioContext.sinkId = 'old';
    await intervals.values().next().value.callbackFn();
    assert.ok(calls.some(call => call[0] === 'loadAudioPreferences'));
  });

  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } },
    window: {
      electron: true,
      electronAPI: { platform: 'linux' },
      audioManager: null,
      preferences: { outputDeviceId: 'ctx-device', outputDeviceLabel: 'Ctx', outputChannels: 2 }
    },
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'ctx-device', label: 'Ctx' }]
    }
  }, async ({ manager, contextManager, intervals }) => {
    assert.equal(await manager.initAudioOutput(), '');
    contextManager.audioContext.sinkId = 'old';
    await intervals.values().next().value.callbackFn();
  });

  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } },
    window: {
      electron: true,
      electronAPI: { platform: 'linux' },
      preferences: { outputDeviceId: 'ctx-device', outputDeviceLabel: 'Ctx', outputChannels: 2 }
    },
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'ctx-device', label: 'Ctx' }]
    }
  }, async ({ manager, contextManager, intervals, calls }) => {
    assert.equal(await manager.initAudioOutput(), '');
    contextManager.audioContext.sinkId = 'old';
    await intervals.values().next().value.callbackFn();
    assert.ok(calls.some(call => call[0] === 'audioManager.reset'));
  });

  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } },
    window: {
      electron: true,
      electronAPI: { platform: 'linux' },
      preferences: { outputDeviceId: 'speaker', outputDeviceLabel: 'Speaker', outputChannels: 2 }
    },
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, intervals, calls }) => {
    assert.equal(await manager.initAudioOutput(), '');
    manager.contextManager.audioContext.sinkId = 'old';
    await intervals.values().next().value.callbackFn();
    assert.ok(calls.some(call => call[0] === 'audioManager.reset'));
  });

  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } },
    window: {
      electron: true,
      electronAPI: { platform: 'darwin' },
      app: { _doMacosRelaunch: async () => {} },
      preferences: { outputDeviceId: 'speaker', outputDeviceLabel: 'Speaker', outputChannels: 2 }
    },
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, intervals }) => {
    assert.equal(await manager.initAudioOutput(), '');
    manager.contextManager.audioContext.sinkId = 'old';
    await intervals.values().next().value.callbackFn();
  });

  await withAudioIO({
    context: { audioContext: { contextSetSinkId: true } },
    window: {
      electron: true,
      electronAPI: { platform: 'linux' },
      audioManager: null,
      preferences: { outputDeviceId: 'speaker', outputDeviceLabel: 'Speaker', outputChannels: 2 }
    },
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, intervals }) => {
    assert.equal(await manager.initAudioOutput(), '');
    manager.contextManager.audioContext.sinkId = 'old';
    await intervals.values().next().value.callbackFn();
  });

  await withAudioIO({}, async ({ manager }) => {
    manager.audioElement = new (createAudioClass([], { playReject: true }))();
    manager.destinationNode = { stream: { id: 'stream' } };
    assert.equal(await manager.reapplyOutputDevice('speaker'), true);
  });

  await withAudioIO({
    window: {
      electronIntegration: { isElectronEnvironment: () => true }
    },
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, intervals }) => {
    manager.audioElement = new (createAudioClass([], { initialSinkId: 'speaker' }))();
    manager.startDevicePoll(async () => ({ outputDeviceId: 'speaker' }), async () => {});
    await intervals.values().next().value.callbackFn();
    manager._pollRunning = true;
    await intervals.values().next().value.callbackFn();
    assert.equal(manager._pollRunning, true);
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, contextManager }) => {
    manager.audioContextSinkMode = true;
    contextManager.audioContext.sinkId = 'speaker';
    contextManager.audioContext.state = 'suspended';
    contextManager.audioContext.resume = async () => { throw new Error('resume failed'); };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {
      throw new Error('reset failed');
    });
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, contextManager, windowRef }) => {
    manager.audioContextSinkMode = true;
    contextManager.audioContext.sinkId = 'speaker';
    contextManager.audioContext.state = 'suspended';
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    });
    assert.equal(windowRef.lastResetPrefs, undefined);
    assert.equal(contextManager.audioContext.state, 'running');
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager }) => {
    manager.audioElement = new (createAudioClass([], { initialSinkId: 'old' }))();
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {
      throw 'reset string';
    });
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager }) => {
    manager.audioContextSinkMode = true;
    manager._pollDeviceWasAbsent = true;
    manager.contextManager.audioContext.sinkId = 'speaker';
    manager.contextManager.audioContext.state = 'closed';
    manager._setSinkIdWithTimeout = async () => { throw 'toggle string'; };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, contextManager }) => {
    manager.audioContextSinkMode = true;
    manager._pollDeviceWasAbsent = true;
    contextManager.audioContext.sinkId = 'speaker';
    contextManager.audioContext.state = 'closed';
    contextManager.audioContext.resume = async () => { throw new Error('resume failed'); };
    manager._setSinkIdWithTimeout = async (target, sinkId) => {
      target.sinkId = sinkId;
    };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    },
    window: {
      audioManager: {
        reset: async () => {},
        rebuildPipeline: async () => { throw new Error('rebuild failed'); }
      }
    }
  }, async ({ manager, contextManager }) => {
    manager.audioContextSinkMode = true;
    manager._pollDeviceWasAbsent = true;
    contextManager.audioContext.sinkId = 'speaker';
    contextManager.audioContext.state = 'closed';
    manager._setSinkIdWithTimeout = async (target, sinkId) => {
      target.sinkId = sinkId;
    };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, calls }) => {
    manager._pollDeviceWasAbsent = true;
    manager.audioElement = new (createAudioClass(calls, {
      initialSinkId: 'speaker',
      playReject: true
    }))();
    manager._setSinkIdWithTimeout = async (target, sinkId) => {
      target.sinkId = sinkId;
    };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async () => {});
  });

  await withAudioIO({
    navigator: {
      devices: [{ kind: 'audiooutput', deviceId: 'speaker', label: 'Speaker' }]
    }
  }, async ({ manager, windowRef }) => {
    manager.audioElement = new (createAudioClass([], {
      initialSinkId: 'speaker',
      paused: false,
      readyState: 1
    }))();
    manager.audioElement.play = async () => { throw 'play string'; };
    await manager._pollTick(async () => ({ outputDeviceId: 'speaker' }), async prefs => {
      windowRef.lastResetPrefs = prefs;
    });
    assert.equal(windowRef.lastResetPrefs.outputDeviceId, 'speaker');
  });
});

test('late getUserMedia results are stopped and input-only release preserves non-input resources', async () => {
  let resolveLateStream;
  const lateTrack = {
    readyState: 'live',
    stopCount: 0,
    stop() { this.stopCount++; this.readyState = 'ended'; }
  };
  const lateStream = { getTracks: () => [lateTrack] };
  await withAudioIO({
    navigator: {
      getUserMediaQueue: [new Promise(resolve => { resolveLateStream = resolve; })]
    }
  }, async ({ manager }) => {
    await assert.rejects(manager._acquireStreamWithTimeout(
      () => navigator.mediaDevices.getUserMedia({ audio: true }), 1
    ), /timed out/);
    resolveLateStream(lateStream);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(lateTrack.stopCount, 1);
  });

  await withAudioIO({}, async ({ manager }) => {
    const track = {
      readyState: 'live',
      enabled: true,
      muted: false,
      stopCount: 0,
      stop() { this.stopCount++; this.readyState = 'ended'; },
      addEventListener() {},
      removeEventListener() {}
    };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    const canonicalSource = manager._adoptInputStream(stream);
    let disconnectCount = 0;
    canonicalSource.disconnect = () => { disconnectCount++; };
    const playerSource = new FakeNode('player', []);
    manager.sourceNode = playerSource;
    const audioElement = { paused: false };
    const outputGain = new FakeNode('output', []);
    manager.audioElement = audioElement;
    manager.outputGainNode = outputGain;

    const result = manager.releaseAudioInput({ reason: 'player-only-retention-expired', disconnect: false });
    assert.equal(result.stoppedTrackCount, 1);
    assert.equal(track.stopCount, 1);
    assert.equal(manager.inputSourceNode, null);
    assert.equal(manager.sourceNode, playerSource);
    assert.equal(manager.audioElement, audioElement);
    assert.equal(manager.outputGainNode, outputGain);
    assert.equal(disconnectCount, 0);
    assert.equal(manager.getInputSnapshot().state, 'released');
  });
});

test('input track lifecycle events publish canonical availability revisions', async () => {
  await withAudioIO({}, async ({ manager, contextManager }) => {
    const listeners = new Map();
    const snapshots = [];
    const track = {
      readyState: 'live',
      enabled: true,
      muted: false,
      stop() { this.readyState = 'ended'; },
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type, listener) {
        if (listeners.get(type) === listener) listeners.delete(type);
      }
    };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
    contextManager.powerStateDelegate = {
      handleInputResourceEvent(snapshot) { snapshots.push(snapshot); }
    };

    manager._adoptInputStream(stream);
    const initialRevision = manager.getInputSnapshot().inputAvailabilityRevision;

    track.muted = true;
    listeners.get('mute')();
    track.muted = false;
    listeners.get('unmute')();
    track.enabled = false;
    listeners.get('mute')();
    listeners.get('mute')();
    track.readyState = 'ended';
    listeners.get('ended')();

    assert.deepEqual(
      snapshots.map(snapshot => [snapshot.state, snapshot.inputAvailability]),
      [
        ['live', 'muted'],
        ['live', 'available'],
        ['live', 'disabled'],
        ['ended', 'unknown']
      ]
    );
    assert.deepEqual(
      snapshots.map(snapshot => snapshot.inputAvailabilityRevision),
      [initialRevision + 1, initialRevision + 2, initialRevision + 3, initialRevision + 4]
    );
  });
});

test('input reacquisition installs a candidate without replacing the running pipeline source', async () => {
  const stream = createStream('candidate');
  await withAudioIO({
    navigator: { getUserMediaQueue: [stream] }
  }, async ({ manager, calls }) => {
    const silentSource = manager.ensureSilentSourceFallback();
    assert.equal(manager.adoptSilentSourceFallback(silentSource), true);

    const snapshot = await manager.beginReacquireAudioInput({
      requireVisible: false,
      timeoutMs: 100,
      preferences: { inputDeviceId: 'saved-mic' }
    });

    assert.equal(snapshot.state, 'live');
    assert.equal(manager.inputStream, stream);
    assert.notEqual(manager.inputSourceNode, silentSource);
    assert.equal(manager.sourceNode, silentSource);
    assert.deepEqual(
      calls.find(call => call[0] === 'getUserMedia')[1].audio.deviceId,
      { exact: 'saved-mic' }
    );
  });
});

test('plain getUserMedia acquisition remains independent of power delegate startup', async () => {
  const stream = createStream('fallback');
  await withAudioIO({
    navigator: { getUserMediaQueue: [stream] }
  }, async ({ manager, contextManager, calls }) => {
    contextManager.powerStateDelegate = {
      isControllerEnabled: () => true,
      getInputConfigRevision: () => 1
    };
    const acquired = await manager._acquireStreamWithTimeout(
      () => navigator.mediaDevices.getUserMedia({ audio: true }), 100
    );
    assert.equal(acquired, stream);
    assert.equal(calls.some(call => call[0] === 'getUserMedia'), true);
  });
});

test('input reacquisition is single-flight and a superseded result cannot replace a newer stream', async () => {
  let resolveFirst;
  let resolveSecond;
  const firstStream = createStream('first');
  const secondStream = createStream('second');
  await withAudioIO({
    navigator: {
      getUserMediaQueue: [
        new Promise(resolve => { resolveFirst = resolve; }),
        new Promise(resolve => { resolveSecond = resolve; })
      ]
    }
  }, async ({ manager, calls }) => {
    const first = manager.beginReacquireAudioInput({
      requireVisible: false,
      preferences: { inputDeviceId: 'first-device' }
    });
    const duplicate = manager.beginReacquireAudioInput({
      requireVisible: false,
      preferences: { inputDeviceId: 'first-device' }
    });
    assert.strictEqual(duplicate, first);
    assert.equal(calls.filter(call => call[0] === 'getUserMedia').length, 1);

    const second = manager.beginReacquireAudioInput({
      requireVisible: false,
      preferences: { inputDeviceId: 'second-device' }
    });
    assert.equal(calls.filter(call => call[0] === 'getUserMedia').length, 2);
    resolveSecond(secondStream);
    await second;
    resolveFirst(firstStream);
    await assert.rejects(first, { name: 'AbortError' });

    assert.equal(manager.inputStream, secondStream);
    assert.equal(firstStream.tracks[0].stopped, true);
    assert.equal(secondStream.tracks[0].stopped, false);
  });
});

test('release, reset, and Input Device None invalidate pending input acquisition', async () => {
  for (const invalidation of ['release', 'cleanup', 'none']) {
    let resolveStream;
    const lateStream = createStream(`late-${invalidation}`);
    await withAudioIO({
      navigator: {
        getUserMediaQueue: [new Promise(resolve => { resolveStream = resolve; })]
      }
    }, async ({ manager }) => {
      const pending = manager.beginReacquireAudioInput({
        requireVisible: false,
        preferences: { inputDeviceId: 'saved-device' }
      });
      if (invalidation === 'release') {
        manager.releaseAudioInput({ reason: 'test-release' });
      } else if (invalidation === 'cleanup') {
        manager.cleanupAudio();
      } else {
        const snapshot = await manager.beginReacquireAudioInput({
          requireVisible: false,
          preferences: { inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID }
        });
        assert.equal(snapshot.state, 'not-configured');
      }
      resolveStream(lateStream);
      await assert.rejects(pending, { name: 'AbortError' });
      assert.equal(lateStream.tracks[0].stopped, true);
      assert.equal(manager.inputStream, null);
      assert.notEqual(manager.getInputSnapshot().state, 'live');
    });
  }

  let resolveInitialStream;
  const resetStream = createStream('late-initialization');
  await withAudioIO({
    navigator: {
      getUserMediaQueue: [new Promise(resolve => { resolveInitialStream = resolve; })]
    }
  }, async ({ manager }) => {
    const initialization = manager.initAudioInput({ inputDeviceId: 'saved-device' });
    manager.cleanupAudio();
    resolveInitialStream(resetStream);
    assert.equal(await initialization, '');
    assert.equal(resetStream.tracks[0].stopped, true);
    assert.equal(manager.inputStream, null);
    assert.equal(manager.getInputSnapshot().state, 'released');
  });
});

test('adopting a replacement input releases the previous live stream', async () => {
  await withAudioIO({}, async ({ manager, calls }) => {
    const firstStream = createStream('old-live');
    const firstSource = manager._adoptInputStream(firstStream);
    const secondStream = createStream('new-live');

    const secondSource = manager._adoptInputStream(secondStream, { adoptPipelineSource: false });

    assert.notEqual(secondSource, firstSource);
    assert.equal(firstStream.tracks[0].stopped, true);
    assert.equal(secondStream.tracks[0].stopped, false);
    assert.equal(manager.inputStream, secondStream);
    assert.ok(calls.some(call => call[0] === 'disconnect' && call[1] === 'mediaStreamSource'));
  });
});

const systemAudioOutputs = [
  { kind: 'audiooutput', deviceId: 'default', groupId: 'group-speakers' },
  { kind: 'audiooutput', deviceId: 'speakers', groupId: 'group-speakers' },
  { kind: 'audiooutput', deviceId: 'dac', groupId: 'group-dac' },
  { kind: 'audioinput', deviceId: 'mic', groupId: 'group-mic' }
];

function systemAudioOptions({ prepareResult = { ok: true }, devices = systemAudioOutputs, navigator = {}, onMuteReport = () => {} } = {}) {
  return {
    window: {
      electronAPI: {
        systemAudio: {
          prepareCapture: () => prepareResult,
          captureStarted: () => onMuteReport('started'),
          captureStopped: () => onMuteReport('stopped')
        }
      },
      audioPreferences: { inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID }
    },
    navigator: { devices, ...navigator }
  };
}

test('System Audio startup captures through getDisplayMedia when the output differs from the default', async () => {
  const displayStream = createDisplayStream('loopback');
  const muteReports = [];
  await withAudioIO(systemAudioOptions({
    navigator: { getDisplayMediaQueue: [displayStream] },
    onMuteReport: report => muteReports.push(`${report}, tracks stopped: ${displayStream.audioTrack.stopped}`)
  }), async ({ manager, calls }) => {
    manager.currentOutputDeviceId = 'dac';
    assert.equal(await manager.initAudioInput({ inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID }), '');

    assert.equal(calls.some(call => call[0] === 'getUserMedia'), false);
    const request = calls.find(call => call[0] === 'getDisplayMedia')[1];
    assert.equal(request.video, true);
    assert.equal(request.audio.channelCount, 2);
    assert.equal(request.audio.echoCancellation, false);
    assert.equal(displayStream.videoTrack.stopped, true);
    assert.equal(displayStream.audioTrack.stopped, false);
    assert.equal(manager.inputStream, displayStream);
    assert.equal(manager.sourceNode.name, 'mediaStreamSource');
    assert.equal(manager.getInputSnapshot().state, 'live');
    assert.equal(manager.getInputSnapshot().inputConfigured, true);
    assert.equal(manager.systemAudioDisabled, false);
    assert.equal(manager.systemAudioDefaultGroupId, 'group-speakers');

    // The kept mute is released before the capture's tracks stop, and only once.
    manager._stopStreamTracksOnce(displayStream);
    manager._stopStreamTracksOnce(displayStream);
    assert.deepEqual(muteReports, ['started, tracks stopped: false', 'stopped, tracks stopped: false']);
    assert.equal(displayStream.audioTrack.stopped, true);
  });
});

test('System Audio startup is denied without a microphone fallback when the output is the default', async () => {
  for (const outputDeviceId of ['default', 'speakers', 'missing']) {
    await withAudioIO(systemAudioOptions(), async ({ manager, calls }) => {
      manager.currentOutputDeviceId = outputDeviceId;
      assert.equal(await manager.initAudioInput({ inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID }), '');

      assert.equal(calls.some(call => call[0] === 'getDisplayMedia'), false);
      assert.equal(calls.some(call => call[0] === 'getUserMedia'), false);
      assert.equal(manager.inputStream, null);
      assert.equal(manager.sourceNode, manager.silentInputGainNode);
      assert.equal(manager.systemAudioDisabled, true);
      assert.equal(manager.systemAudioDefaultGroupId, null);
      assert.equal(manager.lastInputInitializationError.name, 'NotAllowedError');
      const snapshot = manager.getInputSnapshot();
      assert.equal(snapshot.state, 'not-configured');
      assert.equal(snapshot.inputConfigured, false);
    });
  }
});

test('System Audio startup is denied when the output sink failure falls back to the default output', async () => {
  const base = systemAudioOptions({
    navigator: { getDisplayMediaQueue: [createDisplayStream('loopback')] }
  });
  await withAudioIO({
    ...base,
    context: { audioContext: { contextSetSinkId: true, contextSetSinkIdReject: true } },
    window: {
      ...base.window,
      electron: true,
      preferences: { outputDeviceId: 'dac', outputChannels: 2 }
    }
  }, async ({ manager, calls }) => {
    assert.equal(await manager.initAudioOutput(), '');
    assert.equal(manager.currentOutputDeviceId, 'default');
    assert.equal(await manager.initAudioInput({ inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID }), '');

    assert.equal(calls.some(call => call[0] === 'getDisplayMedia'), false);
    assert.equal(manager.systemAudioDisabled, true);
    assert.equal(manager.getInputSnapshot().inputConfigured, false);
  });
});

test('System Audio capture failures leave the silent source without a microphone fallback', async () => {
  const failures = [
    { options: systemAudioOptions({ prepareResult: { ok: false, error: 'unavailable' } }),
      errorName: 'NotSupportedError', displayMediaCalled: false },
    { options: systemAudioOptions({
      navigator: { getDisplayMediaQueue: [createDisplayStream('dead', { audioReadyState: 'ended' })] }
    }), errorName: 'NotReadableError', displayMediaCalled: true },
    { options: systemAudioOptions({
      navigator: { getDisplayMediaQueue: [permissionError('NotAllowedError')] }
    }), errorName: 'NotAllowedError', displayMediaCalled: true }
  ];
  for (const { options, errorName, displayMediaCalled } of failures) {
    await withAudioIO(options, async ({ manager, calls }) => {
      manager.currentOutputDeviceId = 'dac';
      assert.equal(await manager.initAudioInput({ inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID }), '');

      assert.equal(calls.some(call => call[0] === 'getDisplayMedia'), displayMediaCalled);
      assert.equal(calls.some(call => call[0] === 'getUserMedia'), false);
      assert.equal(manager.lastInputInitializationError.name, errorName);
      assert.equal(manager.inputStream, null);
      assert.equal(manager.sourceNode, manager.silentInputGainNode);
      assert.equal(manager.systemAudioDisabled, true);
      assert.equal(manager.getInputSnapshot().state, 'not-configured');
      assert.equal(manager.getInputSnapshot().inputConfigured, false);
    });
  }
});

test('System Audio reacquisition re-evaluates the guard and honors the session disable record', async () => {
  const displayStream = createDisplayStream('reacquired');
  await withAudioIO(systemAudioOptions({
    navigator: { getDisplayMediaQueue: [displayStream] }
  }), async ({ manager, calls }) => {
    manager.currentOutputDeviceId = 'dac';
    const silentSource = manager.ensureSilentSourceFallback();
    assert.equal(manager.adoptSilentSourceFallback(silentSource), true);

    const snapshot = await manager.beginReacquireAudioInput({ requireVisible: false, timeoutMs: 100 });
    assert.equal(snapshot.state, 'live');
    assert.equal(manager.inputStream, displayStream);
    assert.equal(manager.sourceNode, silentSource);
    assert.equal(calls.filter(call => call[0] === 'getDisplayMedia').length, 1);
    assert.equal(manager.systemAudioDefaultGroupId, 'group-speakers');

    manager.releaseAudioInput({ reason: 'test' });
    manager.currentOutputDeviceId = 'default';
    await assert.rejects(
      manager.beginReacquireAudioInput({ requireVisible: false, timeoutMs: 100 }),
      { name: 'NotAllowedError' }
    );
    assert.equal(calls.filter(call => call[0] === 'getDisplayMedia').length, 1);
    assert.equal(manager.systemAudioDisabled, true);
    assert.equal(manager.getInputSnapshot().inputConfigured, false);

    manager.currentOutputDeviceId = 'dac';
    const disabled = await manager.beginReacquireAudioInput({ requireVisible: false, timeoutMs: 100 });
    assert.equal(disabled.state, 'not-configured');
    assert.equal(calls.filter(call => call[0] === 'getDisplayMedia').length, 1);
  });
});

test('System Audio startup clears the session disable record before deciding again', async () => {
  await withAudioIO(systemAudioOptions(), async ({ manager, calls }) => {
    manager.currentOutputDeviceId = 'default';
    await manager.initAudioInput({ inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID });
    assert.equal(manager.systemAudioDisabled, true);

    manager.currentOutputDeviceId = 'dac';
    await manager.initAudioInput({ inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID });
    assert.equal(manager.systemAudioDisabled, false);
    assert.equal(calls.filter(call => call[0] === 'getDisplayMedia').length, 1);
    assert.equal(manager.getInputSnapshot().state, 'live');
  });
});
