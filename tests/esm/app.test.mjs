import assert from 'node:assert/strict';
import { File as NodeFile } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';
import { zip } from '../helpers/archive-fixtures.mjs';
import * as appBootstrap from '../../js/app-bootstrap.js';
import * as rendererStartup from '../../js/startup.js';
import { resetWebAppConfigRuntimeForTests } from '../../js/electron/webSettingsStorage.js';
import { createUpdateNotification } from '../../js/update-notification.js';
import { expandArchivePlaybackSelection } from '../../js/ui/audio-player/archive-playback-selection.js';
import { encodePipelineState } from '../../js/utils/pipeline-state-codec.js';
import { UIManager } from '../../js/ui-manager.js';
import { takeFeatureContext } from '../../features/measurement/return-to-effetune.js';

let appModulePromise = null;

class FakeFile {
  constructor(parts, name, options = {}) {
    this.parts = parts;
    this.name = name;
    this.type = options.type || '';
  }
}

function createElement(document, tagName) {
  const element = {
    tagName: tagName.toUpperCase(),
    id: '',
    className: '',
    get classList() {
      return this.className.split(/\s+/).filter(Boolean);
    },
    textContent: '',
    parentNode: null,
    nextSibling: null,
    children: [],
    listeners: new Map(),
    attributes: new Map(),
    style: {},
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    },
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      if (child.rel === 'stylesheet') {
        queueMicrotask(() => {
          for (const listener of child.listeners.get('load') || []) listener();
        });
      }
      if (child.id) document.elementsById.set(child.id, child);
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter(candidate => candidate !== child);
      child.parentNode = null;
      return child;
    },
    insertBefore(child, before) {
      child.parentNode = this;
      const index = this.children.indexOf(before);
      if (index === -1) this.children.push(child);
      else this.children.splice(index, 0, child);
      if (child.id) document.elementsById.set(child.id, child);
      return child;
    },
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    },
    click() {
      for (const listener of this.listeners.get('click') || []) listener({ preventDefault() {} });
    }
  };
  return element;
}

function createDocument(options = {}) {
  const document = {
    elementsById: new Map(),
    listeners: new Map(),
    hidden: options.hidden ?? false,
    head: null,
    body: null,
    createElement(tagName) {
      return createElement(document, tagName);
    },
    getElementById(id) {
      return document.elementsById.get(id) || null;
    },
    querySelector(selector) {
      if (selector === '.whats-this') return document.whatsThis || null;
      if (selector === '.update-notification') return document.updateNotification || null;
      return null;
    },
    addEventListener(type, listener) {
      if (!document.listeners.has(type)) document.listeners.set(type, []);
      document.listeners.get(type).push(listener);
    },
    dispatch(type, event = {}) {
      for (const listener of document.listeners.get(type) || []) {
        listener(event);
      }
    }
  };
  document.head = createElement(document, 'head');
  document.body = createElement(document, 'body');
  const version = createElement(document, 'span');
  version.id = 'app-version';
  document.elementsById.set('app-version', version);
  const whatsThis = createElement(document, 'a');
  whatsThis.className = 'whats-this';
  whatsThis.parentNode = document.body;
  document.body.children.push(whatsThis);
  document.whatsThis = whatsThis;
  return document;
}

async function withAppModule(options = {}, callback) {
  const calls = [];
  const timers = [];
  const rafs = [];
  const sessionValues = new Map(Object.entries(options.sessionStorage ?? {}));
  const document = createDocument(options.document ?? {});
  const mediaDevices = {
    async enumerateDevices() {
      calls.push(['enumerateDevices']);
      if (options.enumerateDevices) return options.enumerateDevices(calls);
      if (options.enumerateReject) throw new Error('enumerate failed');
      return options.devices ?? [];
    },
    addEventListener(type, listener) {
      calls.push(['mediaDevices.addEventListener', type]);
      mediaDevices.listener = listener;
    }
  };
  const electronAPI = {
    onIPC(channel, listener) {
      calls.push(['electronAPI.onIPC', channel]);
      electronAPI.listeners.set(channel, listener);
    },
    listeners: new Map(),
    ...(options.electronAPI ?? {})
  };
  const windowObject = {
    __EFFECTUNE_DISABLE_APP_AUTO_START__: true,
    ...(options.pointerEventSupported ? { PointerEvent: class PointerEvent {} } : {}),
    listeners: new Map(),
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    },
    dispatch(type, event = {}) {
      for (const listener of this.listeners.get(type) || []) listener(event);
    },
    electronAPI: options.electronApiDuringImport,
    location: {
      search: options.search ?? '',
      pathname: options.pathname ?? '/effetune.html',
      hash: options.hash ?? '',
      href: options.href ?? '',
      reload() {
        calls.push(['location.reload']);
      }
    },
    history: {
      state: options.historyState ?? null,
      replaceState(state, title, url) {
        if (options.historyReplaceStateError) throw options.historyReplaceStateError;
        calls.push(['history.replaceState', state, title, url]);
      }
    },
    sessionStorage: {
      getItem(key) {
        return sessionValues.get(key) ?? null;
      },
      setItem(key, value) {
        if (options.sessionStorageSetError) throw options.sessionStorageSetError;
        sessionValues.set(key, String(value));
      },
      removeItem(key) {
        sessionValues.delete(key);
      }
    },
    open(url, target) {
      calls.push(['window.open', url, target]);
    },
    require: options.require,
    pipelineStateLoaded: options.pipelineStateLoaded,
    ORIGINAL_PIPELINE_STATE_LOADED: options.originalPipelineStateLoaded,
    pendingPresetFilePath: options.pendingPresetFilePath,
    pendingPresetName: options.pendingPresetName,
    pendingTrayPresetName: options.pendingTrayPresetName,
    pendingMusicFiles: options.pendingMusicFiles,
    __FORCE_SKIP_PIPELINE_STATE_LOAD: options.forceSkip ?? false
  };

  return withGlobals({
    window: windowObject,
    document,
    navigator: { mediaDevices, userAgent: options.userAgent ?? 'Mozilla/5.0' },
    requestAnimationFrame(fn) {
      rafs.push(fn);
      fn();
      return rafs.length;
    },
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout(id) {
      calls.push(['clearTimeout', id]);
    },
    fetch: async url => {
      calls.push(['fetch', url]);
      if (options.fetchReject) throw new Error('fetch failed');
      return options.fetchResponse ?? {
        ok: true,
        status: 200,
        async json() {
          return { version: '9.9.9' };
        }
      };
    },
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    Blob: class {
      constructor(parts, options = {}) {
        this.parts = parts;
        this.type = options.type || '';
      }
    },
    File: FakeFile,
    console: {
      ...console,
      log(...args) { calls.push(['console.log', ...args]); },
      warn(...args) { calls.push(['console.warn', ...args]); },
      error(...args) { calls.push(['console.error', ...args]); }
    }
  }, async () => {
    appModulePromise ??= import('../../js/app.js');
    const mod = await appModulePromise;
    windowObject.electronAPI = electronAPI;
    return callback({ calls, document, mediaDevices, mod, timers, window: windowObject });
  });
}

function runTimers(timers) {
  const pending = timers.splice(0);
  return Promise.all(pending.map(timer => timer.fn()));
}

async function flushAndRunTimers(timers, rounds = 6) {
  const delays = [];
  for (let i = 0; i < rounds; i++) {
    await flushMicrotasks();
    if (timers.length > 0) {
      delays.push(...timers.map(timer => timer.delay));
      await runTimers(timers);
    }
  }
  return delays;
}

function createPlugin(name) {
  return {
    name,
    enabled: true,
    updateParameters() {},
    setEnabled(enabled) {
      this.enabled = enabled;
    },
    setVl(value) {
      this.volume = value;
    }
  };
}

test('Android startup keeps Controller Mapping, restores the saved MIDI input, and shows the Service MIDI output', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.location.origin = 'https://appassets.androidplatform.net';
    window.effetuneAndroid = { postMessage() {} };
    window.audioPreferences = { midiInputDeviceKey: 'Saved keyboard' };
    const app = new mod.App(createDependencies(calls));
    app.networkOutputIntegration.dispose();
    app.startupConfig = { midiController: { mappings: [{}] } };
    let controllerStarts = 0;
    const restored = [];
    const requests = [];
    const outputs = [];
    app.audioManager.bridge = {
      async request(command) {
        requests.push(command);
        return { selectedOutputKey: 'Service synth' };
      }
    };
    app.ensureMidiControllerManager = async () => { controllerStarts++; };
    app.applyMidiInputPreference = async key => { restored.push(key); };
    app.applyMidiOutputPreference = async key => { outputs.push(key); };
    app.runDeferredStartupTasks();
    await flushMicrotasks();
    assert.equal(controllerStarts, 1);
    assert.deepEqual(restored, ['Saved keyboard']);
    assert.deepEqual(requests, ['midi.list']);
    assert.deepEqual(outputs, ['Service synth']);
    assert.equal(window.audioPreferences.midiInputDeviceKey, 'Saved keyboard');
  });
});

function createDependencies(calls, options = {}) {
  const plugins = new Map();
  const pluginManager = {
    async loadPlugins() {
      calls.push(['pluginManager.loadPlugins']);
      if (options.loadPluginsReject) throw new Error('load plugins failed');
    },
    createPlugin(name) {
      calls.push(['pluginManager.createPlugin', name]);
      if (options.throwPluginNames?.includes(name)) throw new Error(`no ${name}`);
      const plugin = createPlugin(name);
      plugins.set(name, plugin);
      return plugin;
    }
  };
  const presetManager = {
    async getPresets() {
      calls.push(['presetManager.getPresets']);
      return options.presets ?? { Startup: { name: 'Startup' } };
    },
    async loadPreset(name) {
      calls.push(['presetManager.loadPreset', name]);
      if (options.loadPresetReject) throw new Error('preset failed');
    }
  };
  const pipelineManager = {
    core: {
      getSerializablePluginState(plugin) {
        calls.push(['core.serialize', plugin?.name]);
        return { name: plugin?.name };
      }
    },
    presetManager
  };
  const uiManager = {
    pipelineManager,
    async restorePlaybackSession() {},
    expandedPlugins: new Set(),
    audioPlayer: options.audioPlayer ?? null,
    updateLoadingProgress(percent) { calls.push(['ui.updateLoadingProgress', percent]); },
    initPluginList() { calls.push(['ui.initPluginList']); },
    initDragAndDrop() { calls.push(['ui.initDragAndDrop']); },
    initAudio() { calls.push(['ui.initAudio']); },
    setOpenHomeRemoteRuntimeReady() { calls.push(['ui.setOpenHomeRemoteRuntimeReady']); },
    updatePipelineUI(force) { calls.push(['ui.updatePipelineUI', force]); },
    updateURL() { calls.push(['ui.updateURL']); },
    updatePipelineToggleButton() { calls.push(['ui.updatePipelineToggleButton']); },
    setError(message, isError, params) { calls.push(['ui.setError', message, isError, params]); },
    showTransientMessage(message, isError, params, duration) {
      calls.push(['ui.showTransientMessage', message, isError, params, duration]);
    },
    clearError() { calls.push(['ui.clearError']); },
    parsePipelineState() {
      calls.push(['ui.parsePipelineState']);
      return options.urlState ?? null;
    },
    loadPipelineStateFromLocalStorage() {
      calls.push(['ui.loadPipelineStateFromLocalStorage']);
      return options.localState ?? null;
    },
    loadPreset(preset) { calls.push(['ui.loadPreset', preset]); },
    async showLibraryView(viewOptions) {
      calls.push(['ui.showLibraryView', viewOptions]);
      if (options.showLibraryReject) throw new Error('library failed');
    },
    async showVisualizerView() {
      calls.push(['ui.showVisualizerView']);
    },
    async showBrowserView() {
      calls.push(['ui.showBrowserView']);
    },
    async openSharedVisualizer(encoded) {
      calls.push(['ui.openSharedVisualizer', encoded]);
    },
    deferLibraryStartupView(initialView) {
      calls.push(['ui.deferLibraryStartupView', initialView]);
    },
    getDoubleBlindTest() {
      return {
        restoreFromShare(value) {
          calls.push(['dbt.restoreFromShare', value]);
          if (options.dbtReject) throw new Error('dbt failed');
        }
      };
    },
    createAudioPlayer(files, replace) {
      calls.push(['ui.createAudioPlayer', files.map(file => file.name), replace]);
      uiManager.audioPlayer = {
        play() {
          calls.push(['audioPlayer.play']);
        }
      };
      return uiManager.audioPlayer;
    }
  };
  const ioManager = {
    audioContextSinkMode: options.audioContextSinkMode ?? false,
    audioElement: { sinkId: options.currentSink },
    async reapplyOutputDevice(deviceId) {
      calls.push(['io.reapplyOutputDevice', deviceId]);
      return options.reapplyResult ?? true;
    }
  };
  const audioManager = {
    pipelineA: options.pipelineA ?? [],
    pipelineB: options.pipelineB ?? null,
    currentPipeline: 'A',
    workletNode: {
      disconnect() {
        calls.push(['worklet.disconnect']);
        if (options.workletDisconnectReject) throw new Error('disconnect failed');
      }
    },
    ioManager,
    contextManager: { audioContext: { sinkId: options.contextSink, setSinkId() {} } },
    pipelineManager: null,
    isFirstLaunch: false,
    async prefetchDspModule() {
      calls.push(['audio.prefetchDspModule']);
    },
    async initAudio() {
      calls.push(['audio.initAudio']);
      return options.initAudioResult;
    },
    async initializeAudioWorklet() {
      calls.push(['audio.initializeAudioWorklet']);
      return options.workletResult;
    },
    async rebuildPipeline(force) {
      calls.push(['audio.rebuildPipeline', force]);
      if (options.rebuildRejectOnce) {
        options.rebuildRejectOnce = false;
        throw new Error('rebuild failed');
      }
      if (options.rebuildReject) throw new Error('rebuild failed');
      return options.rebuildResult;
    },
    async waitForDspActivationBeforeOutput() {
      calls.push(['audio.waitForDspActivationBeforeOutput']);
    },
    async fadeInOutputWhenReady() { calls.push(['audio.fadeInOutputWhenReady']); },
    async startPowerPolicyController() {
      calls.push(['audio.startPowerPolicyController']);
      if (options.powerStartReject) throw new Error('power start failed');
    },
    setCurrentPipeline(pipeline) {
      calls.push(['audio.setCurrentPipeline', pipeline]);
      this.currentPipeline = pipeline;
    },
    getCurrentPipeline() {
      calls.push(['audio.getCurrentPipeline']);
      return options.currentPipeline ?? this.pipelineA;
    },
    async reset(deviceId) {
      calls.push(['audio.reset', deviceId]);
      if (options.resetReject) throw new Error('reset failed');
    }
  };
  async function savePipelineHandoff() {
    calls.push(['pipelineHandoff.save']);
    if (options.pipelineHandoffReject) throw new Error('hand-off failed');
  }
  return { audioManager, pipelineManager, pluginManager, uiManager, savePipelineHandoff };
}

function createImportElectronAPI(importCalls, overrides = {}) {
  const target = {
    onRequestPipelineStateForClose(callback) {
      importCalls.push(['onRequestPipelineStateForClose', callback]);
    },
    ...overrides
  };
  return new Proxy(target, {
    get(object, property) {
      if (property in object) return object[property];
      if (String(property).startsWith('on')) {
        return callback => importCalls.push([property, callback]);
      }
      return async () => ({ success: false });
    }
  });
}

test('helper functions save, load, and display app state', async () => {
  await withAppModule({}, async ({ calls, document, mod, window }) => {
    assert.equal(mod.getPipelineStateForSave(), null);

    window.electronIntegration = { isElectron: true };
    window.electronAPI = {
      async savePipelineStateToFile(state) {
        calls.push(['savePipelineStateToFile', state]);
        return { success: true };
      },
      async getPath(name) {
        calls.push(['getPath', name]);
        return '/user';
      },
      async joinPaths(...parts) {
        calls.push(['joinPaths', ...parts]);
        return parts.join('/');
      },
      async fileExists(path) {
        calls.push(['fileExists', path]);
        return true;
      },
      async readFile(path) {
        calls.push(['readFile', path]);
        return { success: true, content: JSON.stringify([{ name: 'Volume' }]) };
      }
    };
    window.audioManager = {
      getCurrentPipeline() {
        return [{ name: 'Volume' }];
      }
    };
    window.pipelineManager = {
      core: {
        getSerializablePluginState(plugin) {
          return { name: plugin.name };
        }
      }
    };
    assert.deepEqual(mod.getPipelineStateForSave(), [{ name: 'Volume' }]);
    await mod.writePipelineStateToFile();
    assert.equal(calls.some(call => call[0] === 'savePipelineStateToFile'), true);

    window.pipelineStateLoaded = true;
    assert.deepEqual(await mod.loadPipelineState(), [{ name: 'Volume' }]);
    window.electronAPI.fileExists = async () => false;
    assert.equal(await mod.loadPipelineState(), null);
    window.electronAPI.fileExists = async () => true;
    window.electronAPI.readFile = async () => ({ success: false, error: 'bad read' });
    assert.equal(await mod.loadPipelineState(), null);
    window.__FORCE_SKIP_PIPELINE_STATE_LOAD = true;
    assert.equal(await mod.loadPipelineState(), null);

    window.__FORCE_SKIP_PIPELINE_STATE_LOAD = false;
    window.pipelineStateLoaded = false;
    assert.equal(await mod.loadPipelineState(), null);

    window.electronIntegration = {
      isElectron: true,
      async getAppVersion() {
        return '1.2.3';
      }
    };
    await mod.displayAppVersion();
    assert.equal(document.getElementById('app-version').textContent, '1.2.3');
  });

  await withAppModule({ fetchResponse: { ok: true, async json() { return { version: '4.5.6' }; } } }, async ({ document, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    await mod.displayAppVersion();
    assert.equal(document.getElementById('app-version').textContent, '4.5.6');
  });

  await withAppModule({ fetchResponse: { ok: false, status: 500 } }, async ({ document, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    await mod.displayAppVersion();
    assert.equal(document.getElementById('app-version').textContent, '');
  });
});

test('app module auto-start wires top-level bootstrap side effects', async () => {
  const childPath = fileURLToPath(new URL('../helpers/app-auto-start-smoke-child.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [childPath], {
    windowsHide: true,
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8'
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test('renderer startup loads the full application on its first navigation', async () => {
  const calls = [];
  assert.equal(await rendererStartup.startRenderer({
    windowRef: {},
    loadApplication: async () => calls.push('application')
  }), 'application');
  assert.deepEqual(calls, ['application']);
});

test('module loading failure releases desktop presentation after revealing its error message', () => {
  const calls = [];
  const errorDisplay = {};
  rendererStartup.presentStartupFailure({
    error: new Error('Module unavailable'), logger: { error() {} },
    windowRef: {
      document: {
        getElementById: () => errorDisplay,
        documentElement: { classList: { remove: () => calls.push('revealed') } }
      },
      electronAPI: { signalReadyForPresentation: () => calls.push('ready') }
    }
  });
  assert.deepEqual(calls, ['revealed', 'ready']);
  assert.equal(errorDisplay.textContent, 'EffeTune could not start. Reload the app and try again.');
});

test('bootstrap helpers wire close-state and tray preset listeners', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    let closeCallback;
    const closeApi = {
      onRequestPipelineStateForClose(callback) {
        closeCallback = callback;
      },
      sendPipelineStateForClose(state) {
        calls.push(['sendPipelineStateForClose', state]);
      }
    };
    window.electronAPI = closeApi;
    window.electronIntegration = { isElectron: true };
    window.audioManager = { getCurrentPipeline: () => [{ name: 'Limiter' }] };
    window.pipelineManager = {
      core: {
        getSerializablePluginState(plugin) {
          calls.push(['serialize', plugin.name]);
          return { name: plugin.name };
        }
      }
    };
    // Plan 2.9: the close save fetches fresh VST 3 state bodies before serializing.
    window.HostedPlugin = { refreshStateBodies: async plugins => calls.push(['refreshStateBodies', plugins.length]) };
    appBootstrap.registerPipelineStateCloseHandler(mod.getRefreshedPipelineStateForSave, async () => {}, closeApi);
    await closeCallback();
    assert.deepEqual(calls.filter(call => ['refreshStateBodies', 'serialize'].includes(call[0])),
      [['refreshStateBodies', 1], ['serialize', 'Limiter']]);
    assert.deepEqual(calls.find(call => call[0] === 'sendPipelineStateForClose')[1], [{ name: 'Limiter' }]);
    delete window.HostedPlugin;

    const trayApi = {
      listeners: new Map(),
      onIPC(channel, listener) {
        calls.push(['tray.onIPC', channel]);
        this.listeners.set(channel, listener);
      }
    };
    appBootstrap.registerTrayPresetListener({
      electronAPI: trayApi,
      electronBridge: { isElectron: true },
      windowRef: window
    });
    const trayListener = trayApi.listeners.get('load-preset-from-tray');
    window.app = { initialized: false };
    window.pipelineManager = { presetManager: { loadPreset() { throw new Error('should not load yet'); } } };
    trayListener('Queued');
    assert.equal(window.pendingTrayPresetName, 'Queued');

    window.app = { initialized: true };
    window.pipelineManager = {
      presetManager: {
        loadPreset(name) {
          calls.push(['tray.loadPreset', name]);
          return Promise.reject(new Error('tray failed'));
        }
      }
    };
    trayListener('Ready');
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error loading preset from tray:'), true);
  });
});

test('bootstrap helpers start apps and recover from async startup failures', async () => {
  await withAppModule({}, async ({ calls, window }) => {
    class FakeApp {
      initialize() {
        calls.push(['FakeApp.initialize']);
        this.initialized = true;
        return Promise.resolve();
      }
    }
    const startApi = {
      onIPC(channel, listener) {
        calls.push(['start.onIPC', channel, typeof listener]);
      }
    };
    window.electronAPI = startApi;
    window.electronIntegration = { isElectron: true };
    const app = await appBootstrap.startApplication({
      AppClass: FakeApp,
      firstLaunchPromise: Promise.resolve(true),
      windowRef: window,
      startHeartbeat(page) {
        calls.push(['heartbeat', page]);
      }
    });
    assert.equal(window.app, app);
    assert.equal(window.isFirstLaunch, true);
    assert.equal(calls.some(call => call[0] === 'heartbeat' && call[1] === 'main-page'), true);
    assert.equal(calls.some(call => call[0] === 'FakeApp.initialize'), true);

    const isolatedWindow = {
      electronAPI: {
        listeners: new Map(),
        onIPC(channel, listener) {
          calls.push(['isolated.onIPC', channel]);
          this.listeners.set(channel, listener);
        }
      },
      electronIntegration: { isElectron: true }
    };
    await appBootstrap.startApplication({
      AppClass: FakeApp,
      firstLaunchPromise: Promise.resolve(false),
      windowRef: isolatedWindow,
      startHeartbeat(page) {
        calls.push(['isolatedHeartbeat', page]);
      }
    });
    assert.equal(isolatedWindow.electronAPI.listeners.has('load-preset-from-tray'), true);
    isolatedWindow.electronAPI.listeners.get('load-preset-from-tray')('Injected Window Preset');
    assert.equal(isolatedWindow.pendingTrayPresetName, 'Injected Window Preset');

    class RejectingApp {
      initialize() {
        calls.push(['RejectingApp.initialize']);
        return Promise.reject(new Error('init failed'));
      }
    }
    appBootstrap.createAndInitializeApp(RejectingApp, { windowRef: window });
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Failed to initialize app:'), true);

    class CatchApp {
      initialize() {
        calls.push(['CatchApp.initialize']);
        return Promise.resolve();
      }
    }
    await appBootstrap.startApplication({
      AppClass: CatchApp,
      firstLaunchPromise: Promise.reject(new Error('launch failed')),
      windowRef: window,
      startHeartbeat(page) {
        calls.push(['catchHeartbeat', page]);
      }
    });
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Failed to check first launch status:'), true);
  });
});

test('App constructor accepts injected default dependency classes', async () => {
  await withAppModule({}, async ({ calls, mod }) => {
    class DefaultPluginManager {
      constructor() {
        calls.push(['DefaultPluginManager']);
      }
    }
    class DefaultAudioManager {
      constructor() {
        calls.push(['DefaultAudioManager']);
      }
    }
    class DefaultUIManager {
      constructor(pluginManager, audioManager) {
        calls.push(['DefaultUIManager', pluginManager instanceof DefaultPluginManager, audioManager instanceof DefaultAudioManager]);
        this.pipelineManager = { presetManager: {} };
      }
    }
    new mod.App({
      PluginManagerClass: DefaultPluginManager,
      AudioManagerClass: DefaultAudioManager,
      UIManagerClass: DefaultUIManager
    });
    assert.equal(calls.some(call => call[0] === 'DefaultUIManager' && call[1] === true && call[2] === true), true);
  });
});

test('App initialize handles success, audio warnings, and initialization failure', async () => {
  await withAppModule({
    electronAPI: {
      async loadConfig() { return { success: true, config: { startMinimized: false } }; },
      signalReadyForMusicFiles() {},
      async signalReadyForUpdates() {}
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => true };
    const deps = createDependencies(calls, {
      initAudioResult: 'Audio Error: no mic',
      workletResult: 'Audio Error: no worklet',
      urlState: [{ name: 'Volume', enabled: true, parameters: { volume: -3 } }]
    });
    deps.loadStartupConfig = async () => ({ startupView: 'library' });
    const app = new mod.App(deps);
    await app.initialize();
    assert.equal(app.initialized, true);
    assert.equal(app.hasAudioError, true);
    assert.equal(calls.some(call => call[0] === 'audio.fadeInOutputWhenReady'), true);
    assert.ok(calls.findIndex(call => call[0] === 'audio.waitForDspActivationBeforeOutput') <
      calls.findIndex(call => call[0] === 'audio.fadeInOutputWhenReady'));
    assert.equal(calls.some(call =>
      call[0] === 'ui.showTransientMessage' &&
      call[1] === 'error.microphoneAccessDenied' &&
      call[4] === 3000
    ), true);
    assert.ok(calls.findIndex(call => call[0] === 'pluginManager.loadPlugins') <
      calls.findIndex(call => call[0] === 'ui.initPluginList'));
    const prefetchIndex = calls.findIndex(call => call[0] === 'audio.prefetchDspModule');
    assert.ok(prefetchIndex >= 0 &&
      prefetchIndex < calls.findIndex(call => call[0] === 'pluginManager.loadPlugins'));
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' && call[1]?.focusSearch === false), true);
    assert.equal(calls.some(call => call[0] === 'ui.setOpenHomeRemoteRuntimeReady'), false);
  });

  await withAppModule({}, async ({ calls, mod }) => {
    const app = new mod.App(createDependencies(calls, {
      initAudioResult: 'Audio Error: Microphone access denied. Music file playback mode will still work.'
    }));
    await app.initialize();
    const fadeIndex = calls.findIndex(call => call[0] === 'audio.fadeInOutputWhenReady');
    const powerIndex = calls.findIndex(call => call[0] === 'audio.startPowerPolicyController');
    const remoteReadyIndex = calls.findIndex(call => call[0] === 'ui.setOpenHomeRemoteRuntimeReady');
    assert.ok(fadeIndex >= 0 && fadeIndex < powerIndex);
    assert.ok(powerIndex < remoteReadyIndex);
  });

  await withAppModule({}, async ({ calls, mod }) => {
    const app = new mod.App(createDependencies(calls, {
      rebuildResult: 'Audio Error: graph unavailable'
    }));
    await app.initialize();
    assert.equal(app.initialized, true);
    assert.equal(calls.some(call => call[0] === 'audio.startPowerPolicyController'), true);
    assert.equal(calls.some(call => call[0] === 'ui.setOpenHomeRemoteRuntimeReady'), false);
  });

  await withAppModule({}, async ({ calls, mod }) => {
    const deps = createDependencies(calls, { loadPluginsReject: true });
    const app = new mod.App(deps);
    await app.initialize();
    assert.equal(app.initialized, true);
    assert.equal(calls.some(call => call[0] === 'ui.setError' && call[1] === 'error.initializationFailed'), true);
    assert.equal(calls.some(call => call.includes('load plugins failed') && call[0] === 'ui.setError'), false);
    assert.equal(calls.some(call => call[0] === 'ui.setOpenHomeRemoteRuntimeReady'), false);
  });

  await withAppModule({}, async ({ calls, mod }) => {
    const deps = createDependencies(calls, { powerStartReject: true });
    const app = new mod.App(deps);
    await app.initialize();
    assert.equal(calls.some(call => call[0] === 'audio.startPowerPolicyController'), true);
    assert.equal(calls.some(call => call[0] === 'ui.setOpenHomeRemoteRuntimeReady'), false);
  });

  await withAppModule({}, async ({ calls, mod, timers }) => {
    const app = new mod.App(createDependencies(calls, { rebuildReject: true }));
    const initializePromise = app.initialize();
    await flushAndRunTimers(timers);
    await initializePromise;
    assert.equal(app.initialized, true);
    assert.equal(calls.some(call => call[0] === 'ui.setOpenHomeRemoteRuntimeReady'), false);
  });

});

test('onboarding captures saved state before startup writes and uses the launch query', async () => {
  for (const scenario of [
    { search: '', savedState: null, expected: true },
    { search: '?p=shared', savedState: null, expected: false },
    { search: '', savedState: '[]', expected: false }
  ]) {
    await withAppModule({ search: scenario.search }, async ({ calls, mod, window }) => {
      window.electronIntegration = { isElectron: false };
      let storedState = scenario.savedState;
      window.localStorage = {
        getItem(key) {
          assert.equal(key, 'effetune_pipeline_state');
          return storedState;
        }
      };
      const dependencies = createDependencies(calls);
      dependencies.startupConfig = { pipelineStartup: 'default' };
      let starts = 0;
      const app = new mod.App(dependencies);
      dependencies.uiManager.startOnboardingTour = () => {
        assert.equal(app.initialized, true);
        starts += 1;
        return true;
      };
      app.initializeAndBuildPipeline = async () => {
        storedState = '[{"name":"Volume"}]';
        window.location.search = '?p=reflected';
        return true;
      };

      await app.initialize();
      assert.equal(app.hadSavedPipelineState, scenario.savedState !== null);
      assert.equal(starts, scenario.expected ? 1 : 0);
    });
  }
});

test('onboarding saved-state detection ignores Electron restore flags and reports unavailable storage', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    window.__FORCE_SKIP_PIPELINE_STATE_LOAD = true;
    window.pipelineStateLoaded = false;
    window.electronAPI.getPath = async name => {
      assert.equal(name, 'settings');
      return 'app-data';
    };
    window.electronAPI.joinPaths = async (...parts) => parts.join('/');
    window.electronAPI.fileExists = async path => {
      assert.equal(path, 'app-data/pipeline-state.json');
      return true;
    };
    const app = new mod.App(createDependencies(calls));
    assert.equal(await app.hasSavedPipelineState(), true);
    window.electronAPI.fileExists = async () => false;
    assert.equal(await app.hasSavedPipelineState(), false);
    window.electronAPI.fileExists = async () => { throw new Error('unavailable'); };
    assert.equal(await app.hasSavedPipelineState(), true);
    assert.ok(calls.some(call => call[0] === 'console.warn' &&
      call[1].includes('saved pipeline state')));
  });
});

test('startup stays private until localization settles and also reveals initialization failures', async () => {
  for (const loadPluginsReject of [false, true]) {
    await withAppModule({}, async ({ calls, document, mod, timers, window }) => {
      const classes = new Set(['app-starting']);
      document.documentElement = { classList: { remove: name => classes.delete(name) } };
      const dependencies = createDependencies(calls, { loadPluginsReject });
      let finishLocalization;
      dependencies.uiManager.localizationReady = new Promise(resolve => { finishLocalization = resolve; });
      const app = new mod.App(dependencies);
      let presented = 0;
      window.electronAPI.signalReadyForPresentation = () => {
        assert.equal(classes.has('app-starting'), false);
        assert.equal(app.initialized, true);
        presented += 1;
      };
      const initialized = app.initialize();
      await flushAndRunTimers(timers);
      assert.equal(classes.has('app-starting'), true);
      assert.notEqual(app.initialized, true);
      assert.equal(presented, 0);
      finishLocalization();
      await initialized;
      assert.equal(presented, 1);
      assert.equal(classes.has('app-starting'), false);
      assert.equal(app.initialized, true);
      if (loadPluginsReject) {
        assert.ok(calls.some(call => call[0] === 'ui.setError'));
      }
    });
  }
});

test('startup admits ordinary music as before and presents the window before an archive selection', async () => {
  const archiveBytes = zip([['Set/First.mid', 'first'], ['Set/Second.kar', 'second']], 0);
  for (const result of ['ordinary', 'load-false', 'replace', 'cancel', 'error']) {
    await withAppModule({}, async ({ calls, document, mod, timers, window }) => {
      const classes = new Set(['app-starting']);
      document.documentElement = { classList: { remove: name => classes.delete(name) } };
      const audioPreferences = { useInputWithPlayer: true };
      window.electronIntegration = { isElectron: true, audioPreferences };
      const ordinary = result === 'ordinary';
      const bytes = result === 'error' ? Buffer.from('corrupt archive') : archiveBytes;
      const music = { path: 'D:\\Music\\Song.wav', name: 'Song.wav', byteLength: 5 };
      const archive = { path: 'D:\\Music\\Scores.zip', name: 'Scores.zip', byteLength: bytes.length };
      window.electronAPI.signalReadyForMusicFiles = async () => ordinary ? [music] : [music, archive];
      window.electronAPI.signalReadyForPresentation = () => calls.push(['present']);
      const deps = createDependencies(calls);
      deps.audioManager.useInputWithPlayer = true;
      const previousPlayer = { play() { calls.push(['played']); } };
      deps.uiManager.audioPlayer = previousPlayer;
      deps.uiManager.createAudioPlayer = async (descriptors, _replace, { beforeLoad } = {}) => {
        calls.push(['admit', classes.has('app-starting'), audioPreferences.useInputWithPlayer]);
        if (ordinary) return previousPlayer;
        const selected = await expandArchivePlaybackSelection([
          new NodeFile(['audio'], descriptors[0].name), new NodeFile([bytes], descriptors[1].name)
        ], {
          chooseEntries(choices) {
            calls.push(['choose', choices.map(entry => entry.path), audioPreferences.useInputWithPlayer]);
            return result === 'cancel' ? [] : choices;
          },
          reportError: key => calls.push(['selectionError', key])
        });
        if (selected.length) {
          beforeLoad();
          calls.push(['load', selected.map(file => file.name), audioPreferences.useInputWithPlayer]);
          if (result === 'load-false') return false;
        }
        return previousPlayer;
      };

      await new mod.App(deps).initialize();
      const order = calls.map(([step]) => step);
      assert.equal(order.indexOf('admit') < order.indexOf('present'), ordinary);
      assert.deepEqual(calls.find(([step]) => step === 'admit'), ['admit', ordinary, !ordinary]);
      if (!ordinary && result !== 'error') {
        assert.ok(order.indexOf('choose') > order.indexOf('present'));
        assert.deepEqual(calls.find(([step]) => step === 'choose'), ['choose', ['Set/First.mid', 'Set/Second.kar'], true]);
      }
      if (['load-false', 'replace'].includes(result)) {
        assert.deepEqual(calls.find(([step]) => step === 'load'), ['load', ['Song.wav', 'First.mid', 'Second.kar'], false]);
      } else assert.ok(!order.includes('load'));
      if (result === 'error') assert.ok(order.includes('selectionError'));
      if (result === 'replace') deps.uiManager.audioPlayer = { play() { calls.push(['playedReplacement']); } };
      await runTimers(timers);
      assert.equal(calls.some(([step]) => step === 'played'), false,
        'A delayed startup Play must not undo a Pause after automatic file loading');
      assert.ok(!calls.some(([step]) => step === 'playedReplacement'));
      const preservesInput = result === 'cancel' || result === 'error';
      assert.equal(audioPreferences.useInputWithPlayer, preservesInput);
      assert.equal(deps.audioManager.useInputWithPlayer, preservesInput);
      assert.deepEqual(window.pendingMusicFiles, []);
    });
  }
});

test('initializeAudioWorklet initializes on the first navigation and honors forced skip', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const deps = createDependencies(calls);
    const app = new mod.App(deps);
    window.isFirstLaunch = true;
    await app.initializeAudioWorklet();
    assert.equal(calls.filter(call => call[0] === 'audio.initializeAudioWorklet').length, 1);
    window.__FORCE_SKIP_PIPELINE_STATE_LOAD = true;
    await app.initializeAudioWorklet();
    window.__FORCE_SKIP_PIPELINE_STATE_LOAD = false;
    await app.initializeAudioWorklet();
    assert.equal(calls.filter(call => call[0] === 'audio.initializeAudioWorklet').length, 2);
  });
});

test('startup Visualizer expands only when configured and successfully opened', async () => {
  for (const [expanded, opened, search] of [
    [true, true, ''], [false, true, ''], [undefined, true, ''],
    [true, false, ''], [true, true, '?p=shared']
  ]) {
    await withAppModule({ search }, async ({ calls, mod }) => {
      const dependencies = createDependencies(calls);
      const app = new mod.App({
        ...dependencies,
        startupConfig: { startupView: 'visualizer', visualizerStartupExpanded: expanded }
      });
      app.uiManager.showVisualizerView = async () => opened;
      app.uiManager.visualizerView = { setExpanded: value => calls.push(['expand', value]) };
      await app.applyStartupViewPreference();
      await app.applyStartupViewPreference();
      assert.deepEqual(calls.filter(call => call[0] === 'expand'),
        expanded && opened && !search ? [['expand', true]] : []);
    });
  }
});

test('startup view preference opens library unless explicit URL content takes priority', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library', libraryStartupView: 'subfolders' })
    });

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' &&
      call[1]?.focusSearch === false && call[1]?.initialView === 'subfolders'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library', libraryStartupView: 'folders' })
    });

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' && call[1]?.initialView === 'folders'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library', libraryStartupView: 'files' })
    });

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' && call[1]?.initialView === 'files'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library', libraryStartupView: 'playlists' })
    });

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' && call[1]?.initialView === 'playlists'), true);
  });

  await withAppModule({ search: '?p=shared' }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library' })
    });

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView'), false);
  });

  await withAppModule({ search: '?dbt=shared' }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library' })
    });

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView'), false);
  });

  await withAppModule({ pendingMusicFiles: ['C:\\Music\\one.mp3'] }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library' })
    });

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' && call[1]?.focusSearch === false), true);
  });

  await withAppModule({ pendingPresetFilePath: 'C:\\Presets\\Startup.effetune_preset' }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ startupView: 'library' })
    });
    app._handledCommandLinePresetAtStartup = true;

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' && call[1]?.focusSearch === false), true);
  });

  await withAppModule({}, async ({ calls, document, mod, window }) => {
    window.appConfig = { startupView: 'library' };
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => true };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => {
        throw new Error('cached startup config should be used');
      }
    });

    await app.applyStartupViewPreference();
    assert.equal(document.body.className.split(/\s+/).includes('view-library'), true);
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' && call[1]?.focusSearch === false), true);
  });

  await withAppModule({}, async ({ calls, document, mod, window }) => {
    window.appConfig = { startupView: 'library' };
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => true };
    window.isFirstLaunch = true;
    const app = new mod.App(createDependencies(calls));

    await app.applyStartupViewPreference();
    assert.equal(document.body.className.split(/\s+/).includes('view-library'), true);
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.appConfig = { startupView: 'library', libraryStartupView: 'tracks' };
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => {
        throw new Error('cached startup config should be reused');
      }
    });

    await app.initializeAndBuildPipeline();
    await app.applyStartupViewPreference();

    assert.deepEqual(calls.filter(call => call[0] === 'ui.deferLibraryStartupView'), [
      ['ui.deferLibraryStartupView', 'tracks']
    ]);
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' &&
      call[1]?.initialView === 'tracks'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.appConfig = { startupView: 'library', libraryStartupView: 'folders' };
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => true };
    const app = new mod.App(createDependencies(calls));
    // UIManager.updateURL() reflects the built pipeline into the URL during startup;
    // that must not be mistaken for an explicit shared-pipeline request.
    window.location.search = '?p=W3sibm0iOiJWb2x1bWUifV0';

    await app.applyStartupViewPreference();
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView' &&
      call[1]?.initialView === 'folders'), true);
  });
});

test('Visualizer startup distinguishes reflected reloads from explicit URL requests', async () => {
  for (const [search, historyState, expected] of [
    ['', null, true],
    ['?restorePipeline=reload', null, true],
    ['?p=local', { effetuneReflectedPipeline: 'local', effetuneVisualizer: 1 }, true],
    ['?p=shared', null, false],
    ['?p=shared', { effetuneReflectedPipeline: 'local' }, false],
    ['?p=local&dbt=shared', { effetuneReflectedPipeline: 'local' }, false],
    ['?p=local&restorePipeline=transient', { effetuneReflectedPipeline: 'local' }, false]
  ]) {
    await withAppModule({ search, historyState }, async ({ calls, mod, window }) => {
      window.appConfig = { startupView: 'visualizer' };
      window.electronIntegration = { isElectron: false };
      const app = new mod.App(createDependencies(calls));
      // Later URL reflection must not change the captured startup decision.
      window.location.search = '?p=updated';
      window.history.state = { effetuneReflectedPipeline: 'updated' };
      await app.applyStartupViewPreference();
      assert.equal(app.hasExplicitStartupViewRequest(), !expected, search);
      assert.equal(calls.some(call => call[0] === 'ui.showVisualizerView'), expected, search);
    });
  }
});

test('A Visualizer share link is removed from the address at launch and opened once', async () => {
  const historyState = { effetuneVisualizer: 1 };
  await withAppModule({ search: '?v=layout&mode=compact', hash: '#x', historyState }, async ({ calls, mod, window }) => {
    window.appConfig = { startupView: 'library' };
    const app = new mod.App(createDependencies(calls));
    assert.deepEqual(calls.find(call => call[0] === 'history.replaceState'),
      ['history.replaceState', historyState, '', '/effetune.html?mode=compact#x']);
    await app.applyStartupViewPreference();
    assert.equal(app.hasExplicitStartupViewRequest(), true);
    assert.deepEqual(calls.filter(call => call[0].startsWith('ui.show') || call[0] === 'ui.openSharedVisualizer'),
      [['ui.openSharedVisualizer', 'layout']]);
  });
});

test('only an external valid fragment with a new pipeline reloads the captured startup document', async () => {
  const base = 'https://example.test/effetune.html';
  const old = encodePipelineState([{ nm: 'Old' }]);
  const incoming = encodePipelineState([{ nm: 'New' }]);
  const hashFor = encoded => '#' + new URLSearchParams({ p: encoded });
  await withAppModule({ search: '?p=ignored', hash: hashFor(old),
    historyState: { effetuneReflectedPipeline: old, other: 1 } }, async ({ calls, mod, window }) => {
    const app = new mod.App(createDependencies(calls));
    assert.equal(app.hasExplicitStartupViewRequest(), false);
    assert.equal(window.listeners.get('hashchange').length, 1);
    const oldURL = base + hashFor(old);
    const change = (hash, previous = oldURL, current = base + hash) => {
      const newURL = base + hash;
      window.location.href = current;
      window.dispatch('hashchange', { oldURL: previous, newURL });
    };
    change('#anchor');
    change('#p=broken!');
    change(hashFor(encodePipelineState([{ nm: 'broken', en: 42 }])));
    change(hashFor(old), base + '#anchor');
    change(hashFor(incoming), oldURL, base + '#later');
    change(hashFor(incoming), base + '?p=' + encodeURIComponent(incoming));
    assert.equal(calls.filter(([call]) => call === 'location.reload').length, 0);
    change(hashFor(incoming));
    change(hashFor(incoming));
    assert.equal(calls.filter(([call]) => call === 'location.reload').length, 1);
    assert.deepEqual(calls.find(([call]) => call === 'history.replaceState')[1], { other: 1 });
  });
});

test('the captured fragment restores the shared pipeline ahead of a Web startup preset and autosave', async () => {
  const incoming = encodePipelineState([{ nm: 'Incoming', en: false, mix: 0.5 }]);
  await withAppModule({ search: '?p=obsolete', hash: '#' + new URLSearchParams({ p: incoming }) }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const deps = createDependencies(calls, { localState: [{ name: 'Previous' }] });
    deps.startupConfig = { pipelineStartup: 'preset', startupPreset: 'Startup' };
    deps.uiManager.parsePipelineState = UIManager.prototype.parsePipelineState;
    const app = new mod.App(deps);
    window.location.hash = '#later';
    await app.initializeAndBuildPipeline();
    assert.deepEqual(app.audioManager.pipelineA.map(plugin => plugin.name), ['Incoming']);
    assert.equal(calls.some(([call]) => ['presetManager.loadPreset', 'ui.loadPipelineStateFromLocalStorage'].includes(call)), false);
  });
});

test('initialize opens the configured Visualizer before the pipeline UI renders', async () => {
  await withAppModule({ search: '?p=local', historyState: { effetuneReflectedPipeline: 'local' } },
    async ({ calls, mod, timers, window }) => {
      window.appConfig = { startupView: 'visualizer' };
      window.electronIntegration = { isElectron: false };
      const app = new mod.App(createDependencies(calls));
      const pending = app.initialize();
      await flushAndRunTimers(timers);
      await pending;
      const names = calls.map(call => call[0]);
      const visualizerIndex = names.indexOf('ui.showVisualizerView');
      assert.notEqual(visualizerIndex, -1);
      assert.ok(visualizerIndex < names.indexOf('ui.updatePipelineUI'));
      assert.equal(names.filter(name => name === 'ui.showVisualizerView').length, 1);
    });
});

test('Reload restores both pipelines and the configured Visualizer while measurement return opens effects', async () => {
  const savedState = {
    pipelineA: [{ name: 'Reload A', enabled: true, parameters: {} }],
    pipelineB: [{ name: 'Reload B', enabled: false, parameters: {} }],
    currentPipeline: 'B'
  };
  for (const restore of ['reload', 'transient']) {
    for (const pipelineFirst of [false, true]) {
      await withAppModule({
        search: '?mode=compact&restorePipeline=' + restore,
        hash: '#pipeline-b',
        originalPipelineStateLoaded: false,
        pipelineStateLoaded: false,
        electronAPI: {
          async getPath() { return '/user'; },
          async joinPaths(...parts) { return parts.join('/'); },
          async fileExists() { return true; },
          async readFile() {
            return { success: true, content: JSON.stringify(savedState) };
          }
        }
      }, async ({ calls, mod, timers, window }) => {
        window.appConfig = {
          startupView: 'visualizer',
          pipelineStartup: 'preset',
          startupPreset: 'Startup'
        };
        window.electronIntegration = { isElectron: true };
        const app = new mod.App(createDependencies(calls));
        if (pipelineFirst) {
          await app.initializeAndBuildPipeline();
          await app.applyStartupViewPreference();
        } else {
          const initialized = app.initialize();
          await flushAndRunTimers(timers);
          await initialized;
        }

        const names = calls.map(call => call[0]);
        assert.equal(names.includes('ui.showVisualizerView'), restore === 'reload', restore);
        if (restore === 'reload' && !pipelineFirst) {
          assert.ok(names.indexOf('ui.showVisualizerView') < names.indexOf('ui.updatePipelineUI'));
        }
        assert.equal(names.includes('presetManager.loadPreset'), false);
        assert.equal(app.audioManager.currentPipeline, 'B');
        assert.deepEqual(app.audioManager.pipelineA.map(plugin => plugin.name), ['Reload A']);
        assert.deepEqual(app.audioManager.pipelineB.map(plugin => plugin.name), ['Reload B']);
        assert.equal(app.audioManager.pipelineB[0].enabled, false);
        assert.deepEqual(calls.find(call => call[0] === 'history.replaceState'),
          ['history.replaceState', {}, '', '/effetune.html?mode=compact#pipeline-b']);
      });
    }
  }
});

test('initialize opens the configured library startup view before the pipeline UI renders', async () => {
  await withAppModule({}, async ({ calls, mod, timers, window }) => {
    window.appConfig = { startupView: 'library', libraryStartupView: 'folders' };
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => true };
    const app = new mod.App(createDependencies(calls));

    const initializePromise = app.initialize();
    await flushAndRunTimers(timers);
    await initializePromise;

    const names = calls.map(call => call[0]);
    const libraryIndex = names.indexOf('ui.showLibraryView');
    const pipelineIndex = names.indexOf('ui.updatePipelineUI');
    assert.notEqual(libraryIndex, -1);
    assert.notEqual(pipelineIndex, -1);
    // The effect pipeline must never paint ahead of the configured startup view.
    assert.equal(libraryIndex < pipelineIndex, true);
    // The late await reuses the promise started at the top of initialize().
    assert.equal(names.filter(name => name === 'ui.showLibraryView').length, 1);
  });
});

test('initializeAndBuildPipeline loads pending, URL, and saved pipeline state', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    window.__FORCE_SKIP_PIPELINE_STATE_LOAD = true;
    const app = new mod.App(createDependencies(calls));
    await app.initializeAndBuildPipeline();
    assert.equal(window.__FORCE_SKIP_PIPELINE_STATE_LOAD, false);
  });

  await withAppModule({
    pendingPresetFilePath: 'preset.effetune_preset',
    electronAPI: {
      async readFile() {
        return { success: true, content: JSON.stringify([{ name: 'Gain', enabled: true, parameters: { amount: 1 } }]) };
      }
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App(createDependencies(calls, { audioPlayer: { contextManager: { connectToAudioContext() { calls.push(['player.connect']); } } } }));
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'ui.loadPreset'), true);
    assert.equal(window.pendingPresetFilePath, null);
  });

  await withAppModule({ originalPipelineStateLoaded: false, search: '?dbt=share' }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const deps = createDependencies(calls, { throwPluginNames: ['Level Meter'] });
    const app = new mod.App(deps);
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'pluginManager.createPlugin' && call[1] === 'Volume'), true);
    assert.equal(calls.some(call => call[0] === 'dbt.restoreFromShare' && call[1] === 'share'), true);
  });

  await withAppModule({
    originalPipelineStateLoaded: true,
    pipelineStateLoaded: true,
    electronAPI: {
      async getPath() { return '/user'; },
      async joinPaths(...parts) { return parts.join('/'); },
      async fileExists() { return true; },
      async readFile() {
        return {
          success: true,
          content: JSON.stringify({
            pipelineA: [{ name: 'A', enabled: true, parameters: {} }],
            pipelineB: [{ name: 'B', enabled: false, parameters: {} }],
            currentPipeline: 'B'
          })
        };
      }
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App(createDependencies(calls));
    await app.initializeAndBuildPipeline();
    assert.equal(app.audioManager.currentPipeline, 'B');
    assert.equal(calls.some(call => call[0] === 'audio.setCurrentPipeline' && call[1] === 'B'), true);
  });
});

test('web update preparation preserves both pipelines and restores audio after a failed update', async () => {
  await withAppModule({ search: '?mode=compact' }, async ({ calls, mod, window }) => {
    const deps = createDependencies(calls, {
      pipelineA: [createPlugin('Update A')],
      pipelineB: [createPlugin('Update B')],
      audioPlayer: { playbackManager: { savePlayerState() { calls.push(['player.save']); } } }
    });
    deps.audioManager.currentPipeline = 'B';
    deps.audioManager.fadeOutOutputForTeardown = async () => {
      assert.ok(window.sessionStorage.getItem('effetune_transient_pipeline_state'));
      calls.push(['fade.out']);
      return 'fade-token';
    };
    deps.audioManager.fadeInOutputForToken = token => calls.push(['fade.in', token]);
    const app = new mod.App(deps);
    const restore = await app.prepareWebUpdate();
    assert.deepEqual(JSON.parse(window.sessionStorage.getItem('effetune_transient_pipeline_state')), {
      pipelineA: [{ name: 'Update A' }], pipelineB: [{ name: 'Update B' }], currentPipeline: 'B'
    });
    assert.match(calls.find(call => call[0] === 'history.replaceState')[3], /restorePipeline=reload/);
    assert.ok(calls.findIndex(call => call[0] === 'player.save') < calls.findIndex(call => call[0] === 'fade.out'));
    window.sessionStorage.removeItem = () => { throw new Error('cleanup unavailable'); };
    assert.throws(restore, /cleanup unavailable/);
    assert.deepEqual(calls.find(call => call[0] === 'fade.in'), ['fade.in', 'fade-token']);
  });

  await withAppModule({ sessionStorageSetError: new Error('storage unavailable') }, async ({ calls, mod }) => {
    const deps = createDependencies(calls);
    let faded = false;
    deps.audioManager.fadeOutOutputForTeardown = async () => { faded = true; };
    const app = new mod.App(deps);
    await assert.rejects(app.prepareWebUpdate(), /storage unavailable/);
    assert.equal(faded, false);
  });
});

test('a failed pipeline-preserving reload restores audio and replaces the reload notification', async () => {
  await withAppModule({
    electronAPI: { async reloadWindow() { return { success: false }; } }
  }, async ({ calls, mod }) => {
    const dependencies = createDependencies(calls);
    const fades = [];
    dependencies.audioManager.fadeOutOutputForTeardown = async () => { fades.push('out'); return 7; };
    dependencies.audioManager.fadeInOutputForToken = token => fades.push(token);
    await new mod.App(dependencies).reloadWithPipelineState();
    assert.deepEqual(fades, ['out', 7]);
    assert.ok(calls.some(([method, key, isError]) =>
      method === 'ui.setError' && key === 'error.pipelineReloadFailed' && isError));
  });
});

test('feature return consumes the restore marker when the host already has the pipeline', async () => {
  await withAppModule({
    search: '?mode=compact&restorePipeline=transient',
    sessionStorage: { effetune_transient_pipeline_state: '{}' }
  }, async ({ calls, mod, window }) => {
    const deps = createDependencies(calls);
    deps.audioManager.hydratePipeline = async () => true;
    const app = new mod.App(deps);
    assert.equal(await app.initializeAndBuildPipeline(), true);
    assert.equal(app.restoringTransientPipeline, true);
    assert.equal(window.sessionStorage.getItem('effetune_transient_pipeline_state'), null);
    assert.deepEqual(calls.find(entry => entry[0] === 'history.replaceState'),
      ['history.replaceState', {}, '', '/effetune.html?mode=compact']);
  });
});

test('Startup consumes a Room Tuning measurement request and forwards its IDs to the named page', async () => {
  for (const [request, path] of [
    [{ page: 'measurement', projectId: 'room-a' }, 'features/measurement/measurement.html'],
    [{ page: 'room-tuning', projectId: 'room-a', measurementId: 'saved-a' }, 'features/room-tuning/room-tuning.html']
  ]) {
    await withAppModule({
      sessionStorage: {
        effetune_feature_request_on_return: JSON.stringify(request),
        effetune_feature_entry_context: JSON.stringify({ page: 'room-tuning', projectId: 'old-room' })
      }
    }, async ({ calls, mod, timers, window }) => {
      window.electronIntegration = { isElectron: false };
      const app = new mod.App(createDependencies(calls));
      const initialized = app.initialize();
      await flushAndRunTimers(timers);
      await initialized;
      assert.equal(window.location.href, path);
      assert.equal(window.sessionStorage.getItem('effetune_feature_request_on_return'), null);
      assert.deepEqual(takeFeatureContext(request.page), request);
      assert.equal(takeFeatureContext(request.page), null);
    });
  }
});

test('Normal startup, a cached browser return, and a failed Electron open clear feature entry data', async () => {
  const request = { page: 'measurement', projectId: 'room-a' };
  let contextAtOpen;
  await withAppModule({
    sessionStorage: {
      effetune_feature_return_tab: 'effects',
      effetune_feature_entry_context: JSON.stringify(request)
    },
    electronAPI: {
      async openFrequencyResponseMeasurement() {
        contextAtOpen = JSON.parse(window.sessionStorage.getItem('effetune_feature_entry_context'));
        return { success: false, error: 'test navigation failure' };
      }
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App(createDependencies(calls));
    await app.applyStartupViewPreference();
    assert.equal(window.sessionStorage.getItem('effetune_feature_return_tab'), null);
    assert.equal(takeFeatureContext(request.page), null);

    await app.openFeaturePage('features/measurement/measurement.html', { featureContext: request });
    assert.deepEqual(contextAtOpen, request);
    assert.equal(takeFeatureContext(request.page), null);
    assert.equal(window.sessionStorage.getItem('effetune_feature_return_tab'), null);

    app.setupEventListeners();
    window.sessionStorage.setItem('effetune_feature_return_tab', 'effects');
    window.sessionStorage.setItem('effetune_feature_entry_context', JSON.stringify(request));
    window.sessionStorage.setItem('effetune_feature_request_on_return', JSON.stringify(request));
    window.dispatch('pageshow', { persisted: true });
    assert.equal(window.sessionStorage.getItem('effetune_feature_return_tab'), null);
    assert.equal(window.sessionStorage.getItem('effetune_feature_request_on_return'), null);
    assert.equal(takeFeatureContext(request.page), null);
  });
});

test('feature navigation snapshots and restores both pipelines before startup policy is applied', async () => {
  await withAppModule({
    search: '?mode=compact&restorePipeline=stale',
    hash: '#pipeline-b'
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const dependencies = createDependencies(calls, {
      pipelineA: [createPlugin('Route A')],
      pipelineB: [createPlugin('Route B')]
    });
    dependencies.audioManager.currentPipeline = 'B';
    const app = new mod.App(dependencies);

    dependencies.uiManager.layoutMode = { isMobile: true };
    dependencies.uiManager.mobileNav = { getCurrentView: () => 'library' };
    await app.openFeaturePage('features/measurement/measurement.html');

    assert.equal(window.sessionStorage.getItem('effetune_feature_return_tab'), 'library');
    assert.equal(window.location.href, 'features/measurement/measurement.html');
    assert.deepEqual(JSON.parse(window.sessionStorage.getItem('effetune_transient_pipeline_state')), {
      pipelineA: [{ name: 'Route A' }],
      pipelineB: [{ name: 'Route B' }],
      currentPipeline: 'B'
    });
    assert.deepEqual(
      calls.find(call => call[0] === 'history.replaceState'),
      [
        'history.replaceState',
        {},
        '',
        '/effetune.html?mode=compact&restorePipeline=transient#pipeline-b'
      ]
    );
  });

  for (const failure of [
    {
      name: 'serialization',
      setup(app) {
        app.getPipelineStateForFeatureNavigation = () => ({
          pipelineA: [{ value: 1n }],
          pipelineB: null,
          currentPipeline: 'A'
        });
      }
    },
    {
      name: 'storage',
      options: { sessionStorageSetError: new Error('storage unavailable') }
    },
    {
      name: 'marker',
      options: { historyReplaceStateError: new Error('history unavailable') }
    }
  ]) {
    await withAppModule({
      href: '/effetune.html',
      sessionStorage: {
        effetune_transient_pipeline_state: 'stale'
      },
      ...failure.options
    }, async ({ calls, mod, window }) => {
      window.electronIntegration = { isElectron: false };
      const app = new mod.App(createDependencies(calls, {
        pipelineA: [createPlugin('Unsaved')]
      }));
      failure.setup?.(app);

      await app.openFeaturePage('features/measurement/measurement.html');

      assert.equal(window.location.href, '/effetune.html', failure.name);
      assert.equal(
        window.sessionStorage.getItem('effetune_transient_pipeline_state'),
        null,
        failure.name
      );
      assert.deepEqual(
        calls.find(call => call[0] === 'ui.setError'),
        [
          'ui.setError',
          'error.featureNavigationFailed',
          true,
          undefined
        ],
        failure.name
      );
    });
  }

  let openMeasurementListener;
  let reloadWithPipelineStateListener;
  let openedElectronState;
  let reloadedElectronState;
  await withAppModule({
    electronAPI: {
      onOpenFrequencyResponseMeasurement(listener) {
        openMeasurementListener = listener;
      },
      onReloadWithPipelineState(listener) {
        reloadWithPipelineStateListener = listener;
      },
      async openFrequencyResponseMeasurement(state) {
        openedElectronState = state;
        return { success: true, state };
      },
      async reloadWindow(state) {
        reloadedElectronState = state;
        return { success: true };
      }
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const dependencies = createDependencies(calls, {
      pipelineA: [createPlugin('Electron A')],
      pipelineB: [createPlugin('Electron B')]
    });
    dependencies.audioManager.currentPipeline = 'B';
    new mod.App(dependencies);

    const result = await openMeasurementListener();
    await reloadWithPipelineStateListener();

    assert.deepEqual(result, undefined);
    assert.deepEqual(
      calls.filter(call => call[0] === 'core.serialize').map(call => call[1]),
      ['Electron A', 'Electron B', 'Electron A', 'Electron B']
    );
    assert.deepEqual(openedElectronState, {
      pipelineA: [{ name: 'Electron A' }],
      pipelineB: [{ name: 'Electron B' }],
      currentPipeline: 'B'
    });
    assert.deepEqual(reloadedElectronState, openedElectronState);
  });

  const savedState = {
    pipelineA: [{ name: 'Saved A', enabled: true, parameters: {} }],
    pipelineB: [{ name: 'Saved B', enabled: false, parameters: {} }],
    currentPipeline: 'B'
  };
  await withAppModule({
    search: '?mode=compact&restorePipeline=transient',
    hash: '#pipeline-b',
    sessionStorage: {
      effetune_transient_pipeline_state: JSON.stringify(savedState)
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls, {
        presets: { Startup: { name: 'Startup' } }
      }),
      loadStartupConfig: async () => ({
        pipelineStartup: 'preset',
        startupPreset: 'Startup',
        startupView: 'library'
      })
    });

    await app.initializeAndBuildPipeline();
    await app.applyStartupViewPreference();

    assert.equal(calls.some(call => call[0] === 'presetManager.loadPreset'), false);
    assert.equal(calls.some(call => call[0] === 'ui.showLibraryView'), false);
    assert.equal(app.audioManager.currentPipeline, 'B');
    assert.deepEqual(app.audioManager.pipelineA.map(plugin => plugin.name), ['Saved A']);
    assert.deepEqual(app.audioManager.pipelineB.map(plugin => plugin.name), ['Saved B']);
    assert.equal(window.sessionStorage.getItem('effetune_transient_pipeline_state'), null);
    assert.deepEqual(
      calls.find(call => call[0] === 'history.replaceState'),
      ['history.replaceState', {}, '', '/effetune.html?mode=compact#pipeline-b']
    );
  });

  await withAppModule({
    search: '?restorePipeline=transient',
    originalPipelineStateLoaded: false,
    pipelineStateLoaded: false,
    electronAPI: {
      async getPath() { return '/user'; },
      async joinPaths(...parts) { return parts.join('/'); },
      async fileExists() { return true; },
      async readFile() {
        return { success: true, content: JSON.stringify(savedState) };
      }
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ pipelineStartup: 'default' })
    });

    await app.initializeAndBuildPipeline();

    assert.equal(app.audioManager.currentPipeline, 'B');
    assert.deepEqual(app.audioManager.pipelineA.map(plugin => plugin.name), ['Saved A']);
    assert.deepEqual(app.audioManager.pipelineB.map(plugin => plugin.name), ['Saved B']);
  });
});

test('Room Tuning saves both live pipelines on web and desktop without measurement hand-off', async () => {
  const roomPath = 'features/room-tuning/room-tuning.html';
  for (const desktop of [true, false]) {
    let requested, open;
    await withAppModule({ href: '/effetune.html', electronAPI: desktop ? {
      onOpenFrequencyResponseMeasurement(fn) { open = fn; },
      async openFrequencyResponseMeasurement(state, id) { requested = { state, id }; return { success: true }; }
    } : undefined }, async ({ calls, mod, window }) => {
      window.electronIntegration = { isElectron: desktop };
      const deps = createDependencies(calls, {
        pipelineA: [createPlugin('Unsaved A')], pipelineB: [createPlugin('Unsaved B')]
      });
      deps.audioManager.currentPipeline = 'B';
      const app = new mod.App(deps);
      if (desktop) await open('room-tuning');
      else await app.openFeaturePage(roomPath);
      assert.equal(calls.some(call => call[0] === 'pipelineHandoff.save'), false);
      const state = desktop ? requested.state :
        JSON.parse(window.sessionStorage.getItem('effetune_transient_pipeline_state'));
      assert.deepEqual(state, { pipelineA: [{ name: 'Unsaved A' }], pipelineB: [{ name: 'Unsaved B' }], currentPipeline: 'B' });
      if (desktop) assert.equal(requested.id, 'room-tuning');
      else assert.equal(window.location.href, roomPath);
    });
  }
});

test('measurement navigation hands off the pipeline before fade-out and navigates even when it fails', async () => {
  for (const pipelineHandoffReject of [false, true]) {
    await withAppModule({ href: '/effetune.html' }, async ({ calls, mod, window }) => {
      window.electronIntegration = { isElectron: false };
      const deps = createDependencies(calls, {
        pipelineA: [createPlugin('Measured')],
        pipelineHandoffReject
      });
      const save = deps.savePipelineHandoff;
      deps.savePipelineHandoff = async () => {
        calls.push(['href.atSave', window.location.href]);
        await save();
      };
      deps.audioManager.fadeOutOutputForTeardown = async () => { calls.push(['fade.out']); };
      const app = new mod.App(deps);

      await app.openFeaturePage('features/measurement/measurement.html');

      const names = calls.map(call => call[0]);
      assert.ok(names.indexOf('pipelineHandoff.save') < names.indexOf('fade.out'));
      assert.deepEqual(calls.find(call => call[0] === 'href.atSave'), ['href.atSave', '/effetune.html']);
      assert.equal(window.location.href, 'features/measurement/measurement.html');
      assert.equal(
        calls.some(call => call[0] === 'console.warn' && /handed to the measurement page/.test(call[1])),
        pipelineHandoffReject
      );
    });
  }

  const order = [];
  await withAppModule({
    electronAPI: {
      async openFrequencyResponseMeasurement() {
        order.push('electron.openMeasurement');
        return { success: true };
      }
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const deps = createDependencies(calls);
    deps.savePipelineHandoff = async () => {
      order.push('pipelineHandoff.save');
      throw new Error('hand-off failed');
    };
    deps.audioManager.fadeOutOutputForTeardown = async () => { order.push('fade.out'); };
    const app = new mod.App(deps);

    await app.openFeaturePage('features/measurement/measurement.html');

    assert.deepEqual(order, ['pipelineHandoff.save', 'fade.out', 'electron.openMeasurement']);
  });
});

test('event listeners, output-device changes, relaunch, and command-line music coordinate app state', async () => {
  await withAppModule({
    pendingMusicFiles: [
      { path: 'C:\\Music\\one.MP4', byteLength: 3, name: 'one.MP4' },
      { path: 'C:\\Music\\two.wav', byteLength: 4, name: 'two.wav' }
    ],
    electronAPI: {
      platform: 'win32',
      async savePipelineStateToFile(state) {
        calls.push(['saveRiskState', state]);
      }
    },
    devices: [{ kind: 'audiooutput', deviceId: 'hdmi-new', label: 'HDMI' }]
  }, async ({ calls, document, mediaDevices, mod, timers, window }) => {
    window.electronIntegration = {
      isElectron: true,
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi-old', outputDeviceLabel: 'HDMI' };
      },
      audioPreferences: {}
    };
    window.electronAPI = {
      onIPC(channel, listener) {
        calls.push(['electronAPI.onIPC', channel]);
        this.listener = listener;
      },
      platform: 'win32',
      async savePipelineStateToFile(state) {
        calls.push(['saveRiskState', state]);
      },
      async relaunchApp() {
        calls.push(['relaunchApp']);
      }
    };
    const deps = createDependencies(calls, {
      currentSink: 'hdmi-old',
      pipelineA: [{ name: 'A' }],
      pipelineB: null,
      reapplyResult: false
    });
    let openedFiles = [];
    const createAudioPlayer = deps.uiManager.createAudioPlayer.bind(deps.uiManager);
    deps.uiManager.createAudioPlayer = (files, replace) => {
      openedFiles = files;
      return createAudioPlayer(files, replace);
    };
    window.pipelineManager = deps.pipelineManager;
    const app = new mod.App(deps);
    app.setupEventListeners();
    document.dispatch('keydown', { key: 'F1', preventDefault() { calls.push(['preventDefault']); } });
    assert.equal(calls.some(call => call[0] === 'preventDefault'), true);
    document.hidden = false;
    app.audioManager.contextManager.resumeAudioContext = () => calls.push(['audioContext.resume']);
    document.dispatch('visibilitychange');
    assert.equal(calls.some(call => call[0] === 'audioContext.resume'), true);
    assert.equal(mediaDevices.listener instanceof Function, true);

    app._preferredDeviceWasAbsent = true;
    await app.handleOutputDeviceChange();
    assert.equal(calls.some(call => call[0] === 'io.reapplyOutputDevice'), true);
    assert.equal(calls.some(call => call[0] === 'audio.reset'), true);

    app._appStartTime = Date.now() - 20000;
    window.electronAPI.platform = 'darwin';
    app._preferredDeviceWasAbsent = true;
    await app.handleOutputDeviceChange();
    assert.equal(calls.some(call => call[0] === 'relaunchApp'), true);

    app._lastHdmiReconnectResetTime = Date.now();
    await app._doMacosRelaunch();

    await app.processCommandLineArguments();
    await flushMicrotasks();
    await flushMicrotasks();
    await runTimers(timers);
    assert.equal(calls.some(call => call[0] === 'ui.createAudioPlayer'), true);
    assert.equal(openedFiles[0].name, 'one.MP4');
    assert.equal(openedFiles[0].byteLength, 3);
    assert.deepEqual(window.pendingMusicFiles, []);
  });
});

test('app helpers handle startup guards and UI/event fallbacks', async () => {
  await withAppModule({}, async ({ calls, document, mod, timers, window }) => {
    window.electronIntegration = { isElectron: true };
    window.electronAPI = {
      async savePipelineStateToFile() {
        return { success: false, error: 'save failed' };
      }
    };
    window.audioManager = null;
    window.pipelineManager = null;
    assert.equal(mod.getPipelineStateForSave(), null);
    window.audioManager = { getCurrentPipeline: () => [] };
    window.pipelineManager = { core: { getSerializablePluginState: plugin => plugin } };
    assert.equal(mod.getPipelineStateForSave(), null);
    await mod.writePipelineStateToFile();
    window.audioManager = { getCurrentPipeline: () => [{ name: 'A' }] };
    await mod.writePipelineStateToFile();
    window.electronAPI.savePipelineStateToFile = async () => { throw new Error('write failed'); };
    await mod.writePipelineStateToFile();

    window.electronAPI = null;
    assert.equal(await mod.loadPipelineState(), null);
    document.elementsById.delete('app-version');
    await mod.displayAppVersion();
    document.elementsById.set('app-version', createElement(document, 'span'));
    window.electronIntegration = { isElectron: false };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('fetch failed'); };
    await mod.displayAppVersion();
    globalThis.fetch = originalFetch;

    const deps = createDependencies(calls);
    const app = new mod.App(deps);
    await app.showUpdateNotification({ version: '2.0.0', url: 'https://example.test/release' });
    assert.equal(document.body.children.some(child => child.className === 'update-notification'), true);
    document.updateNotification = { className: 'update-notification' };
    await app.showUpdateNotification({ version: '2.0.1', url: 'https://example.test/release2' });
    document.updateNotification = null;
    document.whatsThis = null;
    await app.showUpdateNotification({ version: '2.0.2', url: 'https://example.test/release3' });

    deps.audioManager.audioContext = { sampleRate: 44100 };
    app.hasAudioError = true;
    window.uiManager = deps.uiManager;
    app.handleErrors();
    await runTimers(timers);
    assert.equal(calls.some(call => call[0] === 'ui.setError' && call[1] === 'error.lowSampleRate'), true);
  });
});

test('timeout initialization and output-device fallback paths keep startup recoverable', async () => {
  await withAppModule({
    document: { hidden: true },
    devices: []
  }, async ({ calls, mod, timers, window }) => {
    window.electronIntegration = {
      isElectron: true,
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'gone', outputDeviceLabel: 'Gone' };
      }
    };
    const deps = createDependencies(calls, { currentSink: 'gone' });
    const app = new mod.App(deps);
    const initializePromise = app.initialize();
    await flushAndRunTimers(timers);
    await initializePromise;
    assert.equal(app.initialized, true);

    await app.handleOutputDeviceChange();
    assert.equal(timers.some(timer => timer.delay === 3000), true);
    await runTimers(timers);
    assert.equal(calls.some(call => call[0] === 'audio.reset'), true);

    window.electronAPI = {
      async savePipelineStateToFile(state) {
        calls.push(['risk.savePipelineStateToFile', state]);
      }
    };
    await app._savePipelineStateBeforeRisk();
    assert.equal(calls.some(call => call[0] === 'core.serialize'), true);

    window.electronIntegration.loadAudioPreferences = async () => { throw new Error('prefs failed'); };
    await app._handleOutputDeviceChangeImpl();
    window.electronIntegration.loadAudioPreferences = async () => ({});
    await app._handleOutputDeviceChangeImpl();
  });

  await withAppModule({
    enumerateReject: true
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'id' };
      }
    };
    const app = new mod.App(createDependencies(calls));
    await app.handleOutputDeviceChange();
    assert.equal(calls.some(call => call[0] === 'console.warn'), true);
  });
});

test('initialization recovers from startup readiness and config failures', async () => {
  await withAppModule({
    document: { hidden: false },
    appConfig: { startMinimized: true },
    electronAPI: {
      async loadConfig() {
        return { success: true, config: { startMinimized: true } };
      },
      signalReadyForMusicFiles() {},
      async signalReadyForUpdates() {
        throw new Error('updates failed');
      }
    }
  }, async ({ calls, mod, timers, window }) => {
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => false };
    window.appConfig = { startMinimized: true };
    const app = new mod.App(createDependencies(calls));
    const initializePromise = app.initialize();
    await flushAndRunTimers(timers);
    await initializePromise;
    await flushMicrotasks();
    assert.equal(app.initialized, true);
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error signaling ready for updates:'), true);
  });

  await withAppModule({
    electronAPI: {
      async loadConfig() {
        throw new Error('config unavailable');
      }
    }
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => false };
    const app = new mod.App(createDependencies(calls));
    await app.initialize();
    assert.equal(app.initialized, true);
  });
});

test('pipeline restoration ignores obsolete splash state and honors shared URL payloads', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    window.isFirstLaunch = true;
    const app = new mod.App(createDependencies(calls));
    assert.equal(await app.initializeAndBuildPipeline(), true);
    assert.equal(calls.some(call => call[0] === 'audio.setCurrentPipeline'), true);
  });

  await withAppModule({ forceSkip: true }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App(createDependencies(calls));
    assert.equal(await app.initializeAndBuildPipeline(), false);
    assert.equal(window.__FORCE_SKIP_PIPELINE_STATE_LOAD, false);
  });

  await withAppModule({
    originalPipelineStateLoaded: false
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App(createDependencies(calls, {
      urlState: {
        pipelineA: [{ name: 'RouteA', enabled: true, inputBus: 0, outputBus: 1, channel: 'L', parameters: { gain: 1 } }],
        pipelineB: [{ name: 'RouteB', enabled: false, inputBus: 1, outputBus: 0, channel: 'R', parameters: { gain: 2 } }]
      }
    }));
    assert.equal(await app.initializeAndBuildPipeline(), true);
    assert.equal(calls.some(call => call[0] === 'audio.setCurrentPipeline' && call[1] === 'A'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App(createDependencies(calls, {
      urlState: [{ name: 'SingleRoute', enabled: true, inputBus: 0, outputBus: 1, channel: 'M', parameters: { gain: 3 } }]
    }));
    assert.equal(await app.initializeAndBuildPipeline(), true);
    assert.equal(calls.some(call => call[0] === 'pluginManager.createPlugin' && call[1] === 'SingleRoute'), true);
  });
});

test('initializeAndBuildPipeline applies Web startup config after shared URL priority', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls, {
        localState: [{ name: 'SavedLocal', enabled: true, parameters: {} }]
      }),
      loadStartupConfig: async () => ({ pipelineStartup: 'default' })
    });
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'ui.loadPipelineStateFromLocalStorage'), false);
    assert.equal(calls.some(call => call[0] === 'pluginManager.createPlugin' && call[1] === 'Volume'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls, {
        localState: [{ name: 'SavedLocal', enabled: true, parameters: {} }]
      }),
      loadStartupConfig: async () => ({ pipelineStartup: 'last' })
    });
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'ui.loadPipelineStateFromLocalStorage'), true);
    assert.equal(calls.some(call => call[0] === 'pluginManager.createPlugin' && call[1] === 'SavedLocal'), true);
  });

  await withAppModule({ search: '?dbt=share' }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls, {
        presets: { WebStartup: { name: 'WebStartup' } }
      }),
      loadStartupConfig: async () => ({ pipelineStartup: 'preset', startupPreset: 'WebStartup' })
    });
    assert.equal(await app.initializeAndBuildPipeline(), true);
    assert.equal(calls.some(call => call[0] === 'presetManager.loadPreset' && call[1] === 'WebStartup'), true);
    assert.equal(calls.some(call => call[0] === 'ui.parsePipelineState'), true);
    assert.equal(calls.some(call => call[0] === 'dbt.restoreFromShare' && call[1] === 'share'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls, {
        urlState: [{ name: 'SharedUrl', enabled: true, parameters: {} }],
        localState: [{ name: 'SavedLocal', enabled: true, parameters: {} }],
        presets: { WebStartup: { name: 'WebStartup' } }
      }),
      loadStartupConfig: async () => ({ pipelineStartup: 'preset', startupPreset: 'WebStartup' })
    });
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'presetManager.loadPreset'), false);
    assert.equal(calls.some(call => call[0] === 'ui.loadPipelineStateFromLocalStorage'), false);
    assert.equal(calls.some(call => call[0] === 'pluginManager.createPlugin' && call[1] === 'SharedUrl'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: false };
    const app = new mod.App({
      ...createDependencies(calls, { presets: {} }),
      loadStartupConfig: async () => ({ pipelineStartup: 'preset', startupPreset: 'Missing' })
    });
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'console.warn'), true);
    assert.equal(calls.some(call => call[0] === 'ui.setError' && call[1] === "Startup preset 'Missing' not found"), true);
    assert.equal(calls.some(call => call[0] === 'ui.loadPipelineStateFromLocalStorage'), false);
    assert.equal(calls.some(call => call[0] === 'pluginManager.createPlugin' && call[1] === 'Volume'), true);
  });
});

test('initializeAndBuildPipeline handles command-line preset success and malformed files', async () => {
  await withAppModule({
    originalPipelineStateLoaded: true
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    window.electronAPI = {
      async getCommandLinePresetFile() {
        throw new Error('preset path failed');
      }
    };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => ({ pipelineStartup: 'default' })
    });
    await app.initializeAndBuildPipeline();
    assert.equal(window.ORIGINAL_PIPELINE_STATE_LOADED, false);
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error getting command line preset file:'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App({
      ...createDependencies(calls),
      loadStartupConfig: async () => {
        throw new Error('startup config failed');
      }
    });
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error loading config for startup preset:'), true);
  });

  await withAppModule({
    originalPipelineStateLoaded: true
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    window.electronAPI = {
      async getCommandLinePresetFile() {
        calls.push(['getCommandLinePresetFile']);
        return 'C:\\Presets\\Object.effetune_preset';
      },
      async readFile() {
        return {
          success: true,
          content: JSON.stringify({ pipeline: [{ name: 'Object', enabled: true, parameters: {} }] })
        };
      }
    };
    window.require = () => {
      return {
        basename() {
          return 'Object';
        }
      };
    };
    const deps = createDependencies(calls, {
      audioPlayer: {
        contextManager: {
          connectToAudioContext() {
            throw new Error('reconnect failed');
          }
        }
      },
      workletDisconnectReject: true
    });
    const app = new mod.App(deps);
    assert.equal(await app.initializeAndBuildPipeline(), true);
    const loadedPreset = calls.find(call => call[0] === 'ui.loadPreset')?.[1];
    assert.equal(window.ORIGINAL_PIPELINE_STATE_LOADED, false);
    assert.equal(loadedPreset.name, 'Object');
    assert.deepEqual(loadedPreset.pipeline, [{ name: 'Object', enabled: true, parameters: {} }]);
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error reconnecting audio player:'), true);
  });

  const presetFailureCases = [
    {
      name: 'read failure',
      content: null,
      result: { success: false, error: 'read failed' }
    },
    {
      name: 'parse failure',
      content: '{not-json',
      result: null
    },
    {
      name: 'unknown format',
      content: JSON.stringify({ plugins: [] }),
      result: null
    }
  ];
  for (const presetCase of presetFailureCases) {
    await withAppModule({
      pendingPresetFilePath: `${presetCase.name}.effetune_preset`,
      electronAPI: {
        async readFile() {
          return presetCase.result ?? { success: true, content: presetCase.content };
        }
      }
    }, async ({ calls, mod, window }) => {
      window.electronIntegration = { isElectron: true };
      const app = new mod.App({
        ...createDependencies(calls),
        loadStartupConfig: async () => ({ pipelineStartup: 'default' })
      });
      await app.initializeAndBuildPipeline();
      assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error loading preset file:'), true);
    });
  }
});

test('initializeAndBuildPipeline handles configured startup presets and pending preset recovery', async () => {
  await withAppModule({
    originalPipelineStateLoaded: false
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App({
      ...createDependencies(calls, {
        presets: { Startup: { name: 'Startup' } },
        workletDisconnectReject: true
      }),
      loadStartupConfig: async () => ({ pipelineStartup: 'preset', startupPreset: 'Startup' })
    });
    assert.equal(await app.initializeAndBuildPipeline(), true);
    assert.equal(window.ORIGINAL_PIPELINE_STATE_LOADED, false);
    assert.equal(calls.some(call => call[0] === 'presetManager.loadPreset' && call[1] === 'Startup'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App({
      ...createDependencies(calls, { presets: {} }),
      loadStartupConfig: async () => ({ pipelineStartup: 'preset', startupPreset: 'Missing' })
    });
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'console.warn'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true };
    const app = new mod.App({
      ...createDependencies(calls, { presets: { Broken: { name: 'Broken' } }, loadPresetReject: true }),
      loadStartupConfig: async () => ({ pipelineStartup: 'preset', startupPreset: 'Broken' })
    });
    await app.initializeAndBuildPipeline();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error loading startup preset:'), true);
  });

  await withAppModule({
    originalPipelineStateLoaded: true,
    search: '?dbt=broken'
  }, async ({ calls, mod, timers, window }) => {
    window.electronIntegration = { isElectron: true };
    window.pendingPresetName = 'Pending';
    window.pendingTrayPresetName = 'Tray';
    const deps = createDependencies(calls, {
      urlState: [{ name: 'Fail', enabled: true, parameters: {}, inputBus: 0, outputBus: 1, channel: 'L' }],
      throwPluginNames: ['Fail', 'Volume', 'Level Meter'],
      workletDisconnectReject: true,
      rebuildRejectOnce: true,
      dbtReject: true
    });
    window.pipelineManager = deps.pipelineManager;
    const app = new mod.App({
      ...deps,
      loadStartupConfig: async () => ({}),
      loadPipelineState: async () => {
        throw new Error('state load failed');
      }
    });
    const pipelinePromise = app.initializeAndBuildPipeline();
    await flushAndRunTimers(timers);
    assert.equal(await pipelinePromise, true);
    const rebuildAttempts = calls.filter(call => call[0] === 'audio.rebuildPipeline' && call[1] === true);
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Error loading pipeline state:'), true);
    assert.equal(rebuildAttempts.length >= 2, true);
    assert.equal(calls.some(call => call[0] === 'presetManager.loadPreset' && call[1] === 'Pending'), true);
    assert.equal(calls.some(call => call[0] === 'presetManager.loadPreset' && call[1] === 'Tray'), true);
    assert.equal(window.pendingPresetName, null);
    assert.equal(window.pendingTrayPresetName, null);
  });
});

test('event listeners and update notifications stay recoverable', async () => {
  await withAppModule({}, async ({ calls, document, mediaDevices, mod, window }) => {
    const deps = createDependencies(calls);
    const app = new mod.App(deps);
    app.setupEventListeners();
    await window.electronAPI.listeners.get('update-available')({
      version: 'Version 2.1.0',
      url: 'https://example.test/update'
    });
    const notice = document.body.children.find(child => child.className === 'update-notification');
    assert.equal(notice.children[0].textContent, 'New Version 2.1.0 available.');
    window.electronAPI.openExternal = url => calls.push(['openExternal', url]);
    notice.children[0].click();
    assert.equal(calls.some(call => call[0] === 'openExternal'), true);
    document.updateNotification = null;
    window.uiManager = {
      t(key, params) {
        calls.push(['translate', key, params.version]);
        return `Translated ${params.version}`;
      }
    };
    await app.showUpdateNotification({ version: '3.0.2', url: 'https://example.test/translated' });
    const translatedNotice = document.body.children.filter(child => child.className === 'update-notification').at(-1);
    assert.equal(translatedNotice.children[0].textContent, 'Translated 3.0.2');
    window.electronAPI = null;
    document.updateNotification = null;
    await app.showUpdateNotification({ version: '3.0.1', url: 'https://example.test/web' });
    document.body.children.filter(child => child.className === 'update-notification').at(-1).children[0].click();
    assert.equal(calls.some(call => call[0] === 'window.open' && call[1] === 'https://example.test/web'), true);

    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'device' };
      }
    };
    mediaDevices.listener();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0] === 'enumerateDevices'), true);

    window.electronIntegration = null;
    await app.handleOutputDeviceChange();
    window.electronIntegration = { isElectronEnvironment: () => true, async loadAudioPreferences() { return { outputDeviceId: 'id' }; } };
    app._deviceChangeInProgress = true;
    await app.handleOutputDeviceChange();
    app._deviceChangeInProgress = false;

    // A change arriving mid-run is re-evaluated once after the run finishes.
    let runs = 0;
    app._handleOutputDeviceChangeImpl = async () => {
      runs += 1;
      if (runs === 1) {
        await app.handleOutputDeviceChange();
        await app.handleOutputDeviceChange();
      }
    };
    await app.handleOutputDeviceChange();
    assert.equal(runs, 2);
    assert.equal(app._deviceChangeInProgress, false);
  });
});

test('update notification offers installer download only on supported Electron builds', async () => {
  const document = createDocument();
  const calls = [];
  let finishDownload;
  const windowRef = {
    electronAPI: {
      openExternal(url) {
        calls.push(['openExternal', url]);
      },
      downloadUpdate() {
        calls.push(['downloadUpdate']);
        return new Promise(resolve => {
          finishDownload = resolve;
        });
      }
    },
    uiManager: {
      t(key, params) {
        const messages = {
          'ui.newVersionAvailable': `Version ${params?.version}`,
          'ui.downloadUpdate': 'Localized download',
          'ui.downloadUpdateTitle': 'Localized restart notice',
          'ui.downloadingUpdate': 'Localized downloading'
        };
        return messages[key] ?? key;
      },
      setError(key, isError) {
        calls.push(['setError', key, isError]);
      }
    }
  };

  const unsupported = createUpdateNotification({
    version: '2.10.0',
    url: 'https://example.test/release',
    autoUpdateSupported: false
  }, { documentRef: document, windowRef });
  assert.equal(unsupported.children.length, 1);

  const withoutApi = createUpdateNotification({
    version: '2.10.0',
    url: 'https://example.test/release',
    autoUpdateSupported: true
  }, { documentRef: document, windowRef: { uiManager: windowRef.uiManager } });
  assert.equal(withoutApi.children.length, 1);

  const notification = createUpdateNotification({
    version: '2.10.0',
    url: 'https://example.test/release',
    autoUpdateSupported: true
  }, { documentRef: document, windowRef });
  assert.equal(notification.children.length, 2);
  assert.equal(notification.children[0].textContent, 'Version 2.10.0');
  assert.equal(notification.children[1].textContent, '');
  assert.match(notification.children[1].innerHTML, /<svg\b[^>]*aria-hidden="true"/);
  assert.equal(notification.children[1].title, 'Localized download\nLocalized restart notice');
  assert.equal(notification.children[1].getAttribute('aria-label'), 'Localized download');
  assert.equal(notification.children[1].getAttribute('aria-description'), 'Localized restart notice');

  notification.children[0].click();
  assert.deepEqual(calls[0], ['openExternal', 'https://example.test/release']);

  const downloadButton = notification.children[1];
  downloadButton.click();
  downloadButton.click();
  assert.equal(downloadButton.disabled, true);
  assert.equal(downloadButton.textContent, '');
  assert.equal(downloadButton.title, 'Localized downloading');
  assert.equal(downloadButton.getAttribute('aria-label'), 'Localized downloading');
  assert.equal(calls.filter(call => call[0] === 'downloadUpdate').length, 1);

  finishDownload({ success: false });
  await flushMicrotasks();
  assert.equal(downloadButton.disabled, false);
  assert.equal(downloadButton.textContent, '');
  assert.equal(downloadButton.title, 'Localized download\nLocalized restart notice');
  assert.equal(downloadButton.getAttribute('aria-label'), 'Localized download');
  assert.deepEqual(calls.at(-1), ['setError', 'ui.updateDownloadFailed', true]);
});

test('app activation and user interaction resume power-managed audio through one route-aware entry point', async () => {
  await withAppModule({ pointerEventSupported: true }, async ({ calls, document, mod, window }) => {
    const deps = createDependencies(calls);
    deps.audioManager.powerPolicyController = {
      enabled: true,
      handlePageLifecycleEvent(type, detail) {
        calls.push(['power.lifecycle', type, detail.hidden]);
      },
      requestResumeFromUserInteraction() {
        calls.push(['power.resumeFromInteraction']);
        return Promise.resolve(true);
      }
    };
    const app = new mod.App(deps);
    app.setupEventListeners();

    document.dispatch('pointerdown', { pointerType: 'touch' });
    assert.equal(calls.filter(call => call[0] === 'power.resumeFromInteraction').length, 0);
    document.dispatch('pointerup', { pointerType: 'touch' });
    document.dispatch('touchend');
    assert.equal(calls.filter(call => call[0] === 'power.resumeFromInteraction').length, 1);
    document.dispatch('pointerdown', { pointerType: 'mouse' });
    document.dispatch('pointerup', { pointerType: 'mouse' });
    document.dispatch('keydown', { key: 'x' });
    window.dispatch('focus');
    document.hidden = true;
    document.dispatch('visibilitychange');
    document.hidden = false;
    document.dispatch('visibilitychange');
    document.dispatch('resume');
    window.dispatch('pageshow', { persisted: true });
    await flushMicrotasks();

    assert.equal(calls.filter(call => call[0] === 'power.resumeFromInteraction').length, 7);
    assert.deepEqual(calls.filter(call => call[0] === 'power.lifecycle').map(call => call[1]), [
      'startup',
      'visibilitychange',
      'visibilitychange',
      'resume',
      'pageshow'
    ]);
  });
});

test('Windows resume is forwarded while hidden and interaction recovery belongs to the power controller', async () => {
  let onSystemResume;
  await withAppModule({ electronAPI: { onSystemResume(callback) { onSystemResume = callback; } } },
    async ({ calls, document, mod }) => {
      const deps = createDependencies(calls);
      deps.audioManager.needsSystemResumeRecovery = false;
      deps.audioManager.handleSystemResume = async () => {
        calls.push(['audio.systemResume']);
        return '';
      };
      deps.audioManager.recoverFromSystemResume = () => assert.fail('App must use the common activation path');
      deps.audioManager.powerPolicyController = {
        enabled: true,
        requestResumeFromUserInteraction: async () => { calls.push(['power.resumeFromInteraction']); }
      };
      const app = new mod.App(deps);
      app.setupEventListeners();
      document.hidden = true;
      onSystemResume();
      await flushMicrotasks();
      assert.equal(calls.some(call => call[0] === 'audio.systemResume'), true);
      assert.equal(calls.some(call => call[0] === 'power.resumeFromInteraction'), false);
      document.hidden = false;
      deps.audioManager.needsSystemResumeRecovery = true;
      document.dispatch('keydown');
      await flushMicrotasks();
      const activationIndex = calls.findIndex(call => call[0] === 'power.resumeFromInteraction');
      assert.ok(activationIndex >= 0);
      assert.equal(calls.some(call => call[0] === 'location.reload'), false);

      deps.audioManager.powerPolicyController.requestResumeFromUserInteraction = async () => {
        throw new Error('deferred recovery failed');
      };
      document.dispatch('keydown');
      await flushMicrotasks();
      assert.ok(calls.some(call => call[0] === 'ui.setError' && call[1] === 'error.audioResetFailed'));

      deps.audioManager.handleSystemResume = async () => 'Audio Error: internal device error';
      onSystemResume();
      await flushMicrotasks();
      assert.ok(calls.some(call => call[0] === 'ui.setError' && call[1] === 'error.audioResetFailed'));
      deps.audioManager.handleSystemResume = async () => { throw new Error('native failure'); };
      onSystemResume();
      await flushMicrotasks();
      assert.ok(calls.some(call => call[0] === 'console.warn' &&
        call[1] === 'Audio recovery after system resume failed:'));
    });
});

test('disabled-policy interactions retry recovery through the shared context boundary', async () => {
  await withAppModule({}, async ({ calls, document, mod }) => {
    const deps = createDependencies(calls);
    deps.audioManager.powerPolicyController = { enabled: false };
    deps.audioManager.needsSystemResumeRecovery = true;
    deps.audioManager.audioContext = { state: 'running', resume() { assert.fail('raw context resume'); } };
    let resumes = 0;
    deps.audioManager.contextManager.resumeAudioContext = async () => {
      if (++resumes === 1) throw new Error('recovery failed');
      deps.audioManager.needsSystemResumeRecovery = false;
    };
    new mod.App(deps).setupEventListeners();
    document.hidden = false;
    document.dispatch('keydown');
    await flushMicrotasks();
    assert.equal(resumes, 1);
    assert.ok(calls.some(call => call[0] === 'ui.setError' && call[1] === 'error.audioResetFailed'));
    document.dispatch('keydown');
    await flushMicrotasks();
    assert.equal(resumes, 2);
    assert.equal(deps.audioManager.needsSystemResumeRecovery, false);
  });
});

test('app uses touchend as the audio-resume fallback without Pointer Events', async () => {
  await withAppModule({}, async ({ calls, document, mod }) => {
    const deps = createDependencies(calls);
    deps.audioManager.powerPolicyController = {
      enabled: true,
      handlePageLifecycleEvent() {},
      requestResumeFromUserInteraction() {
        calls.push(['power.resumeFromInteraction']);
        return Promise.resolve(true);
      }
    };
    const app = new mod.App(deps);
    app.setupEventListeners();

    document.dispatch('pointerup', { pointerType: 'touch' });
    assert.equal(calls.filter(call => call[0] === 'power.resumeFromInteraction').length, 0);
    document.dispatch('touchend');
    assert.equal(calls.filter(call => call[0] === 'power.resumeFromInteraction').length, 1);
  });
});

test('output-device fallbacks handle reset, retry, and no-op paths', async () => {
  await withAppModule({
    devices: [{ kind: 'audiooutput', deviceId: 'found', label: 'Found' }]
  }, async ({ calls, mod, window }) => {
    let audioDriver = 'wasapi';
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { audioDriver, outputDeviceId: 'found', outputDeviceLabel: 'Found' };
      }
    };
    const app = new mod.App(createDependencies(calls, { currentSink: undefined }));
    // A saved native-driver device is left for the reload instead of being reconciled here.
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'audio.reset'), false);
    audioDriver = 'standard';
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'audio.reset'), true);
  });

  const reconnectDevices = [];
  await withAppModule({
    devices: reconnectDevices
  }, async ({ calls, mod, timers, window }) => {
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi', outputDeviceLabel: 'HDMI' };
      }
    };
    const app = new mod.App(createDependencies(calls, { currentSink: 'hdmi' }));
    await app._handleOutputDeviceChangeImpl();
    reconnectDevices.push({ kind: 'audiooutput', deviceId: 'new-hdmi', label: 'HDMI' });
    await runTimers(timers);
    assert.equal(calls.some(call => call[0] === 'audio.reset'), false);
  });

  await withAppModule({
    enumerateDevices: (() => {
      let count = 0;
      return async () => {
        count += 1;
        if (count === 1) return [];
        throw new Error('second enumerate failed');
      };
    })()
  }, async ({ calls, mod, timers, window }) => {
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi', outputDeviceLabel: 'HDMI' };
      }
    };
    const app = new mod.App(createDependencies(calls, { currentSink: 'hdmi' }));
    await app._handleOutputDeviceChangeImpl();
    await flushAndRunTimers(timers);
    assert.equal(calls.filter(call => call[0] === 'enumerateDevices').length, 2);
  });

  await withAppModule({
    devices: []
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi', outputDeviceLabel: 'HDMI' };
      }
    };
    const app = new mod.App(createDependencies(calls, { currentSink: 'other' }));
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'audio.reset'), false);
  });
});

test('output-device fallbacks handle debounce, context sink, and reset failures', async () => {
  await withAppModule({
    devices: []
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi', outputDeviceLabel: 'HDMI' };
      }
    };
    const app = new mod.App(createDependencies(calls, { currentSink: 'hdmi' }));
    app._disconnectDebounceTimer = 77;
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'clearTimeout' && call[1] === 77), true);
  });

  await withAppModule({
    devices: [{ kind: 'audiooutput', deviceId: 'ctx-new', label: 'Context' }]
  }, async ({ calls, mod, window }) => {
    window.electronAPI = { platform: 'win32' };
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'ctx-new', outputDeviceLabel: 'Context' };
      }
    };
    const app = new mod.App(createDependencies(calls, {
      audioContextSinkMode: true,
      contextSink: 'ctx-old'
    }));
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'io.reapplyOutputDevice' && call[1] === 'ctx-new'), true);
  });

  await withAppModule({
    devices: []
  }, async ({ calls, mod, timers, window }) => {
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi', outputDeviceLabel: 'HDMI' };
      }
    };
    const app = new mod.App(createDependencies(calls, {
      currentSink: 'hdmi',
      resetReject: true
    }));
    await app._handleOutputDeviceChangeImpl();
    await flushAndRunTimers(timers);
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === '[disconnectDebounce] reset failed:'), true);
  });
});

test('device reconnect paths choose platform-specific reset or relaunch behavior', async () => {
  await withAppModule({
    devices: [{ kind: 'audiooutput', deviceId: 'hdmi', label: 'HDMI' }]
  }, async ({ calls, mod, window }) => {
    window.electronAPI = { platform: 'darwin' };
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi', outputDeviceLabel: 'HDMI' };
      }
    };
    const app = new mod.App(createDependencies(calls, { currentSink: 'old' }));
    app._disconnectDebounceTimer = 99;
    app._preferredDeviceWasAbsent = true;
    app._appStartTime = Date.now() - 20000;
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'clearTimeout' && call[1] === 99), true);
  });

  await withAppModule({
    devices: [{ kind: 'audiooutput', deviceId: 'hdmi', label: 'HDMI' }]
  }, async ({ calls, mod, window }) => {
    window.electronAPI = { platform: 'win32' };
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'hdmi', outputDeviceLabel: 'HDMI' };
      }
    };
    const app = new mod.App(createDependencies(calls, {
      currentSink: 'old',
      reapplyResult: false,
      resetReject: true
    }));
    app._preferredDeviceWasAbsent = true;
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === '[handleOutputDeviceChange] reset(null) after reapply failure threw:'), true);
  });

  await withAppModule({
    devices: [{ kind: 'audiooutput', deviceId: 'new', label: 'New' }]
  }, async ({ calls, mod, window }) => {
    window.electronAPI = { platform: 'darwin', async relaunchApp() { calls.push(['relaunchApp.mismatch']); } };
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'new', outputDeviceLabel: 'New' };
      }
    };
    const app = new mod.App(createDependencies(calls, { currentSink: 'old', reapplyResult: false }));
    app._appStartTime = Date.now() - 20000;
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'relaunchApp.mismatch'), true);
  });

  await withAppModule({
    devices: [{ kind: 'audiooutput', deviceId: 'new', label: 'New' }]
  }, async ({ calls, mod, window }) => {
    window.electronAPI = { platform: 'win32' };
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'new', outputDeviceLabel: 'New' };
      }
    };
    const app = new mod.App(createDependencies(calls, {
      currentSink: 'old',
      reapplyResult: false,
      resetReject: true
    }));
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === '[handleOutputDeviceChange] reset(null) after reapply failure threw:'), true);
  });

  await withAppModule({
    devices: [{ kind: 'audiooutput', deviceId: 'new', label: 'New' }]
  }, async ({ calls, mod, window }) => {
    window.electronAPI = { platform: 'win32' };
    window.electronIntegration = {
      isElectronEnvironment: () => true,
      async loadAudioPreferences() {
        return { outputDeviceId: 'new', outputDeviceLabel: 'New' };
      }
    };
    const app = new mod.App(createDependencies(calls, {
      currentSink: 'old',
      reapplyResult: false
    }));
    await app._handleOutputDeviceChangeImpl();
    assert.equal(calls.some(call => call[0] === 'audio.reset'), true);
  });
});

test('pipeline save callers share the normalized full-pipeline payload', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    for (const [currentPipeline, expectedCurrentPipeline] of [
      ['A', 'A'],
      ['B', 'B'],
      ['invalid', 'A']
    ]) {
      const savedStates = [];
      window.electronAPI = {
        async savePipelineStateToFile(state) {
          savedStates.push(state);
        },
        async relaunchApp() {}
      };
      const deps = createDependencies(calls, {
        pipelineA: [{ name: 'A' }],
        pipelineB: [{ name: 'B' }]
      });
      const app = new mod.App(deps);
      app.audioManager.currentPipeline = currentPipeline;

      const featureNavigationState = app.getPipelineStateForFeatureNavigation();
      await app._savePipelineStateBeforeRisk();
      app._appStartTime = Date.now() - 20000;
      app._lastHdmiReconnectResetTime = 0;
      await app._doMacosRelaunch();

      const expectedState = {
        pipelineA: [{ name: 'A' }],
        pipelineB: [{ name: 'B' }],
        currentPipeline: expectedCurrentPipeline
      };
      assert.deepEqual(featureNavigationState, expectedState);
      assert.deepEqual(savedStates, [expectedState, expectedState]);
    }
  });
});

test('macOS relaunch save paths recover from missing or failing APIs', async () => {
  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronAPI = {
      async savePipelineStateToFile() {
        throw new Error('risk save failed');
      }
    };
    const deps = createDependencies(calls, { pipelineA: [{ name: 'A' }] });
    window.pipelineManager = deps.pipelineManager;
    const app = new mod.App(deps);
    await app._savePipelineStateBeforeRisk();
    assert.equal(calls.some(call => call[0] === 'console.warn' && call[1] === '[savePipelineStateBeforeRisk] state save failed (continuing):'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronAPI = {};
    const app = new mod.App(createDependencies(calls));
    window.pipelineManager = null;
    app._appStartTime = Date.now();
    await app._doMacosRelaunch();
    app._appStartTime = Date.now() - 20000;
    app._lastHdmiReconnectResetTime = 0;
    await app._doMacosRelaunch();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === '[_doMacosRelaunch] pipelineManager.core unavailable — skipping pipeline save before relaunch'), true);
    assert.equal(calls.some(call => call[0] === 'location.reload'), true);
  });

  await withAppModule({}, async ({ calls, mod, window }) => {
    window.electronAPI = {
      async savePipelineStateToFile() {
        throw new Error('save failed');
      },
      async relaunchApp() {
        throw new Error('relaunch failed');
      }
    };
    const deps = createDependencies(calls, { pipelineA: [{ name: 'A' }] });
    window.pipelineManager = deps.pipelineManager;
    const app = new mod.App(deps);
    app._appStartTime = Date.now() - 20000;
    await app._doMacosRelaunch();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === '[_doMacosRelaunch] Failed to save pipeline state before relaunch — user work may be lost:'), true);
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === '[_doMacosRelaunch] relaunchApp failed, falling back to reload:'), true);
  });
});

test('command-line music and version fallbacks stay recoverable', async () => {
  await withAppModule({}, async ({ mod, window }) => {
    const app = new mod.App(createDependencies([]));
    window.electronIntegration = { isElectron: false };
    app.processCommandLineArguments();
  });

  await withAppModule({
    pendingMusicFiles: ['bad.wav'],
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true, audioPreferences: {} };
    const app = new mod.App(createDependencies(calls));
    app.processCommandLineArguments();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Initial music file admission returned no playable files'), true);
  });

  await withAppModule({
    pendingMusicFiles: [{ path: 'song.wav', byteLength: 3, name: 'song.wav' }]
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true, audioPreferences: {} };
    const deps = createDependencies(calls);
    deps.uiManager.createAudioPlayer = () => {
      throw new Error('player failed');
    };
    const app = new mod.App(deps);
    app.processCommandLineArguments();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Initial music playback setup diagnostic:'), true);
  });

  await withAppModule({
    pendingMusicFiles: ['throw.mp3'],
  }, async ({ calls, mod, window }) => {
    window.electronIntegration = { isElectron: true, audioPreferences: {} };
    const app = new mod.App(createDependencies(calls));
    app.processCommandLineArguments();
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0] === 'console.error' && call[1] === 'Initial music file admission returned no playable files'), true);
  });

  await withAppModule({}, async ({ document, mod, window }) => {
    const versionElement = document.getElementById('app-version');
    let shouldThrow = true;
    document.getElementById = id => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('dom failed');
      }
      return id === 'app-version' ? versionElement : null;
    };
    window.electronIntegration = { isElectron: false };
    await mod.displayAppVersion();
    assert.equal(versionElement.textContent, '');
  });
});

test('autoStartApplication starts bootstrap only when auto-start is enabled', async () => {
  await withAppModule({}, async ({ calls, document, mod, window }) => {
    const disabledResult = mod.autoStartApplication({
      windowRef: { __EFFECTUNE_DISABLE_APP_AUTO_START__: true },
      startApplicationFn() {
        throw new Error('disabled auto-start should not call bootstrap');
      }
    });
    assert.equal(disabledResult, null);

    class FakeApp {}
    const firstLaunchPromise = Promise.resolve(false);
    const enabledWindow = { __EFFECTUNE_DISABLE_APP_AUTO_START__: false };
    const enabledResult = mod.autoStartApplication({
      windowRef: enabledWindow,
      AppClass: FakeApp,
      firstLaunchPromise,
      startHeartbeat: page => calls.push(['testHeartbeat', page]),
      startApplicationFn(options) {
        calls.push([
          'startApplication',
          options.AppClass,
          options.firstLaunchPromise,
          options.windowRef
        ]);
        options.startHeartbeat('main-page');
        return 'started';
      }
    });

    assert.equal(enabledResult, 'started');
    assert.deepEqual(calls.find(call => call[0] === 'startApplication'), [
      'startApplication',
      FakeApp,
      firstLaunchPromise,
      enabledWindow
    ]);
    assert.equal(calls.some(call => call[0] === 'testHeartbeat' && call[1] === 'main-page'), true);

    window.__EFFECTUNE_DISABLE_APP_AUTO_START__ = false;
    window.electronIntegration = { isElectron: true, isElectronEnvironment: () => true };
    window.electronAPI.loadConfig = async () => ({ success: true, config: { startupView: 'library' } });

    const configuredResult = await mod.autoStartApplication({
      windowRef: window,
      AppClass: FakeApp,
      firstLaunchPromise: Promise.resolve(false),
      startHeartbeat: page => calls.push(['configuredHeartbeat', page]),
      async startApplicationFn(options) {
        options.windowRef.isFirstLaunch = false;
        await options.loadInitialConfigFn({ windowRef: options.windowRef, logger: console });
        return 'configured';
      }
    });

    assert.equal(configuredResult, 'configured');
    assert.equal(window.appConfig.startupView, 'library');
    assert.equal(window.electronIntegration.config.startupView, 'library');
    assert.equal(document.body.className.split(/\s+/).includes('view-library'), true);

    resetWebAppConfigRuntimeForTests();
    try {
      document.body.className = '';
      window.appConfig = null;
      window.electronIntegration = { isElectron: false, isElectronEnvironment: () => false };
      window.localStorage = {
        getItem(key) {
          return key === 'effetune_app_config' ? JSON.stringify({ startupView: 'library' }) : null;
        },
        setItem() {}
      };

      const webConfiguredResult = await mod.autoStartApplication({
        windowRef: window,
        AppClass: FakeApp,
        firstLaunchPromise: Promise.resolve(false),
        startHeartbeat: page => calls.push(['webConfiguredHeartbeat', page]),
        async startApplicationFn(options) {
          options.windowRef.isFirstLaunch = false;
          await options.loadInitialConfigFn({ windowRef: options.windowRef, logger: console });
          return 'web-configured';
        }
      });

      assert.equal(webConfiguredResult, 'web-configured');
      assert.equal(window.appConfig.startupView, 'library');
      assert.equal(window.electronIntegration.config.startupView, 'library');
      assert.equal(document.body.className.split(/\s+/).includes('view-library'), true);
    } finally {
      resetWebAppConfigRuntimeForTests();
    }
  });
});

test('Browser startup waits for presentation and the audio graph and preserves explicit startup requests', async () => {
  for (const [search, desktop, expected] of [['', true, true], ['?p=shared', true, false], ['', false, false]]) {
    await withAppModule({ search }, async ({ calls, mod, timers, window, document }) => {
      window.appConfig = { startupView: 'browser' };
      window.electronIntegration = { isElectron: desktop };
      window.electronAPI.signalReadyForPresentation = () => calls.push(['present']);
      if (desktop) window.electronAPI.browser = {};
      const app = new mod.App(createDependencies(calls));
      const pending = app.initialize();
      await flushAndRunTimers(timers);
      await pending;
      const names = calls.map(call => call[0]);
      assert.equal(names.includes('ui.showBrowserView'), expected);
      if (expected) {
        assert.equal(names.filter(name => name === 'ui.showBrowserView').length, 1);
        assert.ok(names.indexOf('ui.showBrowserView') > names.indexOf('audio.startPowerPolicyController'));
        assert.ok(names.indexOf('ui.showBrowserView') > names.indexOf('audio.fadeInOutputWhenReady'));
        assert.ok(names.indexOf('ui.showBrowserView') > names.indexOf('present'));
        assert.equal(document.body.className.split(/\s+/).includes('view-browser'), true);
      }
    });
  }
});
