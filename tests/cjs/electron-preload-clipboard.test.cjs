const assert = require('node:assert/strict');
const test = require('node:test');

const {
  loadFreshModule,
  withModuleLoadStub,
  withPatchedProperty
} = require('../helpers/cjs-module-utils.cjs');

function createPreloadHarness() {
  const exposed = {};
  const invocations = [];
  const sends = [];
  const listeners = new Map();
  const throwInvokeChannels = new Set();
  const rejectInvokeChannels = new Set();
  const electron = {
    webUtils: {
      getPathForFile(file) {
        return file?.trustedPath || '';
      }
    },
    contextBridge: {
      exposeInMainWorld(name, api) {
        exposed[name] = api;
      }
    },
    ipcRenderer: {
      invoke(channel, ...args) {
        invocations.push([channel, ...args]);
        if (throwInvokeChannels.has(channel)) {
          throw new Error(`invoke failed: ${channel}`);
        }
        if (rejectInvokeChannels.has(channel)) {
          return Promise.reject(new Error(`invoke rejected: ${channel}`));
        }
        return Promise.resolve({ channel, args });
      },
      on(channel, callback) {
        listeners.set(channel, callback);
      },
      removeListener(channel, callback) {
        if (listeners.get(channel) === callback) {
          listeners.delete(channel);
        }
      },
      send(channel, ...args) {
        sends.push([channel, ...args]);
      }
    }
  };
  return {
    electron,
    exposed,
    invocations,
    listeners,
    rejectInvokeChannels,
    sends,
    throwInvokeChannels
  };
}

function loadPreload(harness) {
  withModuleLoadStub({ electron: harness.electron }, () => {
    loadFreshModule('../../electron/preload.js');
  });
}

test('preload exposes named settings storage with string values and useful failure messages', () => {
  const harness = createPreloadHarness();
  const entries = new Map();
  harness.electron.ipcRenderer.sendSync = (channel, request) => {
    assert.equal(channel, 'settings-storage');
    if (request.operation === 'get') return { ok: true, value: entries.get(request.key) ?? null };
    if (request.operation === 'set') entries.set(request.key, request.value);
    else entries.delete(request.key);
    return { ok: true, value: null };
  };
  withPatchedProperty(process, 'argv', ['app', '--effetune-settings-name=My%20speakers'], () => loadPreload(harness));
  const api = harness.exposed.electronAPI;
  assert.equal(api.settingsName, 'My speakers');
  api.settingsStorage.setItem('hdr', true);
  assert.equal(api.settingsStorage.getItem('hdr'), 'true');
  api.settingsStorage.removeItem('hdr');
  assert.equal(api.settingsStorage.getItem('hdr'), null);
  harness.electron.ipcRenderer.sendSync = () => ({ ok: false });
  assert.throws(() => api.settingsStorage.setItem('hdr', true), /Settings could not be saved or loaded/);
});

test('preload sends only boolean desktop audio activity facts', () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const report = harness.exposed.electronAPI.reportDesktopAudioActivity;
  report({ processingActive: true, playbackActive: false });
  report({ processingActive: 'true', playbackActive: true });
  assert.deepEqual(harness.sends, [
    ['desktop-audio-activity', { processingActive: true, playbackActive: false }],
    ['desktop-audio-activity', { processingActive: false, playbackActive: true }]
  ]);
});

test('preload exposes independent network music and integrated remote client contracts', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const api = harness.exposed.electronAPI;
  const request = { playerId: 'uuid:player', action: 'play' };
  await api.networkMusicGetState({ loadSharingFolders: true });
  await api.networkMusicPlayerCommand(request);
  await api.remoteClient.saveConnection('uuid:player', 'http://192.168.1.5:8080/remote.html#token=abc');
  assert.deepEqual(harness.invocations, [
    ['network-music:GetState', { loadSharingFolders: true }],
    ['network-music:PlayerCommand', request],
    ['remote-client:save-connection', 'uuid:player', 'http://192.168.1.5:8080/remote.html#token=abc']
  ]);
  const received = [];
  const unsubscribe = api.onNetworkMusicState(state => received.push(state));
  const state = { players: [{ id: 'uuid:player' }] };
  harness.listeners.get('network-music:state')({}, state);
  assert.deepEqual(received, [state]);
  unsubscribe();
  assert.equal(harness.listeners.has('network-music:state'), false);
});

test('network music failures preserve safe error codes across serialized IPC responses', async () => {
  const harness = createPreloadHarness();
  harness.electron.ipcRenderer.invoke = async () => ({ networkMusicError: { code: 'sharingRequired', message: 'Select the music folder to share.' } });
  loadPreload(harness);
  await assert.rejects(harness.exposed.electronAPI.networkMusicPlaySelection({}), { code: 'sharingRequired', message: 'Select the music folder to share.' });
  await assert.rejects(harness.exposed.electronAPI.networkMusicPlayFiles({ filePaths: ['selected.flac'] }), { code: 'sharingRequired' });
});

test('preload grants only the native path resolved from a dropped File before returning it', () => {
  const harness = createPreloadHarness();
  const requests = [];
  let allowed = true;
  harness.electron.ipcRenderer.sendSync = (...args) => { requests.push(args); return allowed; };
  loadPreload(harness);
  const getPath = harness.exposed.electronAPI.getPathForFile;
  assert.equal(getPath({ trustedPath: '/selected/audio.wav', path: '/forged/secret' }), '/selected/audio.wav');
  assert.deepEqual(requests, [['grant-dropped-file', '/selected/audio.wav']]);
  assert.equal(getPath({ path: '/forged/secret' }), '');
  assert.equal(requests.length, 1);
  allowed = false;
  assert.throws(() => getPath({ trustedPath: '/selected/audio.wav' }), /Select it again/);
});

test('preload returns the Browser capture reservation synchronously', () => {
  const harness = createPreloadHarness();
  const syncCalls = [];
  let reservation = { ok: true, generation: 7 };
  harness.electron.ipcRenderer.sendSync = (...args) => {
    syncCalls.push(args);
    return reservation;
  };
  loadPreload(harness);
  const browser = harness.exposed.electronAPI.browser;

  assert.equal(browser.prepareCapture(), reservation);
  reservation = { ok: false };
  assert.equal(browser.prepareCapture(), reservation);
  assert.deepEqual(syncCalls, [
    ['browser:prepare-capture'],
    ['browser:prepare-capture']
  ]);
  assert.deepEqual(harness.invocations, []);
  assert.deepEqual(harness.sends, []);
});

test('preload reserves System Audio synchronously and forwards native capture commands', async () => {
  const harness = createPreloadHarness();
  const syncCalls = [];
  const reservation = { ok: false, error: 'unavailable' };
  harness.electron.ipcRenderer.sendSync = (...args) => {
    syncCalls.push(args);
    return reservation;
  };
  loadPreload(harness);
  const systemAudio = harness.exposed.electronAPI.systemAudio;

  assert.equal(Object.isFrozen(systemAudio), true);
  assert.deepEqual(Object.keys(systemAudio).sort(), [
    'captureStarted', 'captureStopped', 'nativeBegin', 'nativeEnd', 'nativeHold', 'prepareCapture'
  ]);
  assert.equal(systemAudio.prepareCapture(), reservation);
  assert.equal(systemAudio.captureStarted(), undefined);
  assert.equal(systemAudio.captureStopped(), undefined);
  assert.deepEqual(syncCalls, [
    ['system-audio:prepare-capture'], ['system-audio:capture-started'], ['system-audio:capture-stopped']
  ]);
  assert.deepEqual(harness.invocations, []);
  const nativeCalls = [
    ['nativeBegin', 'default', 'system-audio:native-begin'],
    ['nativeHold', 7, 'system-audio:native-hold'],
    ['nativeEnd', 7, 'system-audio:native-end']
  ];
  for (const [method, argument, channel] of nativeCalls) {
    assert.deepEqual(await systemAudio[method](argument), { channel, args: [argument] });
  }
  assert.deepEqual(harness.invocations, nativeCalls.map(([, argument, channel]) => [channel, argument]));
  assert.deepEqual(harness.sends, []);
});

test('preload forwards Browser commands and results through their dedicated IPC channels', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const browser = harness.exposed.electronAPI.browser;
  const presentation = {
    visible: true, zoomFactor: 1.5,
    bounds: { x: 0, y: 96, width: 1000, height: 600 }
  };
  const capture = { generation: 7, active: true };
  const settings = {
    bookmarks: [{ name: 'Music', url: 'https://example.test/music' }],
    startPage: 'https://example.test/'
  };
  const cases = [
    ['getState', [], 'browser:get-state'],
    ['navigate', ['https://example.test/music'], 'browser:navigate'],
    ['back', [], 'browser:back'],
    ['forward', [], 'browser:forward'],
    ['reload', [], 'browser:reload'],
    ['stop', [], 'browser:stop'],
    ['openExternal', [], 'browser:open-external'],
    ['setPresentation', [presentation], 'browser:set-presentation'],
    ['setCaptureState', [capture], 'browser:set-capture-state'],
    ['controlMedia', [{ action: 'pause', sourceId: 3 }], 'browser:control-media'],
    ['saveSettings', [settings], 'browser:save-settings'],
    ['clearSiteData', [], 'browser:clear-site-data']
  ];

  assert.equal(Object.isFrozen(browser), true);
  assert.deepEqual(Object.keys(browser).sort(), [
    'prepareCapture', ...cases.map(([method]) => method), 'onState', 'onFocusAddress', 'onCommand', 'onMidi', 'onMedia'
  ].sort());
  for (const [method, args, channel] of cases) {
    assert.deepEqual(await browser[method](...args), { channel, args }, method);
  }
  assert.deepEqual(harness.invocations, cases.map(([, args, channel]) => [channel, ...args]));

  harness.rejectInvokeChannels.add('browser:save-settings');
  await assert.rejects(browser.saveSettings(settings), /invoke rejected: browser:save-settings/);
});

test('Browser subscriptions hide IPC events and unsubscribe independently', () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const browser = harness.exposed.electronAPI.browser;
  const states = [];
  const focusRequests = [];
  const commands = [];
  const media = [];
  const unsubscribeCommand = browser.onCommand((...args) => commands.push(args));
  const unsubscribeState = browser.onState((...args) => states.push(args));
  const unsubscribeFocus = browser.onFocusAddress((...args) => focusRequests.push(args));
  const unsubscribeMedia = browser.onMedia((...args) => media.push(args));
  const event = { sender: { privileged: true } };
  const state = { url: 'https://example.test/', captureActive: true, captureGeneration: 7 };
  harness.listeners.get('browser:command')(event, { action: 'reload' }, 'private-extra-argument');
  assert.deepEqual(commands, [[{ action: 'reload' }]]);
  unsubscribeCommand();
  assert.equal(harness.listeners.has('browser:command'), false);

  harness.listeners.get('browser:state')(event, state, 'private-extra-argument');
  harness.listeners.get('browser:focus-address')(event);
  assert.deepEqual(states, [[state]]);
  assert.deepEqual(focusRequests, [[undefined]]);
  const nowPlaying = { title: 'Song', playing: true };
  harness.listeners.get('browser:media')(event, nowPlaying, 'private-extra-argument');
  assert.deepEqual(media, [[nowPlaying]]);
  unsubscribeMedia();
  assert.equal(harness.listeners.has('browser:media'), false);

  unsubscribeState();
  unsubscribeState();
  assert.equal(harness.listeners.has('browser:state'), false);
  assert.equal(harness.listeners.has('browser:focus-address'), true);
  harness.listeners.get('browser:focus-address')(event);
  assert.equal(focusRequests.length, 2);
  unsubscribeFocus();
  const residentPortChannels = ['sfz-library-v1:range-port', 'airplay-v1:port', 'network-output-v1:port', 'audio-engine:ports', 'plugin-host-v1:offline-ports'];
  assert.deepEqual([...harness.listeners.keys()], residentPortChannels);

  assert.throws(() => browser.onState(null), TypeError);
  assert.throws(() => browser.onFocusAddress(null), TypeError);
  assert.deepEqual([...harness.listeners.keys()], residentPortChannels);
});

test('SFZ library preload forwards file and folder selection modes', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  for (const mode of ['files', 'folder']) {
    await harness.exposed.electronAPI.sfzLibraryV1.select({ mode });
    assert.deepEqual(harness.invocations.at(-1), ['sfz-library-v1:select', { mode }]);
  }
});

test('preload exposes electronAPI invoke and send wrappers', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const api = harness.exposed.electronAPI;

  assert.deepEqual(Object.keys(harness.exposed), ['electronAPI']);
  assert.equal(api.platform, process.platform);
  assert.equal(api.isMsix, process.windowsStore === true);
  assert.equal(Object.hasOwn(api, 'ipcRenderer'), false);
  assert.equal(Object.hasOwn(api, 'openDocumentation'), false);
  assert.equal(Object.hasOwn(api, 'getApplicationMenu'), false);
  assert.equal(Object.hasOwn(api, 'onAudioFilesDropped'), false);

  const pipelineState = { pipelineA: [{ name: 'Volume' }], pipelineB: null, currentPipeline: 'A' };
  const invokeCases = [
    ['showSaveDialog', ['save-options'], ['show-save-dialog', 'save-options']],
    ['showOpenDialog', ['open-options'], ['show-open-dialog', 'open-options']],
    ['openPlaybackSelection', [], ['open-playback-selection']],
    ['prepareLocalPlaybackSource', ['song.m4a'], ['prepare-local-playback-source', 'song.m4a']],
    ['saveFile', ['a.txt', 'content'], ['save-file', 'a.txt', 'content']],
    ['readFile', ['a.txt'], ['read-file', 'a.txt']],
    ['readFileBytes', ['a.wav'], ['read-file-bytes', 'a.wav']],
    ['beginAtomicFileWrite', ['a.txt'], ['begin-atomic-file-write', 'a.txt']],
    ['writeAtomicFileChunk', ['token', 'part'], ['write-atomic-file-chunk', 'token', 'part']],
    ['commitAtomicFileWrite', ['token'], ['commit-atomic-file-write', 'token']],
    ['abortAtomicFileWrite', ['token'], ['abort-atomic-file-write', 'token']],
    ['readClipboardText', [], ['read-clipboard-text']],
    ['writeClipboardText', ['pipeline'], ['write-clipboard-text', 'pipeline']],
    ['writeClipboardImage', [new Uint8Array([137, 80, 78, 71])], ['write-clipboard-image', new Uint8Array([137, 80, 78, 71])]],
    ['openExternalUrl', ['https://example.test'], ['open-external-url', 'https://example.test']],
    ['openExternal', ['https://example.test'], ['open-external-url', 'https://example.test']],
    ['getAudioDevices', [], ['get-audio-devices']],
    ['saveAudioPreferences', [{ sampleRate: 48000 }], ['save-audio-preferences', { sampleRate: 48000 }]],
    ['loadAudioPreferences', [], ['load-audio-preferences']],
    ['getWindowVisibility', [], ['get-window-visibility']],
    ['getBackgroundProcessingStatus', [], ['get-background-processing-status']],
    ['getAppVersion', [], ['get-app-version']],
    ['getCommandLinePresetFile', [], ['get-command-line-preset-file']],
    ['reloadWindow', [], ['reload-window']],
    ['relaunchApp', [], ['relaunch-app']],
    ['armRendererWatchdog', ['reset'], ['renderer-watchdog-arm', 'reset']],
    ['disarmRendererWatchdog', ['done'], ['renderer-watchdog-disarm', 'done']],
    ['requestMicrophoneAccess', [], ['request-microphone-access']],
    ['clearMicrophonePermission', [], ['clear-microphone-permission']],
    ['updateApplicationMenu', [{ file: {} }], ['update-application-menu', { file: {} }]],
    ['updateTrayMenu', [{ open: {} }], ['update-tray-menu', { open: {} }]],
    ['loadPresetFromTray', ['Preset'], ['load-preset-from-tray', 'Preset']],
    ['getUserPresetsForTray', [], ['get-user-presets-for-tray']],
    ['hideApplicationMenu', [], ['hide-application-menu']],
    ['restoreDefaultMenu', [], ['restore-default-menu']],
    ['navigateToMain', [], ['navigate-to-main']],
    [
      'openFrequencyResponseMeasurement',
      [pipelineState],
      ['open-frequency-response-measurement', pipelineState, undefined]
    ],
    [
      'openFrequencyResponseMeasurement',
      [pipelineState, 'room-tuning'],
      ['open-frequency-response-measurement', pipelineState, 'room-tuning']
    ],
    ['getPath', ['userData'], ['getPath', 'userData']],
    ['joinPaths', ['base', 'child', 'leaf'], ['joinPaths', 'base', 'child', 'leaf']],
    ['fileExists', ['file'], ['fileExists', 'file']],
    ['savePipelineStateToFile', [[{ name: 'Volume' }]], ['save-pipeline-state-to-file', [{ name: 'Volume' }]]],
    ['signalReadyForUpdates', [], ['renderer-ready-for-updates']],
    ['signalReadyForMusicFiles', [], ['renderer-ready-for-music-files']],
    ['getUpdateInfo', [], ['get-update-info']],
    ['forceCheckForUpdates', [], ['force-check-for-updates']],
    ['downloadUpdate', [], ['download-update']],
    ['loadConfig', [], ['load-config']],
    ['saveConfig', [{ language: 'ja' }], ['save-config', { language: 'ja' }]],
    ['setMiniPlayerMode', [{ enabled: true }], ['set-mini-player-mode', { enabled: true }]],
    ['setAlwaysOnTop', [true], ['set-always-on-top', true]]
  ];

  for (const [method, args, expectedInvocation] of invokeCases) {
    const result = await api[method](...args);
    assert.deepEqual(result, {
      channel: expectedInvocation[0],
      args: expectedInvocation.slice(1)
    });
  }

  assert.deepEqual(await api.reloadWindow(pipelineState), {
    channel: 'reload-window',
    args: [pipelineState]
  });

  const favoriteRequest = { limit: 25, cursor: { position: 1024, itemKey: 7 } };
  assert.deepEqual(await api.libraryCatalogV1.getFavoriteTrackUids(favoriteRequest), {
    channel: 'library-catalog-v1:get-favorite-track-uids',
    args: [favoriteRequest]
  });

  assert.deepEqual(await api.readFileBytes('sized.wav', 123), {
    channel: 'read-file-bytes',
    args: ['sized.wav', 123]
  });
  for (const invalid of [null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => api.readFileBytes('invalid.wav', invalid),
      error => error?.code === 'ERR_INVALID_EXPECTED_BYTE_LENGTH'
    );
  }

  api.rendererPing();
  api.sendPipelineStateForClose({ plugins: [] });
  api.signalReadyForPresentation();

  assert.deepEqual(harness.sends.slice(0, 3), [
    ['renderer-ping'],
    ['pipeline-state-for-close', { plugins: [] }],
    ['renderer-ready-for-presentation']
  ]);
});

test('preload exposes MSIX identity as a plain boolean without IPC', () => {
  const harness = createPreloadHarness();
  withPatchedProperty(process, 'windowsStore', true, () => loadPreload(harness));
  assert.equal(harness.exposed.electronAPI.isMsix, true);
  assert.deepEqual(harness.invocations, []);
});

test('preload keeps OpenHome settings under the versioned host API', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const config = {
    language: 'ja',
    openHomeRemoteControl: false,
    openHomeDeviceId: 'renderer-controlled-id',
    openHomeFriendlyName: 'renderer-controlled-name',
    upnpAvRemoteControl: true,
    upnpAvDeviceId: 'renderer-controlled-upnp-id',
    airPlayReceiver: true,
    networkOutput: { enabled: true, localTrimMs: 0, targets: [] },
    remoteControlEnabled: true,
    remoteControlToken: 'renderer-controlled-token'
  };

  await harness.exposed.electronAPI.saveConfig(config);

  assert.deepEqual(harness.invocations.at(-1), ['save-config', { language: 'ja' }]);
  assert.deepEqual(config, {
    language: 'ja',
    openHomeRemoteControl: false,
    openHomeDeviceId: 'renderer-controlled-id',
    openHomeFriendlyName: 'renderer-controlled-name',
    upnpAvRemoteControl: true,
    upnpAvDeviceId: 'renderer-controlled-upnp-id',
    airPlayReceiver: true,
    networkOutput: { enabled: true, localTrimMs: 0, targets: [] },
    remoteControlEnabled: true,
    remoteControlToken: 'renderer-controlled-token'
  });
});

test('preload derives dropped playlist paths in the isolated world before requesting a grant', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);

  const result = await harness.exposed.electronAPI.libraryCatalogV1.grantDroppedPlaylistImport({
    name: 'Daily.m3u8',
    trustedPath: 'D:\\Playlists\\Daily.m3u8'
  });

  assert.deepEqual(result, {
    channel: 'library-catalog-v1:grant-dropped-playlist-import',
    args: [{ path: 'D:\\Playlists\\Daily.m3u8' }]
  });
});

test('preload rejects oversized IR library writes before invoking the main process', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const library = harness.exposed.electronAPI.irLibraryV1;
  const analysisName = 'aaaaaaaaaaaaaaaaaaaaaaaa.analysis';

  await library.writeAtomic({ name: analysisName, bytes: new Uint8Array([1]) });
  const invocationsBeforeOversizedWrites = harness.invocations.length;
  assert.throws(
    () => library.writeAtomic({ name: analysisName, bytes: new Uint8Array(4 * 1024 * 1024 + 1) }),
    error => error?.code === 'ERR_IR_LIBRARY_DATA_TOO_LARGE'
  );
  assert.throws(
    () => library.writeCacheAtomic({ name: 'index.json', bytes: new Uint8Array(4 * 1024 * 1024 + 1) }),
    error => error?.code === 'ERR_IR_LIBRARY_DATA_TOO_LARGE'
  );
  assert.equal(harness.invocations.length, invocationsBeforeOversizedWrites);
});

test('preload exposes only the versioned OpenHome control bridge', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const bridge = harness.exposed.electronAPI.openHomeV1;

  assert.equal(bridge.apiVersion, 1);
  await bridge.getStatus();
  await bridge.setEnabled(true);
  await bridge.setUpnpAvEnabled(true);
  await bridge.setFriendlyName('EffeTune Living Room');
  await bridge.rendererReady();
  await bridge.rendererUnavailable();
  await bridge.respond({ requestId: 'a1', ok: true, result: {} });
  await bridge.resetComplete({ resetId: 'reset-1', ok: true });
  await bridge.publishState({ transportState: 'Stopped' });
  assert.deepEqual(harness.invocations.slice(-9), [
    ['openhome-v1:get-status', {}],
    ['openhome-v1:set-enabled', { enabled: true }],
    ['openhome-v1:set-upnp-av-enabled', { enabled: true }],
    ['openhome-v1:set-friendly-name', { friendlyName: 'EffeTune Living Room' }],
    ['openhome-v1:renderer-ready', {}],
    ['openhome-v1:renderer-unavailable', {}],
    ['openhome-v1:response', { requestId: 'a1', ok: true, result: {} }],
    ['openhome-v1:reset-ack', { resetId: 'reset-1', ok: true }],
    ['openhome-v1:state', { transportState: 'Stopped' }]
  ]);
  assert.throws(() => bridge.setEnabled('yes'), TypeError);
  assert.throws(() => bridge.setUpnpAvEnabled('yes'), TypeError);
  assert.throws(() => bridge.setFriendlyName(false), TypeError);

  const actions = [];
  const remove = bridge.onAction(action => actions.push(action));
  harness.listeners.get('openhome-v1:action')({}, { requestId: 'a2' });
  assert.deepEqual(actions, [{ requestId: 'a2' }]);
  remove();
  assert.equal(harness.listeners.has('openhome-v1:action'), false);

  const cancellations = [];
  const removeCancel = bridge.onCancel(cancel => cancellations.push(cancel));
  harness.listeners.get('openhome-v1:cancel')({}, { requestId: 'a2' });
  assert.deepEqual(cancellations, [{ requestId: 'a2' }]);
  removeCancel();
  assert.equal(harness.listeners.has('openhome-v1:cancel'), false);

  const resets = [];
  const removeReset = bridge.onReset(reset => resets.push(reset));
  harness.listeners.get('openhome-v1:reset')({}, { resetId: 'reset-2' });
  assert.deepEqual(resets, [{ resetId: 'reset-2' }]);
  removeReset();
  assert.equal(harness.listeners.has('openhome-v1:reset'), false);
  assert.equal(Object.hasOwn(bridge, 'invoke'), false);
  assert.equal(Object.hasOwn(bridge, 'send'), false);
});

test('preload exposes the bounded AirPlay control bridge', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const bridge = harness.exposed.electronAPI.airPlayV1;
  await bridge.getStatus();
  await bridge.setEnabled(true);
  await bridge.rendererReady();
  await bridge.rendererUnavailable();
  await bridge.stopSession();
  assert.deepEqual(harness.invocations, [
    ['airplay-v1:get-status', {}],
    ['airplay-v1:set-enabled', { enabled: true }],
    ['airplay-v1:renderer-ready', {}],
    ['airplay-v1:renderer-unavailable', {}],
    ['airplay-v1:stop-session', {}]
  ]);
  assert.throws(() => bridge.setEnabled('yes'), TypeError);
});

test('preload transfers only a single AirPlay port to the renderer without exposing IPC events', () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const messages = [];
  const port = {};
  withPatchedProperty(globalThis, 'window', { postMessage: (...args) => messages.push(args) }, () => {
    harness.listeners.get('airplay-v1:port')({ ports: [] });
    harness.listeners.get('airplay-v1:port')({ ports: [port, {}] });
    harness.listeners.get('airplay-v1:port')({ ports: [port], sender: 'private' });
  });
  assert.deepEqual(messages, [[{ type: 'effetune-airplay-v1-port' }, '*', [port]]]);
});

test('preload exposes the bounded Network Output bridge', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const bridge = harness.exposed.electronAPI.networkOutputV1;
  await bridge.getStatus();
  await bridge.setPickerOpen(true);
  await bridge.setTargetEnabled('speaker', true);
  await bridge.setConfiguration({ enabled: true });
  await bridge.rendererReady();
  await bridge.rendererUnavailable();
  await bridge.resync();
  assert.deepEqual(harness.invocations, [
    ['network-output-v1:get-status', {}],
    ['network-output-v1:set-picker-open', true],
    ['network-output-v1:set-target-enabled', 'speaker', true],
    ['network-output-v1:set-configuration', { enabled: true }],
    ['network-output-v1:renderer-ready', {}],
    ['network-output-v1:renderer-unavailable', {}],
    ['network-output-v1:resync', {}]
  ]);
  assert.throws(() => bridge.setConfiguration(true), TypeError);
  assert.throws(() => bridge.setConfiguration([]), TypeError);
  assert.throws(() => bridge.onStatus(null), TypeError);
  assert.equal(harness.invocations.length, 7);
});

test('preload transfers only a single Network Output port to the renderer without exposing IPC events', () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const messages = [];
  const port = {};
  withPatchedProperty(globalThis, 'window', { postMessage: (...args) => messages.push(args) }, () => {
    harness.listeners.get('network-output-v1:port')({ ports: [] });
    harness.listeners.get('network-output-v1:port')({ ports: [port, {}] });
    harness.listeners.get('network-output-v1:port')({ ports: [port], sender: 'private' });
  });
  assert.deepEqual(messages, [[{ type: 'effetune-network-output-v1-port' }, '*', [port]]]);
});

test('preload exposes the versioned remote control bridge', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const bridge = harness.exposed.electronAPI.remoteV1;

  assert.equal(bridge.apiVersion, 1);
  await bridge.rendererReady();
  await bridge.rendererUnavailable();
  await bridge.respond({ requestId: 'r1', ok: true });
  await bridge.publishState({ epoch: 'abcd0123', pipeline: [] });
  await bridge.notifyPresets();
  await bridge.notifyIrs();
  await bridge.openPanel();
  await bridge.getStatus();
  assert.deepEqual(harness.invocations.slice(-8), [
    ['remote-v1:renderer-ready', {}],
    ['remote-v1:renderer-unavailable', {}],
    ['remote-v1:response', { requestId: 'r1', ok: true }],
    ['remote-v1:state', { epoch: 'abcd0123', pipeline: [] }],
    ['remote-v1:presets-changed', {}],
    ['remote-v1:irs-changed', {}],
    ['remote-v1:open-panel', {}],
    ['remote-v1:get-status', {}]
  ]);

  const requests = [];
  const removeRequest = bridge.onRequest(request => requests.push(request));
  harness.listeners.get('remote-v1:request')({}, { requestId: 'r2', message: { op: 'hello' } });
  assert.deepEqual(requests, [{ requestId: 'r2', message: { op: 'hello' } }]);
  removeRequest();
  assert.equal(harness.listeners.has('remote-v1:request'), false);

  const statuses = [];
  const removeStatus = bridge.onStatus(status => statuses.push(status));
  harness.listeners.get('remote-v1:status')({}, { enabled: true });
  assert.deepEqual(statuses, [{ enabled: true }]);
  removeStatus();
  assert.equal(harness.listeners.has('remote-v1:status'), false);

  let opened = false;
  const removeOpen = bridge.onOpenPanel(() => { opened = true; });
  harness.listeners.get('remote-v1:open-panel')({});
  assert.equal(opened, true);
  removeOpen();
  assert.equal(harness.listeners.has('remote-v1:open-panel'), false);

  const settings = bridge.settings;
  await settings.getStatus();
  await settings.setEnabled(true);
  await settings.regenerateToken();
  await settings.copyLink(1);
  await settings.join('http://192.168.0.5:47300/?t=abcd');
  assert.deepEqual(harness.invocations.slice(-5), [
    ['remote-panel-v1:get-status'],
    ['remote-panel-v1:set-enabled', true],
    ['remote-panel-v1:regenerate-token'],
    ['remote-panel-v1:copy-link', 1],
    ['remote-panel-v1:join', 'http://192.168.0.5:47300/?t=abcd']
  ]);
  const panelStatuses = [];
  const removePanelStatus = settings.onStatus(status => panelStatuses.push(status));
  harness.listeners.get('remote-panel-v1:status')({}, { running: true, addresses: [] });
  assert.deepEqual(panelStatuses, [{ running: true, addresses: [] }]);
  removePanelStatus();
  assert.equal(harness.listeners.has('remote-panel-v1:status'), false);
  assert.equal(Object.isFrozen(settings), true);
  assert.equal(Object.hasOwn(bridge, 'invoke'), false);
  assert.equal(Object.hasOwn(bridge, 'send'), false);
});

test('preload forwards only the safe oversized-index read code', async () => {
  const harness = createPreloadHarness();
  const invoke = harness.electron.ipcRenderer.invoke.bind(harness.electron.ipcRenderer);
  let response = { ok: false, code: 'ir-library-index-too-large' };
  harness.electron.ipcRenderer.invoke = (channel, ...args) => invoke(channel, ...args).then(() => response);
  loadPreload(harness);
  const library = harness.exposed.electronAPI.irLibraryV1;

  assert.deepEqual(await library.read({ name: 'index.json' }), {
    ok: false,
    code: 'ir-library-index-too-large'
  });

  response = { ok: false, code: 'C:\\private\\raw-error' };
  assert.deepEqual(await library.read({ name: 'index.json' }), { ok: false, code: 'storage-failed' });
});

test('every IR storage operation validates its namespace before crossing the preload bridge', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const library = harness.exposed.electronAPI.irLibraryV1;
  const operations = [
    ['read', 'read'], ['exists', 'exists'], ['writeAtomic', 'write-atomic'],
    ['remove', 'remove'], ['list', 'list'], ['cleanupTemporary', 'cleanup-temporary'],
    ['readCache', 'cache-read'], ['writeCacheAtomic', 'cache-write-atomic'],
    ['removeCache', 'cache-remove'], ['listCache', 'cache-list']
  ];
  for (const [method] of operations) {
    assert.throws(() => library[method]({ namespace: '../private', name: 'index.json', bytes: new Uint8Array(0) }),
      /Invalid audio library namespace/);
  }
  assert.deepEqual(harness.invocations, []);
  for (const namespace of ['ir-library', 'sfz-library']) {
    for (const [method, channel] of operations) {
      const request = { namespace, name: 'index.json', bytes: Uint8Array.of(123, 125) };
      await library[method](request);
      assert.deepEqual(harness.invocations.at(-1), [`ir-library-v1:${channel}`, request]);
    }
  }
});

test('measurement backup requests preserve their payloads and propagate storage failures', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const api = harness.exposed.electronAPI.measurementBackupV1;
  for (const method of ['write', 'remove', 'list']) {
    const request = { id: 'measurement-1', json: '{}' };
    await api[method](request);
    assert.deepEqual(harness.invocations.at(-1), [`measurement-backup-v1:${method}`, request]);
    harness.rejectInvokeChannels.add(`measurement-backup-v1:${method}`);
    await assert.rejects(api[method](request), /invoke rejected/);
  }
});

test('preload exposes catalog recovery independently from the catalog API', async () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const recovery = harness.exposed.electronAPI.libraryRecoveryV1;
  const states = [];

  assert.equal(recovery.apiVersion, 1);
  assert.deepEqual(await recovery.getState(), {
    channel: 'library-recovery-v1:get-state',
    args: [{}]
  });
  assert.deepEqual(await recovery.initialize(), {
    channel: 'library-recovery-v1:initialize',
    args: [{}]
  });
  assert.deepEqual(await recovery.resetCatalog({ confirmed: true }), {
    channel: 'library-recovery-v1:reset-catalog',
    args: [{ confirmed: true }]
  });
  const unsubscribe = recovery.onStateChange(state => states.push(state));
  harness.listeners.get('library-recovery-v1:state')({}, {
    apiVersion: 1,
    status: 'unavailable',
    available: false,
    canReset: true,
    message: 'Unavailable'
  });
  assert.equal(states[0].status, 'unavailable');
  unsubscribe();
  assert.equal(harness.listeners.has('library-recovery-v1:state'), false);
});

test('preload exposes listener registration wrappers', () => {
  const harness = createPreloadHarness();
  loadPreload(harness);
  const api = harness.exposed.electronAPI;
  const calls = [];

  const noArgListeners = [
    ['onExportPreset', 'export-preset'],
    ['onImportPreset', 'import-preset'],
    ['onOpenMusicFile', 'open-music-file'],
    ['onProcessAudioFiles', 'process-audio-files'],
    ['onSavePreset', 'save-preset'],
    ['onSavePresetAs', 'save-preset-as'],
    ['onConfigAudio', 'config-audio'],
    ['onConfigApp', 'config-app'],
    ['onBackupRestore', 'backup-restore'],
    ['onShowDiagnostics', 'show-diagnostics'],
    ['onSystemResume', 'system-resume'],
    ['onOpenFrequencyResponseMeasurement', 'open-frequency-response-measurement'],
    ['onReloadWithPipelineState', 'reload-with-pipeline-state'],
    ['onRequestPipelineStateForClose', 'request-pipeline-state-for-close']
  ];
  for (const [method, channel] of noArgListeners) {
    const unsubscribe = api[method](() => calls.push([method]));
    assert.equal(typeof unsubscribe, 'function');
    harness.listeners.get(channel)({});
  }

  const unsubscribeOpenPreset = api.onOpenPresetFile(filePath => calls.push(['onOpenPresetFile', filePath]));
  assert.equal(typeof unsubscribeOpenPreset, 'function');
  harness.listeners.get('open-preset-file')({}, 'preset.effetune_preset');
  api.onOpenMusicFiles(filePaths => calls.push(['onOpenMusicFiles', filePaths]));
  harness.listeners.get('open-music-files')({}, ['song.wav']);
  api.onLoadUserPreset(name => calls.push(['onLoadUserPreset', name]));
  harness.listeners.get('load-user-preset')({}, 'Preset');
  api.onShowAboutDialog(data => calls.push(['onShowAboutDialog', data]));
  harness.listeners.get('show-about-dialog')({}, { version: '1.0.0' });
  api.onWindowVisibilityChanged(data => calls.push(['onWindowVisibilityChanged', data]));
  harness.listeners.get('window-visibility-changed')({}, { hidden: true });
  api.onRequestTrayMenuUpdate(() => calls.push(['onRequestTrayMenuUpdate']));
  harness.listeners.get('request-tray-menu-update')({});
  api.onStartDoubleBlindTest(() => calls.push(['onStartDoubleBlindTest']));
  harness.listeners.get('start-double-blind-test')({});
  api.onOpenEffectPipelineView(() => calls.push(['onOpenEffectPipelineView']));
  harness.listeners.get('open-effect-pipeline-view')({});
  api.onOpenLibraryView(() => calls.push(['onOpenLibraryView']));
  harness.listeners.get('open-library-view')({});
  const unsubscribePipelineAnalyzer = api.onSetPipelineAnalyzerOpen(open => {
    calls.push(['onSetPipelineAnalyzerOpen', open]);
  });
  harness.listeners.get('set-pipeline-analyzer-open')({}, true);
  harness.listeners.get('set-pipeline-analyzer-open')({}, 'not-a-boolean');
  api.onExitMiniPlayer(() => calls.push(['onExitMiniPlayer']));
  harness.listeners.get('exit-mini-player')({});
  api.onToggleMiniPlayer(() => calls.push(['onToggleMiniPlayer']));
  harness.listeners.get('toggle-mini-player')({});
  api.onAddMusicFolder(() => calls.push(['onAddMusicFolder']));
  harness.listeners.get('add-music-folder')({});
  api.onRescanLibrary(() => calls.push(['onRescanLibrary']));
  harness.listeners.get('rescan-library')({});
  api.onUpdateAvailable(updateInfo => calls.push(['onUpdateAvailable', updateInfo]));
  harness.listeners.get('update-available')({}, { version: '2.0.0' });
  api.onLoadPresetFromTray(presetName => calls.push(['onLoadPresetFromTray', presetName]));
  harness.listeners.get('load-preset-from-tray')({}, 'Tray Preset');
  api.libraryCatalogV1.onFolderRemovalEvent(event => calls.push(['onFolderRemovalEvent', event]));
  harness.listeners.get('library-catalog-v1:folder-removal-event')({}, {
    folderId: 'folder-one', phase: 'removing', deleted: 3, total: 10
  });
  api.onIPC('request-tray-menu-update', (...args) => calls.push(['onIPC', args]));
  harness.listeners.get('request-tray-menu-update')({}, 'a', 'b');
  api.onIPC('open-visualizer-view', () => calls.push(['onVisualizerView']));
  harness.listeners.get('open-visualizer-view')({});
  api.onIPC('start-onboarding-tour', () => calls.push(['onStartOnboardingTour']));
  harness.listeners.get('start-onboarding-tour')({});
  assert.throws(
    () => api.onIPC('custom-channel', () => {}),
    /not allowed/
  );
  unsubscribeOpenPreset();
  assert.equal(harness.listeners.has('open-preset-file'), false);
  unsubscribePipelineAnalyzer();
  assert.equal(harness.listeners.has('set-pipeline-analyzer-open'), false);

  assert.deepEqual(calls, [
    ['onExportPreset'],
    ['onImportPreset'],
    ['onOpenMusicFile'],
    ['onProcessAudioFiles'],
    ['onSavePreset'],
    ['onSavePresetAs'],
    ['onConfigAudio'],
    ['onConfigApp'],
    ['onBackupRestore'],
    ['onShowDiagnostics'],
    ['onSystemResume'],
    ['onOpenFrequencyResponseMeasurement'],
    ['onReloadWithPipelineState'],
    ['onRequestPipelineStateForClose'],
    ['onOpenPresetFile', 'preset.effetune_preset'],
    ['onOpenMusicFiles', ['song.wav']],
    ['onLoadUserPreset', 'Preset'],
    ['onShowAboutDialog', { version: '1.0.0' }],
    ['onWindowVisibilityChanged', { hidden: true }],
    ['onRequestTrayMenuUpdate'],
    ['onStartDoubleBlindTest'],
    ['onOpenEffectPipelineView'],
    ['onOpenLibraryView'],
    ['onSetPipelineAnalyzerOpen', true],
    ['onSetPipelineAnalyzerOpen', false],
    ['onExitMiniPlayer'],
    ['onToggleMiniPlayer'],
    ['onAddMusicFolder'],
    ['onRescanLibrary'],
    ['onUpdateAvailable', { version: '2.0.0' }],
    ['onLoadPresetFromTray', 'Tray Preset'],
    ['onFolderRemovalEvent', {
      folderId: 'folder-one', phase: 'removing', deleted: 3, total: 10
    }],
    ['onIPC', ['a', 'b']],
    ['onVisualizerView'],
    ['onStartOnboardingTour']
  ]);
});
