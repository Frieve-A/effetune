import { getDiagnosticLog, startDiagnosticRecording } from '../../js/diagnostics/diagnostic-log.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getAudioDevices,
  loadAudioPreferences,
  saveAudioPreferences,
  showAudioConfigDialog
} from '../../js/electron/audioIntegration.js';
import { NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID } from '../../js/audio/audio-device-constants.js';
import { AudioManager } from '../../js/audio-manager.js';
import { getAndroidBridge } from '../../js/android/bridge.js';
import { MidiControllerManager } from '../../js/midi/midi-controller-manager.js';
import { createFakeDocument } from '../helpers/fake-dom.mjs';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';

async function withMutedConsole(method, callback) {
  const original = console[method];
  console[method] = () => {};
  try {
    return await callback();
  } finally {
    console[method] = original;
  }
}

async function withCapturedConsole(method, callback) {
  const original = console[method];
  const calls = [];
  console[method] = (...args) => calls.push(args);
  try {
    await callback();
    return calls;
  } finally {
    console[method] = original;
  }
}

function createWindowEventTarget(base = {}) {
  const listeners = new Map();
  return {
    ...base,
    addEventListener(type, listener) {
      if (!listeners.has(type)) {
        listeners.set(type, []);
      }
      listeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      if (!listeners.has(type)) return;
      listeners.set(type, listeners.get(type).filter(candidate => candidate !== listener));
    },
    dispatchEvent(type, event = {}) {
      const results = [];
      for (const listener of listeners.get(type) || []) {
        results.push(listener(event));
      }
      return Promise.all(results);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    }
  };
}

function createAudioHarness(options = {}) {
  const calls = [];
  const electronAPI = {
    async loadAudioPreferences() {
      calls.push(['loadAudioPreferences']);
      if (options.loadError) throw options.loadError;
      return options.loadResult ?? { success: true, preferences: options.preferences ?? { sampleRate: 48000 } };
    },
    async saveAudioPreferences(preferences, persistenceOptions) {
      calls.push(['saveAudioPreferences', { ...preferences }, persistenceOptions]);
      if (options.saveError) throw options.saveError;
      return options.saveResult ?? { success: true };
    },
    async getAudioDevices() {
      calls.push(['getAudioDevices']);
      if (options.deviceError) throw options.deviceError;
      return options.deviceResult ?? {
        success: true,
        devices: [
          { deviceId: 'mic1', kind: 'audioinput', label: 'Mic One' },
          { deviceId: 'out1', kind: 'audiooutput', label: 'Out One' }
        ]
      };
    }
  };
  const uiCalls = [];
  const uiManager = options.uiManager === null ? null : {
    t: key => `label:${key}`,
    setError: (...args) => uiCalls.push(['setError', ...args]),
    clearError: () => uiCalls.push(['clearError']),
    ...options.uiManager
  };

  const window = createWindowEventTarget({
    electronAPI,
    uiManager,
    ...options.window
  });

  return { calls, uiCalls, window };
}

function createLocalStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    snapshot() {
      return Object.fromEntries(values);
    }
  };
}

test('MIDI selection refreshes on demand, retains disconnected choices and applies without audio reset', async () => {
  const document = createFakeDocument();
  let changed, refreshes = 0;
  const dialogs = [];
  let inputs = [{ key: 'Virtual', name: 'Virtual', connected: true }];
  let outputs = [{ key: 'Synth', name: 'Synth', connected: true }];
  const manager = {
    listInputs: () => inputs, listOutputs: () => outputs, isSupported: () => true,
    getDeviceDisplayName: key => key,
    onChange(callback) { changed = callback; return () => { changed = null; }; },
    async syncRuntime() { refreshes++; }, async setDialogOpen(open, dialog) { dialogs.push([open, dialog]); }
  };
  const applied = [];
  const harness = createAudioHarness({ window: {
    app: {
      async ensureMidiControllerManager() { return manager; },
      async applyMidiInputPreference(key) { applied.push(['input', key]); },
      async applyMidiOutputPreference(key) { applied.push(['output', key]); }
    },
    audioManager: { reset() { assert.fail('MIDI-only selection must not reset audio'); } }
  } });
  await withGlobals({ window: harness.window, document }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, { inputDeviceId: 'mic1', outputDeviceId: 'out1' });
      assert.deepEqual(dialogs, [[true, 'devices']]);
      await document.getElementById('refresh-midi-devices').dispatchEvent('click');
      assert.equal(refreshes, 1);
      const select = document.getElementById('midi-input-device');
      select.value = 'Virtual';
      await select.dispatchEvent('change');
      inputs = [];
      changed();
      assert.equal(select.value, 'Virtual');
      assert.match(select.children.at(-1).textContent, /disconnected/);
      inputs = [{ key: 'Virtual', name: '<unsafe name>', connected: true }];
      changed();
      assert.equal(select.children.at(-1).textContent, '<unsafe name>');
      const outputSelect = document.getElementById('midi-output-device');
      outputSelect.value = 'Synth';
      await outputSelect.dispatchEvent('change');
      outputs = [];
      changed();
      assert.equal(outputSelect.value, 'Synth');
      assert.match(outputSelect.children.at(-1).textContent, /disconnected/);
      assert.equal(select.value, 'Virtual');
      await document.getElementById('apply-button').dispatchEvent('click');
    });
  });
  assert.deepEqual(applied, [['input', 'Virtual'], ['output', 'Synth']]);
  assert.deepEqual(harness.calls.filter(call => call[0] === 'saveAudioPreferences'), [
    ['saveAudioPreferences', { midiInputDeviceKey: 'Virtual', midiOutputDeviceKey: 'Synth' }, { applyInPlace: 'midi-devices' }]
  ]);
  assert.equal(changed, null);
  assert.deepEqual(dialogs, [[true, 'devices'], [false, 'devices']]);
});

test('opening Audio Configuration requests MIDI and lists devices; an answer after closing leaves the dialog alone', async () => {
  for (const closeFirst of [false, true]) {
    const document = createFakeDocument();
    let resolveAccess, requests = 0, stateListeners = 0;
    const access = {
      inputs: new Map([['keyboard', { id: 'keyboard', name: 'Keyboard', state: 'connected', onmidimessage: null }]]),
      outputs: new Map(),
      addEventListener() { stateListeners++; }, removeEventListener() { stateListeners--; }
    };
    const manager = new MidiControllerManager({
      windowRef: {},
      navigatorRef: {
        requestMIDIAccess() { requests++; return new Promise(resolve => { resolveAccess = resolve; }); },
        getGamepads: () => []
      },
      store: { mappings: [], subscribe: () => () => {}, getDeviceProtocol: () => 'generic' },
      localInputSources: { syncSubscriptions() {}, cancelLearn() {}, dispose() {} },
      engine: { dispose() {} },
      mcuProtocol: { startFeedbackPoller() {}, dispose() {} },
      automationScheduler: { sync() {}, dispose() {} }
    });
    const harness = createAudioHarness({ window: { app: { async ensureMidiControllerManager() { return manager; } } } });
    await withGlobals({ window: harness.window, document }, async () => {
      await withMutedConsole('log', async () => {
        await showAudioConfigDialog(true, { inputDeviceId: 'mic1', outputDeviceId: 'out1' });
        assert.equal(requests, 1);
        const select = document.getElementById('midi-input-device');
        assert.ok(!select.children.some(option => option.value === 'Keyboard'));
        if (closeFirst) await document.getElementById('cancel-button').dispatchEvent('click');
        const rendered = select.children.length;
        resolveAccess(access);
        await new Promise(resolve => setTimeout(resolve, 0));
        if (closeFirst) {
          assert.equal(select.children.length, rendered);
          assert.equal(stateListeners, 0);
        } else {
          assert.ok(select.children.some(option => option.value === 'Keyboard'));
          assert.equal(stateListeners, 1);
          await document.getElementById('cancel-button').dispatchEvent('click');
          assert.equal(stateListeners, 0);
        }
      });
    });
    manager.dispose();
  }
});

test('iOS audio settings enumerate inputs on demand and save requested buffer independently of the active route', async () => {
  const document = createFakeDocument();
  const requests = [], resets = [];
  let preferredBufferMs = 10;
  const inputs = [{ id: 'usb', label: 'USB audio' }];
  const playbackRoute = () => ({ inputs: [], outputs: [{ id: 'speaker', label: 'Speaker' }], inputCapable: false,
    sampleRate: 48000, outputChannels: 2, maximumOutputChannels: 2, preferredBufferMs, bufferDuration: 0.005 });
  const harness = createAudioHarness({ uiManager: { t: (key, args) => args ? JSON.stringify(args) : key }, window: {
    location: { origin: 'http://127.0.0.1:18765', pathname: '/effetune.html' },
    webkit: { messageHandlers: { effetuneIOS: { async postMessage({ command, payload }) {
      requests.push(command);
      if (command === 'audio.listInputs') return { ...playbackRoute(), inputs, inputCapable: true };
      if (command === 'audio.setBuffer') preferredBufferMs = payload.ms;
      return playbackRoute();
    } } } },
    audioManager: { async reset(preferences) { resets.push(preferences); } }
  } });
  const prefs = { inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID, outputDeviceId: 'default', sampleRate: 48000, outputChannels: 6 };
  await withGlobals({ window: harness.window, document, navigator: {} }, () => withMutedConsole('log', async () => {
    const el = id => document.getElementById(id);
    await showAudioConfigDialog(false, prefs);
    assert.deepEqual(requests, ['audio.routes']);
    assert.equal(el('native-buffer-size').value, '10');
    assert.deepEqual(JSON.parse(el('ios-channel-status').textContent), { current: 2, max: 2 });
    assert.match(el('output-channels').children[1].textContent, /> 2 ch/);
    assert.equal(el('output-channels').value, '6');
    assert.equal(el('sample-rate').children.find(option => option.value === '48000').textContent, '{"rate":"48"}');
    assert.deepEqual(JSON.parse(el('native-buffer-active').textContent), { frames: 240, ms: '5.00' });
    await el('ios-list-inputs').dispatchEvent('click');
    assert.equal(el('input-device').value, NO_AUDIO_INPUT_DEVICE_ID);
    assert.ok(el('input-device').children.some(option => option.value === 'usb'));
    await harness.window.dispatchEvent('effetune-ios', { detail: { event: 'audio.routeChanged', data: playbackRoute() } });
    assert.equal(el('output-channels').value, '6');
    assert.ok(el('input-device').children.some(option => option.value === 'usb'));
    await el('cancel-button').dispatchEvent('click');
    assert.deepEqual(requests, ['audio.routes', 'audio.listInputs']);
    await showAudioConfigDialog(false, prefs);
    el('native-buffer-size').value = '20';
    await el('apply-button').dispatchEvent('click');
    assert.equal(preferredBufferMs, 20);
    assert.deepEqual(resets, []);
    await showAudioConfigDialog(false, prefs);
    assert.equal(el('native-buffer-size').value, '20');
    await el('ios-list-inputs').dispatchEvent('click');
    el('input-device').value = 'usb';
    await el('apply-button').dispatchEvent('click');
    assert.equal(resets.at(-1).inputDeviceId, 'usb');
  }));
});

test('Android channel choices retain a wide processing count on a stereo route', async t => {
  const document = createFakeDocument();
  const harness = createAudioHarness({ window: {
    location: { origin: 'https://appassets.androidplatform.net' },
    effetuneAndroid: { postMessage() {} }
  } });
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    t.mock.method(getAndroidBridge(), 'request', async command => command === 'audio.devices'
      ? { inputs: [], outputs: [{ id: 2, label: 'USB DAC', channelCounts: [2, 6] }], defaultOutputChannelCounts: [2] }
      : { sampleRate: 48000, channelCount: 12, preferredOutputDeviceId: 0 });
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, {});
      const channels = document.getElementById('output-channels');
      const output = document.getElementById('output-device');
      assert.deepEqual(channels.children.map(option => option.value), ['2', '4', '6', '8', '10', '12', '14', '16']);
      assert.equal(channels.value, '12');
      assert.match(channels.children.at(-1).textContent, /> 2 ch/);
      output.value = '2';
      await output.dispatchEvent('change');
      assert.equal(channels.value, '12');
      assert.match(channels.children.at(-1).textContent, /> 6 ch/);
      await document.getElementById('cancel-button').dispatchEvent('click');
    });
  });
});

test('Android can retain its legacy odd processing count or explicitly select stereo', async t => {
  const document = createFakeDocument();
  const resetCalls = [];
  const harness = createAudioHarness({ window: {
    location: { origin: 'https://appassets.androidplatform.net' },
    effetuneAndroid: { postMessage() {} },
    audioManager: { async reset(preferences) { resetCalls.push(preferences); return ''; } }
  } });
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    t.mock.method(getAndroidBridge(), 'request', async command => command === 'audio.devices'
      ? { inputs: [], outputs: [{ id: 2, label: 'Stereo DAC', channelCounts: [2] }], defaultOutputChannelCounts: [2, 5] }
      : { sampleRate: 48000, channelCount: 5, preferredOutputDeviceId: 0 });
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, {});
      const channels = document.getElementById('output-channels');
      const output = document.getElementById('output-device');
      assert.deepEqual(channels.children.map(option => option.value), ['2', '4', '5', '6', '8', '10', '12', '14', '16']);
      assert.equal(channels.value, '5');
      output.value = '2';
      await output.dispatchEvent('change');
      assert.equal(channels.value, '5');
      assert.match(channels.children.findLast(option => option.value === '5').textContent, /> 2 ch/);
      channels.value = '2';
      await channels.dispatchEvent('change');
      await document.getElementById('apply-button').dispatchEvent('click');
    });
  });
  assert.equal(resetCalls.length, 1);
  assert.equal(resetCalls[0].outputChannels, 2);
});

test('Android reports microphone denial and returns confirmed settings after partial failure', async t => {
  const document = createFakeDocument();
  const confirmed = { inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID, sampleRate: 48000 };
  const callbacks = [];
  const harness = createAudioHarness({ window: {
    location: { origin: 'https://appassets.androidplatform.net' },
    effetuneAndroid: { postMessage() {} },
    audioManager: { async reset() {
      harness.window.audioPreferences = confirmed;
      throw Object.assign(new Error('denied'), { code: 'permission-denied' });
    } }
  } });
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    t.mock.method(getAndroidBridge(), 'request', async command => command === 'audio.devices'
      ? { inputs: [{ id: 1, label: 'Mic' }], outputs: [{ id: 2, label: 'Speaker' }] }
      : { sampleRate: 48000, supportedSampleRates: [44100, 48000], channelCount: 2 });
    await withMutedConsole('log', async () => withMutedConsole('error', async () => {
      await showAudioConfigDialog(false, { sampleRate: 48000 }, value => callbacks.push(value));
      document.getElementById('sample-rate').value = '44100';
      await document.getElementById('apply-button').dispatchEvent('click');
    }));
  });
  assert.deepEqual(harness.uiCalls.at(-1), ['setError', 'error.androidMicrophonePermissionDenied', true]);
  assert.deepEqual(callbacks, [confirmed]);
});

test('Android audio settings apply MIDI and ReplayGain', async t => {
  const document = createFakeDocument();
  const resetCalls = [];
  const harness = createAudioHarness({ window: {
    location: { origin: 'https://appassets.androidplatform.net' },
    effetuneAndroid: { postMessage() {} },
    app: {
      ensureMidiControllerManager() { return null; },
      applyMidiOutputPreference() { assert.fail('Android options must reach the Service through reset'); }
    },
    audioManager: { async reset(preferences) { resetCalls.push(preferences); return ''; } }
  } });
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    t.mock.method(getAndroidBridge(), 'request', async command => {
      if (command === 'audio.devices') return { inputs: [{ id: 1, label: 'Mic' }], outputs: [{ id: 2, label: 'Speaker' }] };
      assert.equal(command, 'snapshot.get');
      return { sampleRate: 48000, supportedSampleRates: [44100, 48000], channelCount: 2,
        gaplessPlayback: false, androidBufferBursts: 6, midiOutputDeviceKey: 'Native synth' };
    });
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, { midiInputDeviceKey: 'Saved keyboard', midiOutputDeviceKey: 'Saved synth', sampleRate: 48000 });
      // The Service owns gapless chaining, so the dialog offers it and shows the Service's value.
      assert.equal(document.getElementById('gapless-playback').checked, false);
      assert.equal(document.getElementById('midi-input-device').value, 'Saved keyboard');
      assert.equal(document.getElementById('latency-section').hidden, true);
      assert.equal(document.getElementById('native-buffer-size').value, '6');
      await document.getElementById('reset-native-buffer').dispatchEvent('click');
      assert.equal(document.getElementById('native-buffer-size').value, '0');
      const output = document.getElementById('midi-output-device');
      assert.equal(output.value, 'Native synth');
      output.value = 'New synth';
      assert.ok(document.getElementById('refresh-midi-devices'));
      const mode = document.getElementById('replay-gain-mode');
      assert.equal(mode?.value, 'off');
      assert.equal(document.getElementById('replay-gain-target')?.value, 'manual');
      mode.value = 'track';
      await mode.dispatchEvent('change');
      document.getElementById('replay-gain-preamp').value = '-3';
      document.getElementById('sample-rate').value = '44100';
      await document.getElementById('apply-button').dispatchEvent('click');
    });
  });
  assert.equal(resetCalls.length, 1);
  assert.ok(!Object.hasOwn(resetCalls[0], 'midiInputDeviceKey'));
  assert.ok(!Object.hasOwn(resetCalls[0], 'outputChannels'));
  assert.equal(resetCalls[0].midiOutputDeviceKey, 'New synth');
  assert.equal(resetCalls[0].androidBufferBursts, 0);
  assert.equal(resetCalls[0].replayGainMode, 'track');
  assert.equal(resetCalls[0].replayGainTarget, 'manual');
  assert.equal(resetCalls[0].replayGainPreampDb, -3);
  assert.equal(resetCalls[0].replayGainAutoCoverage, 95);
  assert.equal(resetCalls[0].replayGainPreventClipping, true);
  assert.equal(resetCalls[0].replayGainPeakCeilingDb, 0);
  assert.equal(resetCalls[0].gaplessPlayback, false);
});

test('audio preferences load and save honor Electron and Web storage availability', async () => {
  assert.equal(await loadAudioPreferences(false), null);
  assert.equal(await saveAudioPreferences(false, { sampleRate: 44100 }), false);

  const localStorage = createLocalStorage({
    effetune_audio_preferences: JSON.stringify({
      sampleRate: 88200,
      outputChannels: 4,
      useWasmDsp: false,
      gaplessPlayback: false
    })
  });
  await withGlobals({ window: { localStorage } }, async () => {
    const loadedPreferences = await loadAudioPreferences(false);
    assert.equal(loadedPreferences.inputDeviceId, 'default');
    assert.equal(loadedPreferences.sampleRate, 88200);
    assert.equal(loadedPreferences.outputChannels, 4);
    assert.equal(loadedPreferences.useWasmDsp, false);
    assert.equal(loadedPreferences.gaplessPlayback, false);
    assert.equal(await saveAudioPreferences(false, { gaplessPlayback: true }), true);
    assert.deepEqual(await loadAudioPreferences(false), {
      ...loadedPreferences,
      gaplessPlayback: true
    });
  });
  const savedWebPreferences = JSON.parse(localStorage.snapshot().effetune_audio_preferences);
  assert.equal(savedWebPreferences.sampleRate, 88200);
  assert.equal(savedWebPreferences.outputChannels, 4);
  assert.equal(savedWebPreferences.useWasmDsp, false);
  assert.equal(savedWebPreferences.gaplessPlayback, true);

  const loaded = createAudioHarness({ preferences: { outputChannels: 4 } });
  await withGlobals({ window: loaded.window }, async () => {
    const preferences = await loadAudioPreferences(true);
    assert.equal(preferences.outputChannels, 4);
    assert.equal(preferences.sampleRate, 96000);
    assert.equal(preferences.gaplessPlayback, true);
  });

  for (const loadResult of [{ success: true, preferences: null }, { success: true }]) {
    const harness = createAudioHarness({ loadResult });
    await withGlobals({ window: harness.window }, async () => {
      assert.deepEqual(await loadAudioPreferences(true), {
        inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID
      });
    });
  }

  const rejectedLoad = createAudioHarness({
    loadResult: { success: false, preferences: { ignored: true } }
  });
  await withGlobals({ window: rejectedLoad.window }, async () => {
    assert.equal(await loadAudioPreferences(true), null);
  });

  const loadFailure = createAudioHarness({ loadError: new Error('load failed') });
  await withGlobals({ window: loadFailure.window }, async () => {
    await withMutedConsole('error', async () => {
      assert.equal(await loadAudioPreferences(true), null);
    });
  });

  const saved = createAudioHarness();
  await withGlobals({ window: saved.window }, async () => {
    assert.equal(await saveAudioPreferences(true, { latencyHint: 'balanced' }), true);
  });

  const failedSave = createAudioHarness({ saveResult: { success: false } });
  await withGlobals({ window: failedSave.window }, async () => {
    assert.equal(await saveAudioPreferences(true, { latencyHint: 'playback' }), false);
  });

  const saveFailure = createAudioHarness({ saveError: new Error('save failed') });
  await withGlobals({ window: saveFailure.window }, async () => {
    await withMutedConsole('error', async () => {
      assert.equal(await saveAudioPreferences(true, { sampleRate: 96000 }), false);
    });
  });
});

test('getAudioDevices uses Electron devices when available', async () => {
  const devices = [
    { deviceId: 'mic', kind: 'audioinput', label: 'Mic' }
  ];
  const harness = createAudioHarness({ deviceResult: { success: true, devices } });

  await withGlobals({ window: harness.window }, async () => {
    assert.deepEqual(await getAudioDevices(true), devices);
  });
});

test('getAudioDevices falls back through browser and default devices', async () => {
  const navigatorWithDevices = {
    mediaDevices: {
      async enumerateDevices() {
        return [
          { deviceId: 'mic12345', kind: 'audioinput', groupId: 'g1', label: '' },
          { deviceId: 'speaker98765', kind: 'audiooutput', groupId: 'g2', label: '' },
          { deviceId: 'camera', kind: 'videoinput', groupId: 'g3', label: '' },
          { deviceId: 'named', kind: 'audiooutput', groupId: 'g4', label: 'Named Speaker' }
        ];
      }
    }
  };
  const expectedBrowserDevices = [
    { deviceId: 'mic12345', kind: 'audioinput', groupId: 'g1', label: 'Microphone (no permission)' },
    { deviceId: 'speaker98765', kind: 'audiooutput', groupId: 'g2', label: 'Speaker speak' },
    { deviceId: 'camera', kind: 'videoinput', groupId: 'g3', label: 'Unknown device' },
    { deviceId: 'named', kind: 'audiooutput', groupId: 'g4', label: 'Named Speaker' }
  ];
  const browserFallback = createAudioHarness({ deviceResult: { success: true, devices: [] } });
  await withGlobals({ window: browserFallback.window, navigator: navigatorWithDevices }, async () => {
    await withMutedConsole('log', async () => {
      assert.deepEqual(await getAudioDevices(false), expectedBrowserDevices);
      assert.deepEqual(await getAudioDevices(true), expectedBrowserDevices);
    });
  });

  const electronFailure = createAudioHarness({ deviceError: new Error('main unavailable') });
  await withGlobals({ window: electronFailure.window, navigator: navigatorWithDevices }, async () => {
    await withMutedConsole('warn', async () => {
      await withMutedConsole('log', async () => {
        assert.equal((await getAudioDevices(true)).length, 4);
      });
    });
  });

  const browserFailure = createAudioHarness({ deviceResult: { success: false } });
  await withGlobals({
    window: browserFailure.window,
    navigator: {
      mediaDevices: {
        async enumerateDevices() {
          throw new Error('browser unavailable');
        }
      }
    }
  }, async () => {
    await withMutedConsole('warn', async () => {
      await withMutedConsole('log', async () => {
        assert.deepEqual(await getAudioDevices(true), [
          { deviceId: 'default', kind: 'audioinput', label: 'Default Microphone' },
          { deviceId: 'default', kind: 'audiooutput', label: 'Default Speaker' }
        ]);
      });
    });
  });

  const noBrowserApi = createAudioHarness({ deviceResult: { success: true } });
  await withGlobals({ window: noBrowserApi.window, navigator: {} }, async () => {
    assert.deepEqual(await getAudioDevices(true), [
      { deviceId: 'default', kind: 'audioinput', label: 'Default Microphone' },
      { deviceId: 'default', kind: 'audiooutput', label: 'Default Speaker' }
    ]);
  });

  const outerFailure = createAudioHarness({ deviceResult: { success: false } });
  const throwingNavigator = {};
  Object.defineProperty(throwingNavigator, 'mediaDevices', {
    get() {
      throw new Error('navigator failed');
    }
  });
  await withGlobals({ window: outerFailure.window, navigator: throwingNavigator }, async () => {
    await withMutedConsole('error', async () => {
      assert.deepEqual(await getAudioDevices(true), [
        { deviceId: 'default', kind: 'audioinput', label: 'Default Microphone' },
        { deviceId: 'default', kind: 'audiooutput', label: 'Default Speaker' }
      ]);
    });
  });
});

test('Linux Standard settings stay usable while the native backend name is detected or unavailable', async () => {
  for (const backend of ['ALSA','PulseAudio',null]) {
    const document = createFakeDocument(), harness = createAudioHarness();
    let finish;
    Object.assign(harness.window.electronAPI,{platform:'linux',audioEngine:{
      list:() => new Promise((resolve,reject) => { finish = () => backend ?
        resolve({ok:true,backend}) : reject(new Error('Device unavailable')); })
    }});
    await withGlobals({window:harness.window,document,navigator:{}},async () => {
      await withMutedConsole('log',() => showAudioConfigDialog(true,{audioDriver:'standard',outputDeviceId:'out1'}));
      const select = document.getElementById('audio-driver');
      assert.equal(select.value,'standard');
      assert.equal(document.getElementById('output-device').value,'out1');
      assert.ok(!document.getElementById('apply-button').disabled);
      await withMutedConsole('warn',async () => { finish(); await flushMicrotasks(); });
      assert.equal(select.children[1].textContent,backend || 'PulseAudio / ALSA');
      assert.equal(select.value,'standard');
    });
  }
});

test('Linux Standard settings show the confirmed media capacity independently of the narrower processing bus', async () => {
  const document = createFakeDocument();
  const harness = createAudioHarness({ window: { audioManager: {
    audioContext: {destination: {maxChannelCount: 2}},
    ioManager: {currentOutputDeviceId: 'out1', getPhysicalOutputChannelCapacity: id => id === 'out1' ? 8 : undefined}
  } } });
  Object.assign(harness.window.electronAPI, {platform:'linux',audioEngine:{async list() {
    return {ok:true,backend:'PulseAudio',inputs:[],outputs:[]};
  }}});
  await withGlobals({window:harness.window,document,navigator:{}}, () => withMutedConsole('log', async () => {
    await showAudioConfigDialog(true,{audioDriver:'standard',outputDeviceId:'out1',outputChannels:4});
    const channels = document.getElementById('output-channels');
    assert.equal(channels.value,'4');
    assert.equal(channels.children.find(option=>option.value==='8').textContent,'8');
    assert.match(channels.children.find(option=>option.value==='10').textContent, /> 8 ch/);
    await document.getElementById('cancel-button').dispatchEvent('click');
  }));
});

test('WASAPI resolves a changed output ID only by a unique name on open and devicechange', async () => {
  const document = createFakeDocument();
  const harness = createAudioHarness({saveResult:{success:false}});
  const mediaDevices = createWindowEventTarget();
  const speakers = {id:'speakers',name:'Speakers',isDefault:true};
  let outputs = [speakers,{id:'dac',name:'Out One'}];
  Object.assign(harness.window.electronAPI,{platform:'win32',audioEngine:{
    list: async () => ({ok:!!outputs,backend:'wasapi',inputs:[],outputs})
  }});
  await withGlobals({window:harness.window,document,navigator:{mediaDevices}},async () => {
    await withMutedConsole('log',async () => {
      await showAudioConfigDialog(true,{audioDriver:'wasapi',inputDeviceId:SYSTEM_AUDIO_INPUT_DEVICE_ID,
        outputDeviceId:'old',outputDeviceLabel:'Out One'});
      const output = document.getElementById('output-device');
      const input = document.getElementById('input-device');
      const help = document.getElementById('input-device-help');
      assert.equal(output.value,'dac');
      assert.equal(output.children.length,3);
      assert.equal(input.value,SYSTEM_AUDIO_INPUT_DEVICE_ID);

      outputs = null;
      await withMutedConsole('warn',() => mediaDevices.dispatchEvent('devicechange'));
      assert.equal(input.children[1].disabled,true);
      assert.equal(help.textContent,'label:dialog.audioConfig.inputDevice.systemAudioOutputUnknown');

      outputs = [speakers,{id:'one',name:'Out One'},{id:'two',name:'Out One'}];
      await mediaDevices.dispatchEvent('devicechange');
      assert.equal(output.value,'dac');
      assert.equal(input.children[1].disabled,true);
      assert.equal(help.textContent,'label:dialog.audioConfig.inputDevice.systemAudioOutputUnknown');

      outputs.pop();
      await mediaDevices.dispatchEvent('devicechange');
      assert.equal(output.value,'one');
      assert.equal(output.children.length,3);
      assert.equal(input.children[1].disabled,false);
      assert.equal(help.textContent,'');
      await document.getElementById('apply-button').dispatchEvent('click');
      assert.equal(harness.calls.find(call => call[0] === 'saveAudioPreferences')[1].outputDeviceId,'one');
    });
  });
});

test('WASAPI settings preserve explicit output when unavailable and restore it when switching drivers', async () => {
  const document = createFakeDocument();
  const harness = createAudioHarness({saveResult:{success:false}});
  const mediaDevices = createWindowEventTarget();
  const preferences = {audioDriver:'wasapi',inputDeviceId:NO_AUDIO_INPUT_DEVICE_ID,
    outputDeviceId:'native-out',outputDeviceLabel:'Out One'};
  let outputs;
  Object.assign(harness.window.electronAPI,{platform:'win32',audioEngine:{
    async list() {
      return outputs ? {ok:true,backend:'wasapi',inputs:[],outputs} :
        {ok:false,inputs:[],outputs:[]};
    }
  }});
  await withGlobals({window:harness.window,document,navigator:{mediaDevices}},async () => {
    await withMutedConsole('warn',() => withMutedConsole('log',async () => {
      await showAudioConfigDialog(true,preferences);
      const output = document.getElementById('output-device');
      const driver = document.getElementById('audio-driver');
      const apply = document.getElementById('apply-button');
      const exclusiveSection = document.getElementById('wasapi-exclusive-section');
      const exclusiveCheckbox = document.getElementById('wasapi-exclusive');
      assert.equal(output.value,'native-out');
      assert.equal(document.getElementById('input-device-help').textContent,
        'label:dialog.audioConfig.inputDevice.systemAudioOutputUnknown');
      assert.equal(output.children.find(option => option.value === 'native-out').textContent,'Out One');
      assert.equal(exclusiveSection.hidden,false);
      assert.equal(exclusiveCheckbox.checked,false);

      exclusiveCheckbox.checked = true;
      document.getElementById('gapless-playback').checked = false;
      await apply.dispatchEvent('click');
      const [,saved,persistenceOptions] = harness.calls.find(call => call[0] === 'saveAudioPreferences');
      assert.equal(saved.outputDeviceId,'native-out');
      assert.equal(saved.wasapiExclusive,true);
      assert.equal(persistenceOptions?.applyInPlace,undefined);

      driver.value = 'standard';
      await driver.dispatchEvent('change');
      assert.equal(output.value,'out1');
      assert.equal(exclusiveSection.hidden,true);

      driver.value = 'wasapi';
      await driver.dispatchEvent('change');
      assert.equal(driver.value,'standard');
      assert.equal(output.value,'out1');
      assert.equal(exclusiveSection.hidden,true);

      outputs = [{id:'native-out',name:'Out One'}];
      driver.value = 'wasapi';
      await driver.dispatchEvent('change');
      assert.equal(output.value,'native-out');
      assert.equal(exclusiveSection.hidden,false);
      assert.equal(exclusiveCheckbox.checked,true);

      outputs = [];
      for (let refresh = 0; refresh < 2; refresh++) {
        await mediaDevices.dispatchEvent('devicechange');
        assert.equal(output.value,'native-out');
        assert.equal(output.children.find(option => option.value === 'native-out').textContent,'Out One');
      }
      assert.equal(apply.disabled,false);
      await apply.dispatchEvent('click');
      const [,savedAfterRefresh] = harness.calls.filter(call => call[0] === 'saveAudioPreferences').at(-1);
      assert.equal(savedAfterRefresh.outputDeviceId,'native-out');
      assert.equal(savedAfterRefresh.outputDeviceLabel,'Out One');
      driver.value = 'standard';
      await driver.dispatchEvent('change');
      assert.equal(output.value,'out1');
      await document.getElementById('cancel-button').dispatchEvent('click');
    }));
  });
});

test('Changing the driver keeps same-name devices, resets the others and saves what the dialog shows', async () => {
  const document = createFakeDocument();
  const harness = createAudioHarness({saveResult:{success:false}});
  Object.assign(harness.window.electronAPI,{platform:'win32',audioEngine:{
    list: async () => ({ok:true,backend:'wasapi',
      inputs:[{id:'native-mic',name:'Mic One'}],outputs:[{id:'native-other',name:'Other Out'}]})
  }});
  await withGlobals({window:harness.window,document,navigator:{mediaDevices:createWindowEventTarget()}},async () => {
    await withMutedConsole('warn',() => withMutedConsole('log',async () => {
      await showAudioConfigDialog(true,{inputDeviceId:'mic1',inputDeviceLabel:'Mic One',
        outputDeviceId:'out1',outputDeviceLabel:'Out One'});
      const driver = document.getElementById('audio-driver');
      driver.value = 'wasapi';
      await driver.dispatchEvent('change');
      assert.equal(document.getElementById('input-device').value,'native-mic');
      assert.equal(document.getElementById('output-device').value,'default');

      await document.getElementById('apply-button').dispatchEvent('click');
      const saved = harness.calls.find(call => call[0] === 'saveAudioPreferences')[1];
      assert.deepEqual([saved.audioDriver,saved.inputDeviceId,saved.outputDeviceId],['wasapi','native-mic','default']);
    }));
  });
});

const ASIO_A = 'asio:{AAAAAAAA-0000-0000-0000-000000000000}', ASIO_B = 'asio:{BBBBBBBB-0000-0000-0000-000000000000}';

async function openAsioDialog(preferences, { installed = [ASIO_A, ASIO_B], sent = [], callback } = {}) {
  const document = createFakeDocument();
  const harness = createAudioHarness({ saveResult: { success: false }, window: { audioManager: {
    openSettings: { outputDeviceId: preferences.outputDeviceId }, physicalOutputs: { count: 8, names: [] },
    send: message => sent.push(message)
  } } });
  const drivers = installed.map(id => ({ id, name: `Driver ${id[6]}`, channels: 2 }));
  Object.assign(harness.window.electronAPI, { platform: 'win32', audioEngine: { list: async driver => ({
    ok: true, backend: driver, backends: installed.length ? ['wasapi', 'asio'] : ['wasapi'],
    inputs: [{ id: 'mic', name: 'Mic', isDefault: true }, ...(driver === 'asio' ? drivers : [])],
    outputs: driver === 'asio' ? drivers : [{ id: 'speakers', name: 'Speakers', isDefault: true }]
  }) } });
  const el = id => document.getElementById(id);
  const change = async (id, value) => { el(id).value = value; await el(id).dispatchEvent('change'); };
  const values = id => el(id).children.map(option => option.value);
  await withGlobals({ window: harness.window, document, navigator: { mediaDevices: createWindowEventTarget() } }, () =>
    withMutedConsole('warn', () => withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, preferences);
      await flushMicrotasks();
      await callback({ el, change, values, apply: async () => {
        await el('apply-button').dispatchEvent('click');
        return harness.calls.filter(call => call[0] === 'saveAudioPreferences').at(-1)?.[1];
      } });
      await el('cancel-button').dispatchEvent('click');
    })));
}

test('ASIO is offered only when a driver is installed and saves a specific driver', async () => {
  await openAsioDialog({ audioDriver: 'wasapi', outputDeviceId: 'default' }, { installed: [], callback: ({ values }) => {
    assert.deepEqual(values('audio-driver'), ['standard', 'wasapi']);
  } });
  for (const audioDriver of ['standard', 'wasapi']) {
    await openAsioDialog({ audioDriver, outputDeviceId: 'default', wasapiExclusive: true }, { callback:
      async ({ el, change, values, apply }) => {
        assert.deepEqual(values('audio-driver'), ['standard', 'wasapi', 'asio']);
        assert.equal(el('asio-section').hidden, true);
        await change('audio-driver', 'asio');
        assert.deepEqual(values('output-device'), [ASIO_A, ASIO_B]);
        assert.equal(el('output-device').value, ASIO_A);
        assert.equal(el('asio-section').hidden, false);
        assert.equal(el('asio-control-panel').disabled, true);
        assert.equal(el('wasapi-exclusive-section').hidden, true);
        assert.equal(el('resampling-quality-section').hidden, false);
        el('resampling-quality').value = 'high';
        el('wasapi-exclusive').checked = false;
        const saved = await apply();
        assert.deepEqual([saved.audioDriver, saved.outputDeviceId, saved.resamplingQuality], ['asio', ASIO_A, 'high']);
        assert.notEqual(saved.wasapiExclusive, false);
      } });
  }
});

test('ASIO inputs follow the selected output driver and its control panel needs the open driver', async () => {
  const sent = [];
  await openAsioDialog({ audioDriver: 'asio', outputDeviceId: ASIO_A, inputDeviceId: ASIO_A }, { sent, callback:
    async ({ el, change, values }) => {
      assert.equal(el('input-device').value, ASIO_A);
      assert.ok(!values('input-device').includes(ASIO_B));
      assert.equal(el('asio-control-panel').disabled, false);
      await el('asio-control-panel').dispatchEvent('click');
      assert.deepEqual(sent, [{ type: 'asioControlPanel', open: true }]);
      await el('asio-logo').dispatchEvent('error');
      assert.deepEqual([el('asio-logo').hidden, el('asio-trademark').hidden], [true, false]);
      const systemAudio = el('input-device').children.find(option => option.value === SYSTEM_AUDIO_INPUT_DEVICE_ID);
      assert.ok(!systemAudio?.disabled);

      await change('output-device', ASIO_B);
      assert.equal(el('input-device').value, ASIO_B);
      assert.ok(!values('input-device').includes(ASIO_A));
      assert.equal(el('asio-control-panel').disabled, true);
      await change('input-device', 'mic');
      await change('output-device', ASIO_A);
      assert.equal(el('input-device').value, 'mic');
    } });
});

test('channel selection needs the device in use and survives choosing another driver', async () => {
  await openAsioDialog({ audioDriver: 'asio', outputDeviceId: ASIO_A, inputDeviceId: ASIO_A, outputChannels: 2 }, { callback:
    async ({ el, change, apply }) => {
      assert.equal(el('output-channels-section').hidden, false);
      assert.equal(el('output-channels-button').disabled, false);
      const opened = el('output-channels-button').dispatchEvent('click');
      const row = el('channel-map-rows').children[0].children.at(-1);
      row.value = '5';
      await row.dispatchEvent('change');
      await el('channel-map-ok').dispatchEvent('click');
      await opened;
      await change('output-device', ASIO_B);
      assert.equal(el('output-channels-button').disabled, true);
      await change('output-device', ASIO_A);
      assert.equal(el('output-channels-button').disabled, false);
      await change('audio-driver', 'standard');
      assert.equal(el('output-channels-section').hidden, true);
      await change('audio-driver', 'asio');
      await change('output-device', ASIO_A);
      const saved = await apply();
      assert.deepEqual(JSON.parse(saved.deviceChannelMaps), { output: { [ASIO_A]: [5, 1] } });
    } });
});

test('a missing ASIO driver stays selected with its input, and ASIO never saves a default output', async () => {
  const saved = { audioDriver: 'asio', outputDeviceId: ASIO_A, outputDeviceLabel: 'Driver A', inputDeviceId: ASIO_A };
  await openAsioDialog(saved, { installed: [ASIO_B], callback: async ({ el, apply }) => {
    assert.equal(el('output-device').value, ASIO_A);
    el('gapless-playback').checked = false;
    el('resampling-quality').value = 'high';
    const applied = await apply();
    assert.deepEqual([applied.outputDeviceId, applied.inputDeviceId], [ASIO_A, ASIO_A]);
  } });
  await openAsioDialog({ audioDriver: 'asio' }, { installed: [], callback: async ({ el, apply }) => {
    assert.equal(el('apply-button').disabled, true);
    assert.equal(await apply(), undefined);
  } });
});

test('Core Audio shows and persists resampling quality through the audio reload path', async () => {
  for (const changeMidi of [false, true]) {
    const document = createFakeDocument();
    const harness = createAudioHarness();
    Object.assign(harness.window.electronAPI, { platform: 'darwin', audioEngine: {
      list: async () => ({ ok: true, backend: 'Core Audio', inputs: [], outputs: [] })
    } });
    await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
      await withMutedConsole('log', () => showAudioConfigDialog(true, {
        audioDriver: 'miniaudio', inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID, resamplingQuality: 'high'
      }));
      const driver = document.getElementById('audio-driver');
      const section = document.getElementById('resampling-quality-section');
      const select = document.getElementById('resampling-quality');
      assert.equal(document.getElementById('wasapi-exclusive-section'), null);
      assert.equal(section.hidden, false);
      assert.equal(select.value, 'high');
      assert.deepEqual(select.children.map(option => option.value), ['standard', 'high', 'veryHigh', 'maximum']);

      driver.value = 'standard';
      await driver.dispatchEvent('change');
      assert.equal(section.hidden, true);
      driver.value = 'miniaudio';
      await driver.dispatchEvent('change');
      assert.equal(section.hidden, false);

      select.value = 'maximum';
      if (changeMidi) document.getElementById('midi-input-device').value = 'Keyboard';
      await document.getElementById('apply-button').dispatchEvent('click');
      const saves = harness.calls.filter(([name]) => name === 'saveAudioPreferences');
      assert.equal(saves.length, 1);
      assert.equal(saves[0][1].resamplingQuality, 'maximum');
      assert.equal(saves[0][1].midiInputDeviceKey, changeMidi ? 'Keyboard' : '');
      assert.deepEqual(saves[0][2], {});
    });
  }
});

test('Core Audio settings apply a fresh app selection in place, but an output change requires reselection',async () => {
  for (const changeOutput of [false,true]) {
    const harness = createAudioHarness(), document = createFakeDocument();
    const capture = Object.assign(new EventTarget(),{
      list:async () => [{token:'once',name:'Player',outputName:'DAC',sameOutput:!changeOutput}],
      select:async app => { assert.equal(app.token,'once'); capture.selected = true; return true; }
    });
    Object.assign(harness.window.electronAPI,{platform:'darwin',audioEngine:{
      list:async () => ({ok:true,backend:'Core Audio',outputs:[{id:'usb',name:'DAC'}],inputs:[]})
    }});
    harness.window.audioManager = {appAudio:capture,_setAudioPreferencesMirror() {}};
    await withGlobals({window:harness.window,document,navigator:{}},async () => {
      await withMutedConsole('log',() => showAudioConfigDialog(true,{audioDriver:'miniaudio',inputDeviceId:NO_AUDIO_INPUT_DEVICE_ID}));
      const input = document.getElementById('input-device');
      assert.ok(input.children.some(option => option.value === 'app-audio'));
      input.value = 'app-audio';
      await input.dispatchEvent('change');
      const target = document.getElementById('app-audio-target');
      assert.equal(target.value,'');
      target.value = 'once';
      await target.dispatchEvent('change');
      if (changeOutput) {
        assert.match(document.getElementById('app-audio-help').textContent,/appAudio.route/);
        document.getElementById('output-device').value = 'usb';
      }
      await document.getElementById('apply-button').dispatchEvent('click');
      const saved = harness.calls.find(call => call[0] === 'saveAudioPreferences');
      assert.equal(saved[1].inputDeviceLabel,'');
      assert.equal(JSON.stringify(saved).includes('once'),false);
      if (changeOutput) {
        assert.deepEqual(saved[2],{});
        assert.equal(saved[1].outputDeviceId,'usb');
        assert.equal(capture.selected,undefined);
      } else {
        assert.deepEqual(saved.slice(1),[{inputDeviceId:'app-audio',inputDeviceLabel:''},{applyInPlace:'app-audio'}]);
        assert.equal(capture.selected,true);
      }
    });
  }
});

test('Core Audio applies the selected app, ReplayGain and MIDI together on the existing output',async () => {
  for (const [previousInput,nextInput,changeRate,chooseApp = nextInput === 'app-audio'] of [
    ['app-audio','app-audio',false], [NO_AUDIO_INPUT_DEVICE_ID,'app-audio',false],
    ['app-audio',NO_AUDIO_INPUT_DEVICE_ID,false], ['app-audio','app-audio',false,false],
    ['app-audio','app-audio',true]
  ]) {
    const document = createFakeDocument(), harness = createAudioHarness();
    const applied = [], callbacks = [];
    const prefs = {audioDriver:'miniaudio',inputDeviceId:previousInput};
    const capture = Object.assign(new EventTarget(),{
      list:async () => [{token:'transient',name:'Player',outputName:'DAC',sameOutput:true}],
      select:async app => { applied.push(['app',app.token]); return true; },
      stop:async () => { applied.push(['stop']); return true; }
    });
    const manager = Object.create(AudioManager.prototype);
    manager.appAudio = capture;
    manager.ioManager = {setInput:state => applied.push(['input',state])};
    Object.assign(harness.window,{audioManager:manager,
      electronIntegration:{audioPreferences:prefs,saveAudioPreferences:async (fields,options) =>
        (await harness.window.electronAPI.saveAudioPreferences(fields,options)).success},
      app:{applyMidiInputPreference:key => applied.push(['midi',key])}});
    harness.window.uiManager.audioPlayer = {applyReplayGainPreference:() => applied.push(['gain'])};
    Object.assign(harness.window.electronAPI,{platform:'darwin',audioEngine:{
      list:async () => ({ok:true,backend:'Core Audio',outputs:[],inputs:[]})
    }});
    await withGlobals({window:harness.window,document,navigator:{}},async () => {
      await showAudioConfigDialog(true,prefs,current => callbacks.push(current));
      const control = id => document.getElementById(id);
      if (previousInput !== nextInput) {
        control('input-device').value = nextInput;
        await control('input-device').dispatchEvent('change');
      }
      if (chooseApp) control('app-audio-target').value = 'transient';
      control('replay-gain-mode').value = 'album';
      control('midi-input-device').value = 'Keyboard';
      if (changeRate) control('sample-rate').value = '48000';
      await control('apply-button').dispatchEvent('click');
      assert.equal(callbacks.length,1);
      assert.equal(callbacks[0].replayGainMode,'album');
      assert.equal(callbacks[0].midiInputDeviceKey,'Keyboard');
      assert.equal(callbacks[0].inputDeviceId,nextInput);
      const saves = harness.calls.filter(([name]) => name === 'saveAudioPreferences');
      assert.equal(JSON.stringify(saves).includes('transient'),false);
      if (changeRate) {
        assert.deepEqual(applied,[]);
        assert.deepEqual(saves.map(call => call[2]),[{}]);
        assert.equal(saves[0][1].sampleRate,48000);
      } else {
        const select = nextInput === NO_AUDIO_INPUT_DEVICE_ID ? [['stop'],['input','none']] :
          chooseApp ? [['app','transient']] : [];
        assert.deepEqual(applied,[['midi','Keyboard'],['gain'],...select]);
        assert.deepEqual(saves.map(call => call[2].applyInPlace),['midi-devices','player-preferences',
          ...(previousInput === nextInput ? [] : ['app-audio'])]);
      }
    });
  }
});

test('native buffer controls follow the backend, restore its defaults and preserve the Standard latency', async () => {
  for (const [platform, backend, field, initial, small] of [
    ['darwin', 'Core Audio', 'coreAudioBufferFrames', 512, 16],
    ['win32', 'WASAPI', 'wasapiBufferMs', 50, 3],
    ['linux', 'PulseAudio', 'pulseBufferMs', 40, 5],
    ['linux', 'ALSA', 'alsaPeriodFrames', 512, 32]
  ]) {
    const document = createFakeDocument();
    const activeLabels = [];
    const harness = createAudioHarness({ saveResult: { success: false }, uiManager: {
      t: (key, params) => { if (key === 'dialog.audioConfig.buffer.active') activeLabels.push(params); return `label:${key}`; }
    } });
    const audioDriver = platform === 'win32' ? 'wasapi' : 'miniaudio';
    harness.window.electronAPI.platform = platform;
    // A 48 kHz device behind a 96 kHz pipeline, with an ALSA buffer of three 512-frame periods.
    if (backend === 'ALSA') harness.window.audioManager = { openSettings: { outputDeviceId: 'default' },
      session: { sampleRate: 96000, deviceRate: 48000, outputBufferFrames: 1536 } };
    harness.window.electronAPI.audioEngine = { list: async () => ({ ok: true, backend, inputs: [], outputs: [] }) };
    await withGlobals({ window: harness.window, document, navigator: { mediaDevices: createWindowEventTarget() } }, async () => {
      await withMutedConsole('log', async () => {
        await showAudioConfigDialog(true, { audioDriver, [field]: small, alsaPeriods: 6, latencyHint: 'playback' });
        const el = id => document.getElementById(id);
        assert.equal(!!el('wasapi-exclusive'), platform === 'win32');
        const size = el('native-buffer-size'), periods = el('native-buffer-periods');
        assert.equal(el('latency-section').hidden, true);
        assert.equal(size.value, String(small));
        // The negotiated buffer is shown in device-rate milliseconds, only for a running ALSA session.
        assert.deepEqual(activeLabels.at(-1), backend === 'ALSA' ? { frames: 1536, ms: '32.00' } : undefined);
        assert.equal(el('native-buffer-periods-section').hidden, backend !== 'ALSA');
        if (backend === 'ALSA') assert.equal(periods.value, '6');
        await el('reset-native-buffer').dispatchEvent('click');
        assert.equal(size.value, String(initial));
        if (backend === 'ALSA') assert.equal(periods.value, '3');
        const driver = el('audio-driver');
        driver.value = 'standard';
        await driver.dispatchEvent('change');
        assert.equal(el('native-buffer-section').hidden, true);
        assert.equal(el('latency-section').hidden, false);
        assert.equal(el('latency').value, 'playback');
        driver.value = audioDriver;
        await driver.dispatchEvent('change');
        assert.equal(size.value, String(initial));
        await el('apply-button').dispatchEvent('click');
        const saved = harness.calls.find(([action]) => action === 'saveAudioPreferences')[1];
        assert.equal(saved[field], initial);
        assert.equal(saved.alsaPeriods, backend === 'ALSA' ? 3 : undefined);
        assert.ok(!Object.hasOwn(saved, 'latencyHint'));
      });
    });
  }
});

test('showAudioConfigDialog opens without reporting configuration progress and handles a missing UI manager', async () => {
  const document = createFakeDocument();
  const nonElectron = createAudioHarness();
  await withGlobals({ window: nonElectron.window, document }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, {});
    });
  });
  assert.equal(document.body.children.length, 1);
  assert.equal(document.getElementById('output-device').disabled, true);
  assert.deepEqual(nonElectron.uiCalls, []);

  const noUi = createAudioHarness({
    uiManager: null,
    deviceResult: { success: true, devices: [] }
  });
  await withGlobals({ window: noUi.window, document: createFakeDocument(), navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await withMutedConsole('error', async () => {
        await showAudioConfigDialog(true, {});
      });
    });
  });
  assert.equal(noUi.window.listenerCount('beforeunload'), 0);
});

test('showAudioConfigDialog disables unsupported Web output selection and resets through audioManager', async () => {
  const resetCalls = [];
  const harness = createAudioHarness({
    deviceResult: { success: true, devices: [] },
    window: {
      isSecureContext: false,
      audioManager: {
        reset: async preferences => { resetCalls.push(preferences); }
      }
    }
  });
  const document = createFakeDocument();

  await withGlobals({
    window: harness.window,
    document,
    navigator: {}
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, { outputDeviceId: 'speaker', sampleRate: 44100 });
    });
    assert.equal(document.getElementById('output-device').disabled, true);
    assert.equal(
      document.getElementById('output-device-support-message').textContent,
      'label:dialog.audioConfig.outputDevice.secureContextRequired'
    );
    await document.getElementById('apply-button').dispatchEvent('click');
    await flushMicrotasks();
  });

  assert.equal(harness.calls.some(call => call[0] === 'saveAudioPreferences'), false);
  assert.equal(resetCalls.length, 1);
  assert.equal(resetCalls[0].outputDeviceId, 'default');
  assert.equal(document.body.children.length, 0);
});

test('showAudioConfigDialog closes the Web dialog before pending audio reset completes', async () => {
  let resolveReset;
  const resetPromise = new Promise(resolve => {
    resolveReset = resolve;
  });
  const resetCalls = [];
  const harness = createAudioHarness({
    window: {
      audioManager: {
        reset: async preferences => {
          resetCalls.push(preferences);
          return resetPromise;
        }
      }
    }
  });
  const document = createFakeDocument();

  await withGlobals({
    window: harness.window,
    document,
    navigator: {}
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, {});
    });
    const applyPromise = document.getElementById('apply-button').dispatchEvent('click');
    await flushMicrotasks();

    assert.equal(resetCalls.length, 1);
    assert.equal(document.body.children.length, 0);
    assert.equal(document.head.children.length, 0);
    assert.equal(harness.window.listenerCount('beforeunload'), 0);

    resolveReset('');
    await applyPromise;
  });
});

test('showAudioConfigDialog applies Electron input None through the live AudioManager without a reload overlay', async () => {
  const resetCalls = [];
  const updateCalls = [];
  const previousPreferences = {
    inputDeviceId: 'mic1',
    outputDeviceId: 'out1',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const harness = createAudioHarness({
    window: {
      audioManager: {
        async reset(preferences) {
          resetCalls.push(preferences);
          return '';
        },
        updateAudioConfig(preferences) {
          updateCalls.push(preferences);
        }
      }
    }
  });
  const document = createFakeDocument();

  await withGlobals({
    window: harness.window,
    document,
    navigator: {},
    setTimeout: () => {
      throw new Error('input-only Electron handoff must not schedule the reload overlay');
    }
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, previousPreferences);
      document.getElementById('input-device').value = NO_AUDIO_INPUT_DEVICE_ID;
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });

  assert.equal(resetCalls.length, 1);
  assert.equal(resetCalls[0].inputDeviceId, NO_AUDIO_INPUT_DEVICE_ID);
  assert.equal(harness.calls.some(call => call[0] === 'saveAudioPreferences'), false);
  assert.deepEqual(updateCalls, []);
  assert.equal(document.body.children.length, 0);
  assert.equal(document.head.children.length, 0);
});

test('showAudioConfigDialog localizes Web output support and default option labels', async () => {
  const translations = {
    'dialog.audioConfig.outputDevice.secureContextRequired': '安全な接続でのみ出力デバイスを選択できます。',
    'dialog.audioConfig.outputChannels.stereoDefault': '2 - ステレオ (デフォルト)',
    'dialog.audioConfig.sampleRate.default': '{rate} kHz (デフォルト)'
  };
  const harness = createAudioHarness({
    window: {
      isSecureContext: false
    },
    uiManager: {
      t: (key, params = {}) => {
        let text = translations[key] || `label:${key}`;
        Object.entries(params).forEach(([name, value]) => {
          text = text.replace(new RegExp(`{${name}}`, 'g'), value);
        });
        return text;
      }
    }
  });
  const document = createFakeDocument();

  await withGlobals({
    window: harness.window,
    document,
    navigator: {}
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, {});
    });
  });

  assert.equal(
    document.getElementById('output-device-support-message').textContent,
    '安全な接続でのみ出力デバイスを選択できます。'
  );
  assert.equal(document.getElementById('output-device').disabled, true);
  assert.equal(document.getElementById('output-channels').children[0].textContent, '2 - ステレオ (デフォルト)');
  assert.equal(document.getElementById('sample-rate').children[3].textContent, '96 kHz (デフォルト)');
});

test('showAudioConfigDialog keeps Web output preferences aligned with available sink paths', async t => {
  t.after(startDiagnosticRecording({}));
  const selectOnlyHarness = createAudioHarness({
    window: {
      isSecureContext: true
    }
  });
  const selectOnlyDocument = createFakeDocument();
  await withGlobals({
    window: selectOnlyHarness.window,
    document: selectOnlyDocument,
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [
          { deviceId: 'mic1', kind: 'audioinput', label: 'Mic One' },
          { deviceId: 'out1', kind: 'audiooutput', label: 'Out One' }
        ],
        selectAudioOutput: async () => ({ deviceId: 'out1', kind: 'audiooutput', label: 'Out One' })
      }
    }
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, { outputDeviceId: 'out1' });
    });
    assert.equal(selectOnlyDocument.getElementById('output-device').disabled, true);
  });

  const resetCalls = [];
  let elementSelectCalls = 0;
  const elementSinkHarness = createAudioHarness({
    window: {
      isSecureContext: true,
      HTMLMediaElement: function HTMLMediaElement() {},
      audioManager: {
        audioContext: { destination: { maxChannelCount: 6 } },
        reset: async preferences => { resetCalls.push(preferences); }
      }
    }
  });
  elementSinkHarness.window.HTMLMediaElement.prototype.setSinkId = async () => {};
  const elementSinkDocument = createFakeDocument();
  await withGlobals({
    window: elementSinkHarness.window,
    document: elementSinkDocument,
    navigator: {
      mediaDevices: {
        enumerateDevices: async () => [
          { deviceId: 'mic1', kind: 'audioinput', label: 'Mic One' },
          { deviceId: 'out1', kind: 'audiooutput', label: 'Out One' }
        ],
        selectAudioOutput: async () => {
          elementSelectCalls += 1;
          return { deviceId: 'out1', kind: 'audiooutput', label: 'Out One' };
        }
      }
    }
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(false, {
        outputDeviceId: 'out1',
        outputChannels: 16,
      });
    });
    assert.equal(elementSinkDocument.getElementById('output-device').disabled, false);
    const channels = elementSinkDocument.getElementById('output-channels');
    assert.match(channels.children.find(option => option.value === '4').textContent, /> 2 ch/);
    assert.match(channels.children.find(option => option.value === '16').textContent, /> 2 ch/);
    await withMutedConsole('warn', async () => {
      await elementSinkDocument.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });

  assert.equal(resetCalls.length, 1);
  assert.equal(resetCalls[0].outputDeviceId, 'out1');
  assert.equal(resetCalls[0].outputChannels, 16);
  assert.equal(Object.hasOwn(resetCalls[0], 'lowLatencyOutput'), false);
  assert.equal(elementSelectCalls, 1);
});

test('showAudioConfigDialog can be cancelled and closed with Escape', async () => {
  const cancelHarness = createAudioHarness();
  const cancelDocument = createFakeDocument();
  await withGlobals({ window: cancelHarness.window, document: cancelDocument }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, { sampleRate: 44100, latencyHint: 'interactive' });
    });
    assert.equal(cancelDocument.body.children.length, 1);
    assert.equal(cancelDocument.head.children.length, 1);
    await cancelDocument.getElementById('cancel-button').dispatchEvent('click');
    assert.equal(cancelDocument.body.children.length, 0);
    assert.equal(cancelDocument.head.children.length, 0);
    assert.equal(cancelDocument.listenerCount('keydown'), 0);
    assert.deepEqual(cancelHarness.uiCalls, []);
  });

  const escapeHarness = createAudioHarness();
  const escapeDocument = createFakeDocument();
  await withGlobals({ window: escapeHarness.window, document: escapeDocument }, async () => {
    const settingsButton = escapeDocument.createElement('button');
    settingsButton.id = 'settingsMenuButton';
    escapeDocument.elementsById.set(settingsButton.id, settingsButton);
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, { sampleRate: 48000, outputChannels: 4, latencyHint: 'balanced' });
    });
    const dialog = escapeDocument.body.children[0];
    assert.equal(dialog.getAttribute('role'), 'dialog');
    assert.equal(dialog.getAttribute('aria-modal'), 'true');
    assert.equal(escapeDocument.activeElement, escapeDocument.getElementById('input-device'));
    let prevented = false;
    await escapeDocument.dispatchEvent('keydown', {
      key: 'Escape',
      preventDefault() {
        prevented = true;
      }
    });
    assert.equal(prevented, true);
    assert.equal(escapeDocument.body.children.length, 0);
    assert.equal(escapeDocument.activeElement, settingsButton);
  });
});

test('showAudioConfigDialog applies with Enter without stealing control key handling', async () => {
  const applyCalls = [];
  const preferences = {
    inputDeviceId: 'mic1',
    outputDeviceId: 'out1',
    inputDeviceLabel: 'Mic One',
    outputDeviceLabel: 'Out One',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const harness = createAudioHarness({
    window: {
      audioManager: {
        async applyPlayerPreferences(nextPreferences) {
          applyCalls.push(nextPreferences);
          return '';
        }
      }
    }
  });
  const document = createFakeDocument();
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, preferences);
    });
    document.getElementById('gapless-playback').checked = false;
    let controlPrevented = false;
    await document.dispatchEvent('keydown', {
      key: 'Enter',
      target: document.getElementById('sample-rate'),
      preventDefault() {
        controlPrevented = true;
      }
    });
    assert.equal(controlPrevented, false);
    assert.equal(applyCalls.length, 0);

    await document.dispatchEvent('keydown', {
      key: 'Enter',
      target: document.getElementById('cancel-button')
    });
    assert.equal(applyCalls.length, 0);

    let prevented = false;
    await document.dispatchEvent('keydown', {
      key: 'Enter',
      target: document.body,
      preventDefault() {
        prevented = true;
      }
    });
    await flushMicrotasks();
    assert.equal(prevented, true);
  });
  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].gaplessPlayback, false);
});

test('showAudioConfigDialog applies preferences through audioManager and callback', async () => {
  const callbackCalls = [];
  const updateCalls = [];
  const harness = createAudioHarness({
    preferences: {},
    deviceResult: {
      success: true,
      devices: [
        { deviceId: 'mic1', kind: 'audioinput', label: 'Mic One' },
        { deviceId: 'out1', kind: 'audiooutput', label: 'Out One' }
      ]
    },
    window: {
      audioManager: {
        fadeOutOutputForTeardown: async () => {
          harness.calls.push(['fadeOutOutputForTeardown']);
        },
        updateAudioConfig: preferences => updateCalls.push(preferences)
      }
    }
  });
  const document = createFakeDocument();

  await withGlobals({
    window: harness.window,
    document,
    navigator: {},
    setTimeout: callback => {
      callback();
      return 1;
    }
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, {
        inputDeviceId: 'mic1',
        outputDeviceId: 'out1',
        sampleRate: 192000,
        outputChannels: 8,
        latencyHint: 'playback',
        useInputWithPlayer: true,
        useWasmDsp: false
      }, preferences => callbackCalls.push(preferences));
    });

    assert.equal(document.getElementById('input-device').value, 'mic1');
    assert.equal(document.getElementById('output-device').value, 'out1');
    assert.equal(document.getElementById('sample-rate').value, '192000');
    assert.equal(document.getElementById('output-channels').value, '8');
    assert.equal(document.getElementById('latency').value, 'playback');
    assert.equal(document.getElementById('use-input-with-player').checked, true);
    assert.equal(document.getElementById('low-latency-output'), null);
    assert.equal(document.getElementById('use-wasm-dsp').checked, false);

    document.getElementById('sample-rate').value = '88200';
    document.getElementById('output-channels').value = '6';
    document.getElementById('latency').value = 'balanced';
    document.getElementById('use-input-with-player').checked = false;
    document.getElementById('use-wasm-dsp').checked = true;
    await withMutedConsole('log', async () => {
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });

  const saved = harness.calls.find(call => call[0] === 'saveAudioPreferences')[1];
  assert.deepEqual(saved, {
    midiInputDeviceKey: '',
    midiOutputDeviceKey: '',
    inputDeviceId: 'mic1',
    outputDeviceId: 'out1',
    inputDeviceLabel: 'Mic One',
    outputDeviceLabel: 'Out One',
    sampleRate: 88200,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    replayGainMode: 'off',
    replayGainTarget: 'manual',
    replayGainAutoCoverage: 95,
    replayGainPeakCeilingDb: 0,
    replayGainPreampDb: 0,
    replayGainPreventClipping: true,
    replayGainSource: 'library',
    replayGainAnalyzeBeforePlay: false,
    replayGainTagTargetLufs: -18,
    outputChannels: 6,
    latencyHint: 'balanced'
  });
  assert.deepEqual(updateCalls, [saved]);
  assert.equal(harness.calls.some(call => call[0] === 'fadeOutOutputForTeardown'), false);
  assert.deepEqual(harness.uiCalls.at(-1), ['setError', 'dialog.audioConfig.updatedMessage']);
  assert.deepEqual(callbackCalls, [saved]);
  assert.deepEqual(harness.window.audioPreferences, saved);
  assert.equal(document.body.children.length, 0);
  assert.equal(document.head.children.length, 0);
  assert.equal(harness.window.listenerCount('beforeunload'), 0);
});

test('ReplayGain settings enable the active target controls and preview the library target', async () => {
  const requests = [];
  const libraryManager = { client: { async getLoudnessStats(request) {
    requests.push(request);
    return { trackPlr: 12, albumPlr: 15 };
  } } };
  const harness = createAudioHarness({ uiManager: { async ensureLibraryManager() { return libraryManager; } } });
  const document = createFakeDocument();
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    await showAudioConfigDialog(true, { replayGainMode: 'off' });
    const control = name => document.getElementById(`replay-gain-${name}`);
    for (const name of ['target', 'preamp', 'coverage', 'prevent-clipping', 'ceiling']) {
      assert.equal(control(name).disabled, true);
    }
    control('mode').value = 'album';
    await control('mode').dispatchEvent('change');
    assert.equal(control('preamp').disabled, false);
    assert.equal(control('coverage').disabled, true);
    control('prevent-clipping').checked = false;
    await control('prevent-clipping').dispatchEvent('change');
    assert.equal(control('ceiling').disabled, true);
    control('target').value = 'auto';
    control('ceiling').value = '-1';
    await control('target').dispatchEvent('change');
    assert.equal(control('target-value').textContent, '-16.0 LUFS');
    assert.deepEqual(requests, [{ coverage: 95 }]);
    assert.equal(control('preamp').disabled, true);
    assert.equal(control('coverage').disabled, false);
    assert.equal(control('ceiling').disabled, false);
    await document.getElementById('cancel-button').dispatchEvent('click');
  });
});

test('showAudioConfigDialog applies only Gapless Playback without resetting audio', async () => {
  const applyCalls = [];
  const resetCalls = [];
  const preferences = {
    inputDeviceId: 'mic1',
    outputDeviceId: 'out1',
    inputDeviceLabel: 'Mic One',
    outputDeviceLabel: 'Out One',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const harness = createAudioHarness({
    window: {
      audioManager: {
        async applyPlayerPreferences(nextPreferences) {
          applyCalls.push(nextPreferences);
          return '';
        },
        async reset(nextPreferences) {
          resetCalls.push(nextPreferences);
          return '';
        }
      }
    }
  });
  const document = createFakeDocument();
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, preferences);
      const gaplessCheckbox = document.getElementById('gapless-playback');
      assert.ok(gaplessCheckbox);
      // Owner decision (2026-09-04): the Gapless Playback checkbox carries only
      // its label. No help/warning text is rendered below it and nothing is
      // wired through aria-describedby.
      assert.ok(!document.getElementById('gapless-playback-help'));
      assert.ok(!gaplessCheckbox.getAttribute('aria-describedby'));
      const dialogHTML = document.body.children[0].innerHTML;
      assert.doesNotMatch(dialogHTML, /gapless-playback-help/);
      assert.doesNotMatch(dialogHTML, /gaplessPlaybackHelp/);
      gaplessCheckbox.checked = false;
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].gaplessPlayback, false);
  assert.equal(resetCalls.length, 0);
  assert.equal(harness.calls.some(call => call[0] === 'saveAudioPreferences'), false);
});

test('showAudioConfigDialog treats refreshed device labels as a Gapless-only change', async () => {
  const applyCalls = [];
  const resetCalls = [];
  const preferences = {
    inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID,
    outputDeviceId: 'out1',
    inputDeviceLabel: 'None (music file player only)',
    outputDeviceLabel: 'Out One',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const harness = createAudioHarness({
    deviceResult: {
      success: true,
      devices: [
        { deviceId: 'mic1', kind: 'audioinput', label: 'Mic One' },
        { deviceId: 'out1', kind: 'audiooutput', label: 'Out One (renamed)' }
      ]
    },
    window: {
      audioManager: {
        async applyPlayerPreferences(nextPreferences) {
          applyCalls.push(nextPreferences);
          return '';
        },
        async reset(nextPreferences) {
          resetCalls.push(nextPreferences);
          return '';
        }
      }
    }
  });
  const document = createFakeDocument();
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, preferences);
      document.getElementById('gapless-playback').checked = false;
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].gaplessPlayback, false);
  assert.equal(applyCalls[0].inputDeviceLabel, 'label:dialog.audioConfig.inputDevice.none');
  assert.equal(applyCalls[0].outputDeviceLabel, 'Out One (renamed)');
  assert.equal(resetCalls.length, 0);
  assert.equal(harness.calls.some(call => call[0] === 'saveAudioPreferences'), false);
});

test('showAudioConfigDialog persists only player fields when no AudioManager exists', async () => {
  const preferences = {
    inputDeviceId: 'mic1',
    outputDeviceId: 'out1',
    inputDeviceLabel: 'Mic One',
    outputDeviceLabel: 'Out One',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const harness = createAudioHarness({ window: { electronIntegration: {} } });
  const document = createFakeDocument();
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, preferences);
      document.getElementById('gapless-playback').checked = false;
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  const saves = harness.calls.filter(call => call[0] === 'saveAudioPreferences');
  assert.deepEqual(saves, [[
    'saveAudioPreferences',
    {
      gaplessPlayback: false,
      replayGainMode: 'off',
      replayGainTarget: 'manual',
      replayGainAutoCoverage: 95,
      replayGainPeakCeilingDb: 0,
      replayGainPreampDb: 0,
      replayGainPreventClipping: true,
      replayGainSource: 'library',
      replayGainAnalyzeBeforePlay: false,
      replayGainTagTargetLufs: -18
    },
    { applyInPlace: 'player-preferences' }
  ]]);
  assert.equal(harness.window.audioPreferences.gaplessPlayback, false);
  assert.equal(harness.window.audioPreferences.sampleRate, 96000);
  assert.equal(harness.window.electronIntegration.audioPreferences.gaplessPlayback, false);
  assert.equal(document.body.children.length, 0);
});

test('showAudioConfigDialog reports localized guidance when the Gapless field cannot be stored', async () => {
  const preferences = {
    inputDeviceId: 'mic1',
    outputDeviceId: 'out1',
    inputDeviceLabel: 'Mic One',
    outputDeviceLabel: 'Out One',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const harness = createAudioHarness({
    window: { electronIntegration: { audioPreferences: preferences } },
    saveResult: { success: false, error: 'Player settings must be saved without other audio preference changes' }
  });
  const document = createFakeDocument();
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, preferences);
      document.getElementById('gapless-playback').checked = false;
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  assert.deepEqual(harness.uiCalls, [[
    'setError',
    'error.audioSettingsSaveFailed',
    true
  ]]);
  assert.equal(harness.window.electronIntegration.audioPreferences, preferences);
  assert.equal(preferences.gaplessPlayback, true);
  assert.equal(document.body.children.length, 1);
});

test('showAudioConfigDialog keeps Gapless failure details in the console', async () => {
  const preferences = {
    inputDeviceId: 'mic1',
    outputDeviceId: 'out1',
    inputDeviceLabel: 'Mic One',
    outputDeviceLabel: 'Out One',
    sampleRate: 96000,
    useInputWithPlayer: false,
    useWasmDsp: true,
    gaplessPlayback: true,
    outputChannels: 2,
    latencyHint: 'interactive'
  };
  const failures = [
    {
      detail: 'Audio Error: internal persistence detail',
      apply: async () => 'Audio Error: internal persistence detail'
    },
    {
      detail: 'private exception detail',
      apply: async () => { throw new Error('private exception detail'); }
    }
  ];

  for (const failure of failures) {
    const harness = createAudioHarness({
      window: {
        audioManager: {
          applyPlayerPreferences: failure.apply
        }
      }
    });
    const document = createFakeDocument();
    const diagnostics = await withCapturedConsole('error', async () => {
      await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
        await withMutedConsole('log', async () => {
          await showAudioConfigDialog(true, preferences);
          document.getElementById('gapless-playback').checked = false;
          await document.getElementById('apply-button').dispatchEvent('click');
          await flushMicrotasks();
        });
      });
    });

    assert.deepEqual(harness.uiCalls, [[
      'setError',
      'error.audioSettingsSaveFailed',
      true
    ]]);
    assert.equal(harness.uiCalls.flat().includes(failure.detail), false);
    assert.ok(diagnostics.some(call => call.some(value => String(value?.message || value).includes(failure.detail))));
  }
});

test('showAudioConfigDialog localizes reset and general save failures', async () => {
  const resetFailures = [
    {
      detail: 'Audio Error: backend device detail',
      reset: async () => 'Audio Error: backend device detail'
    },
    {
      detail: 'private reset exception',
      reset: async () => { throw new Error('private reset exception'); }
    }
  ];
  for (const failure of resetFailures) {
    const resetHarness = createAudioHarness({
      window: {
        audioManager: {
          reset: failure.reset
        }
      }
    });
    const resetDocument = createFakeDocument();
    const diagnostics = await withCapturedConsole('error', async () => {
      await withGlobals({ window: resetHarness.window, document: resetDocument, navigator: {} }, async () => {
        await withMutedConsole('log', async () => {
          await showAudioConfigDialog(false, {});
          await resetDocument.getElementById('apply-button').dispatchEvent('click');
          await flushMicrotasks();
        });
      });
    });
    assert.deepEqual(resetHarness.uiCalls, [[
      'setError',
      'error.audioResetFailed',
      true
    ]]);
    assert.equal(resetHarness.uiCalls.flat().includes(failure.detail), false);
    assert.ok(diagnostics.some(call => call.some(value => String(value?.message || value).includes(failure.detail))));
  }

  const saveHarness = createAudioHarness({ saveResult: { success: false } });
  const saveDocument = createFakeDocument();
  await withGlobals({ window: saveHarness.window, document: saveDocument, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, {});
      await saveDocument.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  assert.deepEqual(saveHarness.uiCalls, [[
    'setError',
    'error.audioSettingsSaveFailed',
    true
  ]]);
});

test('showAudioConfigDialog applies first-use Gapless Playback without resetting audio', async () => {
  const applyCalls = [];
  const resetCalls = [];
  const harness = createAudioHarness({
    deviceResult: {
      success: true,
      devices: [
        { deviceId: 'default', kind: 'audioinput', label: '' },
        { deviceId: 'default', kind: 'audiooutput', label: '' }
      ]
    },
    window: {
      audioManager: {
        async applyPlayerPreferences(nextPreferences) {
          applyCalls.push(nextPreferences);
          return '';
        },
        async reset(nextPreferences) {
          resetCalls.push(nextPreferences);
          return '';
        }
      }
    }
  });
  const document = createFakeDocument();
  await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, null);
      document.getElementById('gapless-playback').checked = false;
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  assert.equal(applyCalls.length, 1);
  assert.equal(applyCalls[0].gaplessPlayback, false);
  assert.equal(resetCalls.length, 0);
  assert.equal(harness.calls.some(call => call[0] === 'saveAudioPreferences'), false);
});

test('showAudioConfigDialog includes and saves the no-input player option', async () => {
  const harness = createAudioHarness({
    preferences: {},
    deviceResult: {
      success: true,
      devices: [
        { deviceId: 'mic1', kind: 'audioinput', label: 'Mic One' },
        { deviceId: 'out1', kind: 'audiooutput', label: 'Out One' }
      ]
    }
  });
  const document = createFakeDocument();

  await withGlobals({
    window: harness.window,
    document,
    navigator: {},
    setTimeout: callback => {
      callback();
      return 1;
    }
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, { inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID });
    });

    const inputSelect = document.getElementById('input-device');
    assert.equal(inputSelect.children[0].value, NO_AUDIO_INPUT_DEVICE_ID);
    assert.equal(inputSelect.children[0].textContent, 'label:dialog.audioConfig.inputDevice.none');
    assert.equal(inputSelect.value, NO_AUDIO_INPUT_DEVICE_ID);

    await withMutedConsole('log', async () => {
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });

  const saved = harness.calls.find(call => call[0] === 'saveAudioPreferences')[1];
  assert.equal(saved.inputDeviceId, NO_AUDIO_INPUT_DEVICE_ID);
  assert.equal(saved.inputDeviceLabel, 'label:dialog.audioConfig.inputDevice.none');
});

const SYSTEM_AUDIO_TEST_DEVICES = [
  { deviceId: 'mic1', kind: 'audioinput', groupId: 'mic', label: 'Mic One' },
  { deviceId: 'default', kind: 'audiooutput', groupId: 'speakers', label: 'Default - Speakers' },
  { deviceId: 'speakers', kind: 'audiooutput', groupId: 'speakers', label: 'Speakers' },
  { deviceId: 'dac', kind: 'audiooutput', groupId: 'dac', label: 'USB DAC' }
];

async function openSystemAudioDialog({ platform = 'win32', isElectron = true, preferences }) {
  const harness = createAudioHarness({
    deviceResult: { success: true, devices: SYSTEM_AUDIO_TEST_DEVICES }
  });
  harness.window.electronAPI.platform = platform;
  const document = createFakeDocument();
  const globals = {
    window: harness.window,
    document,
    navigator: {},
    setTimeout: () => 1
  };
  await withGlobals(globals, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(isElectron, preferences);
    });
  });
  return { harness, document, globals };
}

test('showAudioConfigDialog offers System Audio only in the Windows desktop app, right after None', async () => {
  const { document } = await openSystemAudioDialog({ preferences: { outputDeviceId: 'dac' } });
  const values = document.getElementById('input-device').children.map(option => option.value);
  assert.deepEqual(values, [NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID, 'mic1']);
  assert.equal(
    document.getElementById('input-device').children[1].textContent,
    'label:dialog.audioConfig.inputDevice.systemAudio'
  );

  for (const options of [{ platform: 'darwin' }, { platform: 'win32', isElectron: false }]) {
    const other = await openSystemAudioDialog({ ...options, preferences: { inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID } });
    const inputSelect = other.document.getElementById('input-device');
    assert.equal(inputSelect.children.some(option => option.value === SYSTEM_AUDIO_INPUT_DEVICE_ID), false);
    assert.notEqual(inputSelect.value, SYSTEM_AUDIO_INPUT_DEVICE_ID);
    assert.equal(other.document.getElementById('input-device-help'), null);
  }
});

test('showAudioConfigDialog disables System Audio with a reason while the output is the Windows default', async () => {
  for (const outputDeviceId of ['default', 'speakers']) {
    const { document } = await openSystemAudioDialog({
      preferences: { inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID, outputDeviceId }
    });
    const inputSelect = document.getElementById('input-device');
    assert.equal(inputSelect.children[1].disabled, true);
    assert.equal(inputSelect.value, NO_AUDIO_INPUT_DEVICE_ID);
    assert.equal(
      document.getElementById('input-device-help').textContent,
      'label:dialog.audioConfig.inputDevice.systemAudioUnavailable'
    );
  }

  const { document } = await openSystemAudioDialog({
    preferences: { inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID, outputDeviceId: 'dac' }
  });
  assert.equal(document.getElementById('input-device').children[1].disabled, false);
  assert.equal(document.getElementById('input-device').value, SYSTEM_AUDIO_INPUT_DEVICE_ID);
  assert.equal(document.getElementById('input-device-help').textContent, '');
});

test('showAudioConfigDialog switches System Audio to None when the output changes to the default device', async () => {
  const { harness, document, globals } = await openSystemAudioDialog({
    preferences: { inputDeviceId: SYSTEM_AUDIO_INPUT_DEVICE_ID, outputDeviceId: 'dac' }
  });
  const inputSelect = document.getElementById('input-device');
  const outputSelect = document.getElementById('output-device');

  outputSelect.value = 'speakers';
  await withGlobals(globals, () => outputSelect.dispatchEvent('change'));
  assert.equal(inputSelect.value, NO_AUDIO_INPUT_DEVICE_ID);
  assert.equal(inputSelect.children[1].disabled, true);
  assert.equal(
    document.getElementById('input-device-help').textContent,
    'label:dialog.audioConfig.inputDevice.systemAudioUnavailable'
  );

  outputSelect.value = 'dac';
  await withGlobals(globals, () => outputSelect.dispatchEvent('change'));
  assert.equal(inputSelect.children[1].disabled, false);
  assert.equal(inputSelect.value, NO_AUDIO_INPUT_DEVICE_ID);
  assert.equal(document.getElementById('input-device-help').textContent, '');

  inputSelect.value = SYSTEM_AUDIO_INPUT_DEVICE_ID;
  await withGlobals(globals, async () => {
    await withMutedConsole('log', async () => {
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  const saved = harness.calls.find(call => call[0] === 'saveAudioPreferences')[1];
  assert.equal(saved.inputDeviceId, SYSTEM_AUDIO_INPUT_DEVICE_ID);
  assert.equal(saved.inputDeviceLabel, 'label:dialog.audioConfig.inputDevice.systemAudio');
  assert.equal(saved.outputDeviceId, 'dac');
});

test('desktop audio settings preserve a disconnected output and show a reidentified device', async () => {
  for (const [label, expectedId] of [['USB DAC', 'dac'], ['Disconnected DAC', 'old-dac']]) {
    const preferences = { outputDeviceId: 'old-dac', outputDeviceLabel: label };
    const { harness, document, globals } = await openSystemAudioDialog({ platform: 'darwin', preferences });
    const output = document.getElementById('output-device');
    assert.equal(output.value, expectedId);
    assert.equal(output.children.find(option => option.value === expectedId).textContent, label);
    await withGlobals(globals, async () => {
      await withMutedConsole('log', async () => {
        await document.getElementById('apply-button').dispatchEvent('click');
        await flushMicrotasks();
      });
    });
    const saved = harness.calls.find(call => call[0] === 'saveAudioPreferences')[1];
    assert.equal(saved.outputDeviceId, expectedId);
    assert.equal(saved.outputDeviceLabel, label);
  }
});

test('showAudioConfigDialog applies fallback labels and worklet updates without a callback', async () => {
  const messages = [];
  const harness = createAudioHarness({
    deviceResult: { success: true, devices: [] },
    window: {
      workletNode: {
        port: {
          postMessage: message => messages.push(message)
        }
      }
    }
  });
  const document = createFakeDocument();

  await withGlobals({
    window: harness.window,
    document,
    navigator: {},
    setTimeout: () => 1
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, {});
      document.getElementById('input-device').value = 'missing-input';
      document.getElementById('output-device').value = 'missing-output';
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });

  const saved = harness.calls.find(call => call[0] === 'saveAudioPreferences')[1];
  assert.equal(saved.inputDeviceLabel, '');
  assert.equal(saved.outputDeviceLabel, '');
  assert.deepEqual(messages, [{ type: 'updateAudioConfig', outputChannels: 2 }]);
});

test('showAudioConfigDialog selects every sample-rate and channel option correctly', async () => {
  const cases = [
    { sampleRate: 88200, outputChannels: 6 },
    { sampleRate: 176400, outputChannels: 2 },
    { sampleRate: 352800, outputChannels: 4 },
    { sampleRate: 384000, outputChannels: 8 },
    { sampleRate: 48000, outputChannels: 16 }
  ];

  for (const preferences of cases) {
    const harness = createAudioHarness();
    const document = createFakeDocument();
    await withGlobals({ window: harness.window, document, navigator: {} }, async () => {
      await withMutedConsole('log', async () => {
        await showAudioConfigDialog(true, preferences);
      });
      assert.equal(document.getElementById('sample-rate').value, String(preferences.sampleRate));
      assert.equal(document.getElementById('output-channels').value, String(preferences.outputChannels));
      await document.getElementById('cancel-button').dispatchEvent('click');
    });
  }

  const uiLessCleanup = createAudioHarness();
  const document = createFakeDocument();
  await withGlobals({
    window: uiLessCleanup.window,
    document,
    navigator: {},
    setTimeout: () => 1
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, { sampleRate: 96000, outputChannels: 2 });
    });
    uiLessCleanup.window.uiManager = null;
    await document.getElementById('apply-button').dispatchEvent('click');
    await flushMicrotasks();
  });
  assert.equal(uiLessCleanup.window.listenerCount('beforeunload'), 0);
});

test('showAudioConfigDialog handles missing defaults and dialog creation failures', async () => {
  const noUpdateTarget = createAudioHarness({
    deviceResult: {
      success: true,
      devices: [
        { deviceId: 'mic-only', kind: 'audioinput', label: 'Mic Only' },
        { deviceId: 'out-only', kind: 'audiooutput', label: 'Out Only' }
      ]
    }
  });
  await withGlobals({
    window: noUpdateTarget.window,
    document: createFakeDocument(),
    navigator: {},
    setTimeout: () => 1
  }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, null);
      await document.getElementById('apply-button').dispatchEvent('click');
      await flushMicrotasks();
    });
  });
  assert.equal(noUpdateTarget.calls.some(call => call[0] === 'saveAudioPreferences'), true);

  const onlyOutputDevice = createAudioHarness({
    deviceResult: {
      success: true,
      devices: [
        { deviceId: 'out-only', kind: 'audiooutput', label: 'Out Only' }
      ]
    }
  });
  const onlyOutputDocument = createFakeDocument();
  await withGlobals({ window: onlyOutputDevice.window, document: onlyOutputDocument, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, {});
    });
    assert.equal(onlyOutputDocument.getElementById('input-device').value, 'default');
    assert.equal(onlyOutputDocument.getElementById('output-device').value, 'out-only');
  });

  const onlyInputDevice = createAudioHarness({
    deviceResult: {
      success: true,
      devices: [
        { deviceId: 'mic-only', kind: 'audioinput', label: 'Mic Only' }
      ]
    }
  });
  const onlyInputDocument = createFakeDocument();
  await withGlobals({ window: onlyInputDevice.window, document: onlyInputDocument, navigator: {} }, async () => {
    await withMutedConsole('log', async () => {
      await showAudioConfigDialog(true, {});
    });
    assert.equal(onlyInputDocument.getElementById('input-device').value, 'mic-only');
    assert.equal(onlyInputDocument.getElementById('input-device').children[0].value, NO_AUDIO_INPUT_DEVICE_ID);
    assert.equal(onlyInputDocument.getElementById('output-device').value, 'default');
  });

  const failingDocument = createFakeDocument();
  failingDocument.body.appendChild = () => {
    throw new Error('append failed');
  };
  const failing = createAudioHarness();
  await withGlobals({ window: failing.window, document: failingDocument }, async () => {
    await withMutedConsole('log', async () => {
      await withMutedConsole('error', async () => {
        await showAudioConfigDialog(true, {});
      });
    });
  });
});
