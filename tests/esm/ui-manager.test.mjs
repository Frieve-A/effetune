import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { diagnosticDictionary, startDiagnosticRecording } from '../../js/diagnostics/diagnostic-log.js';
import { UIManager } from '../../js/ui-manager.js';
import { AudioPlayer } from '../../js/ui/audio-player.js';
import { VisualizerView } from '../../js/visualizer/visualizer-view.js';
import { getAnalyzerAudioFormat } from '../../js/pipeline-analyzer/pipeline-snapshot.js';
import { encodePipelineState, decodePipelineState, readPipelineParam } from '../../js/utils/pipeline-state-codec.js';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';

class FakeClassList {
  constructor(element) {
    this.element = element;
  }

  _tokens() {
    return new Set(String(this.element.className || '').split(/\s+/).filter(Boolean));
  }

  _write(tokens) {
    this.element.className = [...tokens].join(' ');
  }

  add(...items) {
    const tokens = this._tokens();
    items.forEach(item => tokens.add(item));
    this._write(tokens);
  }

  remove(...items) {
    const tokens = this._tokens();
    items.forEach(item => tokens.delete(item));
    this._write(tokens);
  }

  contains(item) {
    return this._tokens().has(item);
  }

  toggle(item, force) {
    const tokens = this._tokens();
    const shouldAdd = force === undefined ? !tokens.has(item) : Boolean(force);
    if (shouldAdd) tokens.add(item);
    else tokens.delete(item);
    this._write(tokens);
    return shouldAdd;
  }
}

class FakeElement {
  get parentElement() { return this.parentNode; }

  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.eventListeners = new Map();
    this.id = '';
    this.className = '';
    this.classList = new FakeClassList(this);
    this.style = {
      setProperty: (name, value) => {
        this.style[name] = value;
      }
    };
    this.dataset = {};
    this.textContent = '';
    this.value = '';
    this.href = '';
    this.target = '';
    this.title = '';
    this.type = '';
    this.accept = '';
    this.multiple = false;
    this.files = [];
    this.clicked = false;
    this.draggable = false;
    this.rect = { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 };
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    this.childNodes = this.children;
    this.ownerDocument.allElements.add(child);
    if (child.id) this.ownerDocument.elementsById.set(child.id, child);
    return child;
  }

  append(...nodes) {
    nodes.forEach(node => this.appendChild(node));
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index !== -1) {
      this.children.splice(index, 1);
      this.childNodes = this.children;
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  addEventListener(type, listener) {
    if (!this.eventListeners.has(type)) this.eventListeners.set(type, []);
    this.eventListeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    if (!this.eventListeners.has(type)) return;
    this.eventListeners.set(type, this.eventListeners.get(type).filter(candidate => candidate !== listener));
  }

  dispatch(type, event = {}) {
    const eventObject = {
      target: this,
      key: event.key,
      ctrlKey: Boolean(event.ctrlKey),
      shiftKey: Boolean(event.shiftKey),
      altKey: Boolean(event.altKey),
      metaKey: Boolean(event.metaKey),
      prevented: 0,
      stopped: 0,
      preventDefault() {
        this.prevented++;
      },
      stopPropagation() {
        this.stopped++;
      },
      ...event
    };
    const results = [];
    for (const listener of this.eventListeners.get(type) || []) {
      results.push(listener(eventObject));
    }
    return Promise.all(results).then(() => eventObject);
  }

  click() {
    this.clicked = true;
    return this.dispatch('click');
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  select() {
    this.selected = true;
  }

  setAttribute(name, value) {
    this[name] = String(value);
  }

  getBoundingClientRect() {
    return this.rect;
  }

  contains(target) {
    let current = target;
    while (current) {
      if (current === this) return true;
      current = current.parentNode;
    }
    return false;
  }

  matches(selector) {
    if (!selector) return false;
    if (selector === 'input, textarea') return this.tagName === 'INPUT' || this.tagName === 'TEXTAREA';
    if (selector === 'input[type="range"]') return this.tagName === 'INPUT' && this.type === 'range';
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) {
      return selector.slice(1).split('.').every(cls => this.classList.contains(cls));
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (current.matches?.(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const results = [];
    const visit = element => {
      for (const child of element.children) {
        if (matchesSelector(child, selector)) results.push(child);
        visit(child);
      }
    };
    visit(this);
    return results;
  }
}

function matchesSelector(element, selector) {
  if (selector === '.pipeline-header h2') {
    return element.tagName === 'H2' && element.parentNode?.classList?.contains('pipeline-header');
  }
  return element.matches(selector);
}

function createDocument() {
  const document = {
    allElements: new Set(),
    elementsById: new Map(),
    eventListeners: new Map(),
    body: null,
    documentElement: null,
    activeElement: null,
    createElement(tagName) {
      const element = new FakeElement(tagName, document);
      document.allElements.add(element);
      return element;
    },
    createTextNode(text) {
      const node = new FakeElement('#text', document);
      node.textContent = text;
      return node;
    },
    getElementById(id) {
      return document.elementsById.get(id) || null;
    },
    querySelector(selector) {
      return document.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      return [...document.allElements].filter(element => matchesSelector(element, selector));
    },
    addEventListener(type, listener) {
      if (!document.eventListeners.has(type)) document.eventListeners.set(type, []);
      document.eventListeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      if (!document.eventListeners.has(type)) return;
      document.eventListeners.set(
        type,
        document.eventListeners.get(type).filter(candidate => candidate !== listener)
      );
    },
    dispatch(type, event = {}) {
      const eventObject = {
        key: event.key,
        target: event.target ?? document.body,
        ctrlKey: Boolean(event.ctrlKey),
        shiftKey: Boolean(event.shiftKey),
        altKey: Boolean(event.altKey),
        metaKey: Boolean(event.metaKey),
        prevented: 0,
        preventDefault() {
          this.prevented++;
        },
        ...event
      };
      const results = [];
      for (const listener of document.eventListeners.get(type) || []) {
        results.push(listener(eventObject));
      }
      return { event: eventObject, results };
    },
    elementFromPoint() {
      return document.getElementById('pipelineList');
    }
  };
  document.body = document.createElement('body');
  document.documentElement = document.createElement('html');
  document.documentElement.clientWidth = 1920;
  return document;
}

function appendElement(document, parent, tagName, id, className = '') {
  const element = document.createElement(tagName);
  element.id = id || '';
  element.className = className;
  if (id) document.elementsById.set(id, element);
  parent.appendChild(element);
  return element;
}

function seedDocument(document) {
  const ids = [
    'errorDisplay', 'resetButton', 'shareButton', 'pluginList', 'pipelineList', 'pipelineLatency',
    'pipelineCpuUsage', 'pipelineCpuMeterFill', 'pipelineCpuValue',
    'pipelineEmpty', 'sampleRate', 'effectSearchButton', 'effectSearchInput',
    'effectSearchClearButton', 'availableEffectsTitle', 'tabSwitcher',
    'effectsTab', 'systemPresetsTab', 'userPresetsTab', 'pipeline',
    'pipelinePresetButton',
    'openMusicButton', 'undoButton', 'redoButton', 'cutButton', 'copyButton',
    'pasteButton', 'pipelineToggleButton', 'pipelineMenuButton', 'pipelineMenu',
    'copyAToBButton', 'copyBToAButton', 'doubleBlindTestButton',
    'decreaseColumnsButton', 'increaseColumnsButton', 'sidebarButton'
  ];
  ids.forEach(id => appendElement(document, document.body, id.includes('Input') || id.includes('Select') ? 'input' : 'button', id));
  Object.assign(document.body.style, { paddingLeft: '20px', paddingRight: '20px' });
  Object.assign(document.getElementById('pipeline').style, { paddingLeft: '20px', paddingRight: '20px' });
  document.getElementById('pluginList').style.width = '300px';
  document.getElementById('pipelineList').style.columnGap = '10px';

  appendElement(document, document.body, 'div', '', 'subtitle');
  appendElement(document, document.body, 'a', '', 'whats-this');
  const header = appendElement(document, document.body, 'div', '', 'pipeline-header');
  appendElement(document, header, 'h2', '');
  appendElement(document, document.body, 'button', '', 'toggle-button master-toggle');
}

function createStorage() {
  const data = new Map();
  return {
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    }
  };
}

function createPlugin(name = 'Gain') {
  return {
    id: name,
    name,
    enabled: true,
    inputBus: 1,
    outputBus: 2,
    channel: 'L',
    getSerializableParameters() {
      return { amount: 3 };
    }
  };
}

function createManagers(calls) {
  const pluginManager = {
    effectCategories: {},
    pluginClasses: {},
    isPluginAvailable(name) {
      calls.push(['isPluginAvailable', name]);
      return name !== 'Missing';
    }
  };
  const audioManager = {
    pipeline: [],
    pipelineA: [createPlugin('A')],
    pipelineB: null,
    currentPipeline: 'A',
    audioContext: { sampleRate: 48000, destination: { channelCount: 2 } },
    dspPipelineLatencySamples: 0,
    totalPipelineLatencySamples: 0,
    getTotalPipelineLatencySamples() {
      return this.totalPipelineLatencySamples;
    },
    listeners: new Map(),
    getCurrentPipeline() {
      return this.currentPipeline === 'A' ? this.pipelineA : (this.pipelineB || []);
    },
    addEventListener(event, listener) {
      calls.push(['audio.addEventListener', event]);
      this.listeners.set(event, listener);
    },
    async togglePipelineWithTransition() {
      calls.push(['audio.togglePipelineWithTransition']);
      this.currentPipeline = this.currentPipeline === 'A' ? 'B' : 'A';
    },
    async setCurrentPipelineWithTransition(pipeline) {
      calls.push(['audio.setCurrentPipelineWithTransition', pipeline]);
      this.currentPipeline = pipeline;
    },
    copyAToB() {
      calls.push(['audio.copyAToB']);
      this.pipelineB = [...this.pipelineA];
      this.currentPipeline = 'B';
    },
    copyBToA() {
      calls.push(['audio.copyBToA']);
      this.pipelineA = this.pipelineB ? [...this.pipelineB] : this.pipelineA;
      this.currentPipeline = 'A';
    }
  };
  return { audioManager, pluginManager };
}

function createFetch(responses) {
  return async url => {
    const entry = responses[url] ?? responses.default;
    if (entry instanceof Error) throw entry;
    return {
      ok: entry?.ok !== false,
      async text() {
        return entry?.text ?? '{}';
      }
    };
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createOpenHomeBridge(calls, status = { localControlEnabled: false }) {
  const statusListeners = new Set();
  const subscribe = name => listener => {
    calls.push([`openHome.${name}`, listener]);
    return () => calls.push([`openHome.remove${name}`]);
  };
  return {
    getStatus: async () => ({ ...status }),
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    async emitStatus(next) {
      Object.assign(status, next);
      return Promise.all([...statusListeners].map(listener => listener({ ...status })));
    },
    rendererReady() {
      calls.push(['openHome.rendererReady']);
      return true;
    },
    rendererUnavailable() {
      calls.push(['openHome.rendererUnavailable']);
      return true;
    },
    respond() {
      return true;
    },
    publishState() {
      calls.push(['openHome.publishState']);
      return true;
    },
    resetComplete() {
      return true;
    },
    onAction: subscribe('onAction'),
    onCancel: subscribe('onCancel'),
    onReset: subscribe('onReset')
  };
}

async function withUIHarness(options = {}, callback) {
  const calls = [];
  const document = createDocument();
  seedDocument(document);
  if (options.bodyClassName) document.body.className = options.bodyClassName;
  const storage = createStorage();
  const opened = [];
  const objectUrls = [];
  const timers = [];
  const { audioManager, pluginManager } = createManagers(calls);
  if (options.powerPolicyController) audioManager.powerPolicyController = options.powerPolicyController;
  const electronIntegration = options.electronIntegration ?? {
    isElectronEnvironment: () => Boolean(options.isElectron),
    updateApplicationMenu: () => calls.push(['electron.updateApplicationMenu']),
    saveConfig: async config => calls.push(['electron.saveConfig', config]),
    openMusicFile: () => calls.push(['electron.openMusicFile']),
    showAudioConfigDialog: () => calls.push(['electron.showAudioConfigDialog'])
  };
  const electronAPI = options.electronAPI ?? null;
  const getComputedStyle = element => {
    assert.ok(element, 'Computed styles require an element');
    const [top, right = top, bottom = top, left = right] = (element.style.margin || '0px').trim().split(/\s+/);
    return { width: 'auto', zoom: '1', columnGap: 'normal', paddingLeft: '0px', paddingRight: '0px',
      borderLeftWidth: '0px', borderRightWidth: '0px', marginTop: top, marginRight: right,
      marginBottom: bottom, marginLeft: left, ...element.style,
      getPropertyValue(name) { return this[name] || ''; } };
  };
  const globals = {
    document,
    getComputedStyle,
    window: {
      innerWidth: 1920,
      getComputedStyle,
      location: { href: 'https://example.test/effetune.html?p=old', search: options.search ?? '', reload: () => calls.push(['window.reload']) },
      history: { replaceState: (...args) => calls.push(['history.replaceState', ...args]) },
      appConfig: options.appConfig ?? {},
      electronIntegration,
      electronAPI,
      showOpenFilePicker: options.showOpenFilePicker,
      open: (...args) => opened.push(args),
      addEventListener: (...args) => calls.push(['window.addEventListener', ...args]),
      removeEventListener: (...args) => calls.push(['window.removeEventListener', ...args]),
      matchMedia: query => ({
        // Simulate an installed (standalone) desktop session so the layout
        // manager resolves to the desktop layout in these tests.
        matches: query.includes('display-mode: standalone'),
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {}
      })
    },
    navigator: {
      language: options.language ?? 'en-US',
      userAgent: options.userAgent ?? 'Mozilla/5.0',
      platform: options.platform ?? '',
      maxTouchPoints: options.maxTouchPoints ?? 0,
      clipboard: {
        async writeText(text) {
          if (options.clipboardWriteError) throw options.clipboardWriteError;
          calls.push(['clipboard.writeText', text]);
          if (options.clipboardWrite) return options.clipboardWrite(text);
        },
        async readText() {
          if (options.clipboardReadError) throw options.clipboardReadError;
          calls.push(['clipboard.readText']);
          return options.clipboardText ?? 'pasted settings';
        }
      }
    },
    localStorage: storage,
    fetch: createFetch({
      'js/locales/en.json5': options.enResponse ?? { text: JSON.stringify(options.englishTranslations ?? {
        'ui.sleepMode': 'Sleep',
        'success.urlCopied': 'Copied URL',
        'error.failedToCopyUrl': 'Copy failed',
        'error.failedToReadClipboard': 'Read failed',
        'error.invalidUrl': 'The link contains invalid effect settings.',
        'ui.whatsThisApp': 'What is this?',
        'ui.shareButton': 'Share',
        'ui.pipelineLatency': 'Total Delay: {samples} samples',
        'ui.pipelineCpuUsage': 'CPU: Avg {average}%',
        'ui.dragPluginsHere': 'Drop here',
        'ui.searchEffectsPlaceholder': 'Search',
        'ui.configAudioButton': 'Config Audio',
        'ui.resetButton': 'Reset',
        'ui.dragEffectMessage': 'Drag effect',
        'ui.title.openMusic': 'Open music',
        'menu.doubleBlindTest': 'Double Blind Test'
      }) },
      'js/locales/ja.json5': options.jaResponse ?? { text: JSON.stringify({ 'ui.whatsThisApp': 'これは何ですか', hello: 'こんにちは {name}' }) },
      default: options.defaultFetch ?? { ok: false, text: '{}' }
    }),
    MutationObserver: class {
      constructor(listener) {
        this.listener = listener;
        calls.push(['MutationObserver', this]);
      }
      observe(...args) {
        this.target = args[0];
        calls.push(['MutationObserver.observe', ...args]);
      }
    },
    requestAnimationFrame: fn => {
      calls.push(['requestAnimationFrame']);
      fn();
      return 1;
    },
    cancelAnimationFrame: id => calls.push(['cancelAnimationFrame', id]),
    setTimeout: (fn, delay) => {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout: id => calls.push(['clearTimeout', id]),
    setInterval: (fn, delay) => {
      calls.push(['setInterval', delay]);
      return calls.length;
    },
    clearInterval: id => calls.push(['clearInterval', id]),
    URL: Object.assign(URL, {
      createObjectURL(file) {
        const url = `blob:${file.name}`;
        objectUrls.push(['create', url]);
        return url;
      },
      revokeObjectURL(url) {
        objectUrls.push(['revoke', url]);
      }
    }),
    console: {
      ...console,
      log: (...args) => calls.push(['console.log', ...args]),
      warn: (...args) => calls.push(['console.warn', ...args]),
      error: (...args) => calls.push(['console.error', ...args])
    }
  };

  return withGlobals(globals, async () => {
    const manager = new UIManager(pluginManager, audioManager);
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();
    patchManager(manager, calls);
    return callback({ audioManager, calls, document, manager, objectUrls, opened, pluginManager, timers, window: globals.window });
  });
}

function patchManager(manager, calls) {
  manager.pluginListManager.initPluginList = () => calls.push(['pluginList.initPluginList']);
  manager.pipelineManager.initDragAndDrop = () => calls.push(['pipeline.initDragAndDrop']);
  manager.pipelineManager.updatePipelineUI = (...args) => calls.push(['pipeline.updatePipelineUI', ...args]);
  manager.pipelineManager.getCurrentPresetData = () => ({ preset: true });
  manager.pipelineManager.loadPreset = preset => calls.push(['pipeline.loadPreset', preset]);
  manager.pipelineManager.undo = () => calls.push(['pipeline.undo']);
  manager.pipelineManager.redo = () => calls.push(['pipeline.redo']);
  manager.pipelineManager.clipboardManager = {
    cutSelectedPlugins: () => calls.push(['clipboard.cut']),
    copySelectedPluginsToClipboard: () => calls.push(['clipboard.copy']),
    handlePaste: text => calls.push(['clipboard.paste', text])
  };
}

test('Console channel debug previews UI on stereo hardware without promising working audio or analysis', async () => {
  await withUIHarness({}, async ({ audioManager, calls, manager, window }) => {
    // Only layout projection and the unchanged real format are contractual here.
    // Preview-only channel selections need not play, process, or analyze correctly;
    // do not extend this test into a requirement to emulate a multichannel device.
    window.uiManager = manager;
    const destination = Object.freeze(audioManager.audioContext.destination);
    assert.equal(manager.debugChannelCount, null);

    assert.equal(window.uiManager.setDebugChannelCount(16), 16);
    assert.equal(manager.sampleRate.textContent, '48000 Hz 16ch');
    assert.equal(manager.pipelineAnalyzerController, null);
    assert.deepEqual(getAnalyzerAudioFormat(audioManager), { sampleRate: 48000, channelCount: 2 });
    assert.equal(destination.channelCount, 2);
    assert.ok(calls.some(call => call[0] === 'pipeline.updatePipelineUI' && call[1] === true));
    assert.ok(calls.some(call => call[0] === 'console.warn' && call[1].includes('[UI debug]')));

    assert.equal(window.uiManager.setDebugChannelCount(null), null);
    assert.equal(manager.sampleRate.textContent, '48000 Hz');
    assert.equal(manager.pipelineAnalyzerController, null);
    assert.throws(() => manager.setDebugChannelCount(17), RangeError);
    assert.equal(manager.debugChannelCount, null);
  });
});

test('renders and updates pipeline delay and CPU usage meters', async () => {
  const html = fs.readFileSync(new URL('../../effetune.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../../css/effetune.css', import.meta.url), 'utf8');
  assert.match(html, /id="pipelineLatency">Total Delay: 0 samples</);
  assert.match(html, /id="pipelineCpuUsage"[^>]*data-level="normal"/);
  assert.doesNotMatch(html, /pipelineCpuMeterPeak|Peak 0\.0%/);
  assert.match(css, /#pipelineStats \{[^}]*position: absolute;[^}]*bottom:/s);
  assert.match(css, /\.pipeline-cpu-meter-fill/);
  assert.doesNotMatch(css, /pipeline-cpu-meter-peak/);
  assert.match(css, /body\.layout-mobile #pipelineStats/);

  await withUIHarness({}, async ({ audioManager, document, manager }) => {
    const label = document.getElementById('pipelineLatency');
    const cpuUsage = document.getElementById('pipelineCpuUsage');
    const cpuValue = document.getElementById('pipelineCpuValue');
    const cpuFill = document.getElementById('pipelineCpuMeterFill');
    assert.equal(label.textContent, 'Total Delay: 0 samples');

    audioManager.listeners.get('dspLatency')({ samples: 128, totalSamples: 384 });
    assert.equal(label.textContent, 'Total Delay: 384 samples');

    audioManager.listeners.get('dspLatency')({ samples: 128, totalSamples: -1 });
    assert.equal(label.textContent, 'Total Delay: 0 samples');
    manager.updatePipelineLatency(Number.NaN);
    assert.equal(label.textContent, 'Total Delay: 0 samples');

    manager.translations['ui.pipelineCpuUsage'] = 'Translated CPU {average}';
    audioManager.listeners.get('pipelineCpuUsage')({ average: 24.25 });
    assert.equal(cpuValue.textContent, 'CPU: Avg 24.3%');
    assert.equal(cpuFill.style.width, '24.25%');
    assert.equal(cpuUsage.dataset.level, 'normal');

    manager.updatePipelineCpuUsage(120);
    assert.equal(cpuFill.style.width, '100%');
    assert.equal(cpuUsage.dataset.level, 'overload');

    manager.updatePipelineCpuUsage(Number.NaN);
    assert.equal(cpuValue.textContent, 'CPU: Avg 0.0%');
    assert.equal(cpuUsage.dataset.level, 'normal');
  });
});

test('Pipeline Analyzer host owns absolute open state and disposes the Electron listener', () => {
  const previousWindow = globalThis.window;
  let menuListener = null;
  let pageHideListener = null;
  let unsubscribeCount = 0;
  let refreshCount = 0;
  let disposeCount = 0;
  globalThis.window = {
    electronAPI: {
      onSetPipelineAnalyzerOpen(callback) {
        menuListener = callback;
        return () => {
          unsubscribeCount += 1;
          menuListener = null;
        };
      }
    },
    addEventListener(name, callback) {
      if (name === 'pagehide') pageHideListener = callback;
    },
    removeEventListener(name, callback) {
      if (name === 'pagehide' && pageHideListener === callback) pageHideListener = null;
    }
  };
  const manager = Object.create(UIManager.prototype);
  manager.pipelineAnalyzerMenuUnsubscribe = null;
  manager.pipelineAnalyzerPageHideHandler = null;
  manager.pipelineAnalyzerController = {
    state: { open: false },
    setOpen(open) { this.state.open = open === true; },
    dispose() { disposeCount += 1; }
  };
  manager.refreshApplicationMenu = () => { refreshCount += 1; };

  try {
    manager.initPipelineAnalyzerMenuIntegration();
    assert.equal(typeof menuListener, 'function');
    assert.equal(typeof pageHideListener, 'function');

    assert.equal(manager.setPipelineAnalyzerOpen(true), true);
    assert.equal(manager.pipelineAnalyzerController.state.open, true);
    assert.equal(refreshCount, 1);
    assert.equal(manager.setPipelineAnalyzerOpen(true), false);
    assert.equal(refreshCount, 1);

    menuListener(false);
    assert.equal(manager.pipelineAnalyzerController.state.open, false);
    assert.equal(refreshCount, 2);

    manager.disposePipelineAnalyzerIntegration();
    assert.equal(unsubscribeCount, 1);
    assert.equal(disposeCount, 1);
    assert.equal(pageHideListener, null);
    manager.disposePipelineAnalyzerIntegration();
    assert.equal(unsubscribeCount, 1);
    assert.equal(disposeCount, 1);
  } finally {
    globalThis.window = previousWindow;
  }
});

test('updateEditButtons disables pipeline edit buttons that have nothing to act on', () => {
  const manager = Object.create(UIManager.prototype);
  manager.refreshApplicationMenu = () => {};
  for (const name of ['undoButton', 'redoButton', 'cutButton', 'copyButton']) manager[name] = { disabled: false };
  manager.pipelineManager = {
    historyManager: { canUndo: false, canRedo: true },
    core: { selectedPlugins: new Set() }
  };
  const states = () => ['undoButton', 'redoButton', 'cutButton', 'copyButton'].map(name => manager[name].disabled);

  manager.updateEditButtons();
  assert.deepEqual(states(), [true, false, true, true]);

  manager.pipelineManager.historyManager = { canUndo: true, canRedo: false };
  manager.pipelineManager.core.selectedPlugins.add({});
  manager.updateEditButtons();
  assert.deepEqual(states(), [false, true, false, false]);
});

test('Music Library catalog initialization is deferred until the library is requested', async () => {
  let initializeCalls = 0;
  let stateListener = null;
  const recoveryApi = {
    onStateChange(listener) {
      stateListener = listener;
      return () => {
        stateListener = null;
      };
    },
    async initialize() {
      initializeCalls += 1;
      return {
        apiVersion: 1,
        status: 'available',
        available: true,
        canReset: false
      };
    }
  };

  await withUIHarness({
    isElectron: true,
    electronAPI: { libraryRecoveryV1: recoveryApi }
  }, async ({ manager }) => {
    assert.equal(typeof stateListener, 'function');
    assert.equal(initializeCalls, 0);

    const firstState = await manager.ensureLibraryRecoveryReady();
    assert.equal(initializeCalls, 1);
    assert.equal(firstState.available, true);

    const secondState = await manager.ensureLibraryRecoveryReady();
    assert.equal(initializeCalls, 1);
    assert.equal(secondState.available, true);
  });
});

test('constructs, delegates manager methods, translates errors, parses and serializes URL state', async () => {
  const validState = encodePipelineState([
    { nm: 'Gain', en: false, ib: 1, ob: 2, ch: 'R', amount: 5 },
    { nm: 'Missing' }
  ]);
  await withUIHarness({ search: `?p=${validState}` }, async ({ audioManager, calls, manager, timers }) => {
    manager.audioManager.pipeline = [createPlugin('Gain')];
    manager.updateLoadingProgress(42);
    manager.initPluginList();
    manager.initDragAndDrop();
    manager.updatePipelineUI();
    assert.equal(calls.some(call => call[0] === 'pluginList.initPluginList'), true);
    assert.equal(calls.some(call => call[0] === 'pipeline.initDragAndDrop'), true);
    assert.equal(calls.some(call => call[0] === 'pipeline.updatePipelineUI'), true);

    manager.setError('success.urlCopied');
    assert.equal(manager.stateManager.errorDisplay.textContent, 'Copied URL');
    manager.setError('status.loading');
    assert.equal(manager.stateManager.errorDisplay.textContent, 'status.loading');
    manager.clearError();
    assert.equal(manager.stateManager.errorDisplay.textContent, '');

    manager.setError('Failure', true);
    const errorTimer = timers.at(-1);
    assert.equal(errorTimer.delay, 5000);
    errorTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, '');

    manager.setError('Failure', true);
    const supersededErrorTimer = timers.at(-1);
    manager.setError('status.loading');
    const infoTimer = timers.at(-1);
    assert.equal(infoTimer.delay, 5000);
    supersededErrorTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, 'status.loading');
    infoTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, '');

    manager.showTransientMessage('success.urlCopied');
    const firstMessageTimer = timers.at(-1);
    assert.equal(firstMessageTimer.delay, 3000);
    manager.showTransientMessage('status.loading');
    const secondMessageTimer = timers.at(-1);
    firstMessageTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, 'status.loading');
    secondMessageTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, '');

    const parsed = manager.parsePipelineState();
    assert.equal(parsed[0].name, 'Gain');
    assert.equal(parsed[0].enabled, false);
    assert.equal(parsed[0].channel, 'R');
    assert.equal(parsed[1].enabled, true);

    const encoded = manager.getPipelineState();
    assert.equal(decodePipelineState(encoded)[0].nm, 'Gain');
    assert.equal(manager.isDoubleBlindActive(), false);
    const dbt = await manager.getDoubleBlindTest();
    assert.equal(await manager.getDoubleBlindTest(), dbt);
    dbt.isActive = () => true;
    dbt._updateStartAvailability = () => calls.push(['doubleBlind.updateStartAvailability']);
    assert.equal(manager.isDoubleBlindActive(), true);
    audioManager.listeners.get('pipelineChanged')?.({});
    assert.equal(calls.some(call => call[0] === 'doubleBlind.updateStartAvailability'), true);
  });
});

test('header notifications translate any namespace and preserve literal messages', async () => {
  await withUIHarness({}, async ({ manager }) => {
    manager.translations['ui.notificationTest'] = 'Playing {name}';
    manager.setError('ui.notificationTest', false, { name: 'Music' });
    assert.equal(manager.stateManager.errorDisplay.textContent, 'Playing Music');
    manager.showTransientMessage('A literal notification');
    assert.equal(manager.stateManager.errorDisplay.textContent, 'A literal notification');
  });
});

test('audio reset notifications share UIManager timer ownership and clear only their own notice', async () => {
  const firstReset = createDeferred();
  await withUIHarness({}, async ({ audioManager, manager, timers }) => {
    manager.translations['status.resettingAudio'] = 'Resetting audio...';
    manager.translations['error.audioResetFailed'] = 'Audio could not be reset.';
    audioManager.reset = async () => firstReset.promise;

    manager.showTransientMessage('Earlier notice');
    const earlierTimer = timers.at(-1);
    const failedReset = manager.stateManager.resetAudio();
    firstReset.resolve('device reset failed');
    await failedReset;

    const failureTimer = timers.at(-1);
    earlierTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, 'Audio could not be reset.');
    failureTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, '');

    const secondReset = createDeferred();
    audioManager.reset = async () => secondReset.promise;
    const successfulReset = manager.stateManager.resetAudio();
    manager.showTransientMessage('Later notice');
    const laterTimer = timers.at(-1);
    secondReset.resolve('');
    await successfulReset;

    assert.equal(manager.stateManager.errorDisplay.textContent, 'Later notice');
    laterTimer.fn();
    assert.equal(manager.stateManager.errorDisplay.textContent, '');
  });
});

test('mini player mode coordinates renderer state, Electron bounds, pinning, and DSP UI suppression', async () => {
  const ipcCalls = [];
  let exitFromMain = null;
  let toggleFromMenu = null;
  const electronAPI = {
    onExitMiniPlayer(callback) {
      exitFromMain = callback;
    },
    onToggleMiniPlayer(callback) {
      toggleFromMenu = callback;
    },
    async setMiniPlayerMode(options) {
      ipcCalls.push(['setMiniPlayerMode', options]);
      return { success: true };
    },
    async setAlwaysOnTop(enabled) {
      ipcCalls.push(['setAlwaysOnTop', enabled]);
      return { success: true };
    }
  };

  await withUIHarness({ electronAPI }, async ({ audioManager, document, manager }) => {
    const uiCalls = [];
    audioManager.powerPolicyController = {
      setDspUiSuppressed: (reason, enabled) => uiCalls.push(['setDspUiSuppressed', reason, enabled])
    };
    manager.audioPlayer = {
      ui: {
        container: {},
        setMiniMode: enabled => uiCalls.push(['setMiniMode', enabled]),
        setMiniPlayerAlwaysOnTop: enabled => uiCalls.push(['setMiniPlayerAlwaysOnTop', enabled])
      }
    };

    assert.equal(typeof exitFromMain, 'function');
    assert.equal(typeof toggleFromMenu, 'function');
    await toggleFromMenu();
    assert.equal(manager.miniPlayerMode, true);
    assert.equal(document.body.classList.contains('layout-mini-player'), true);
    assert.deepEqual(ipcCalls[0], ['setMiniPlayerMode', { enabled: true, alwaysOnTop: false }]);
    assert.deepEqual(uiCalls.slice(0, 2), [
      ['setMiniMode', true],
      ['setDspUiSuppressed', 'mini-player', true]
    ]);

    await manager.setMiniPlayerAlwaysOnTop(true);
    assert.equal(manager.miniPlayerAlwaysOnTop, true);
    assert.deepEqual(ipcCalls[1], ['setAlwaysOnTop', true]);

    await exitFromMain();
    assert.equal(manager.miniPlayerMode, false);
    assert.equal(document.body.classList.contains('layout-mini-player'), false);
    assert.deepEqual(ipcCalls[2], ['setMiniPlayerMode', { enabled: false, alwaysOnTop: true }]);
  });
});

test('mini player mode stays normal when no player UI exists', async () => {
  const ipcCalls = [];
  await withUIHarness({
    electronAPI: {
      onToggleMiniPlayer() {},
      async setMiniPlayerMode(options) { ipcCalls.push(options); }
    }
  }, async ({ document, manager }) => {
    assert.equal(await manager.setMiniPlayerMode(true), false);
    assert.equal(manager.miniPlayerMode, false);
    assert.equal(document.body.classList.contains('layout-mini-player'), false);
    assert.deepEqual(ipcCalls, []);
    assert.equal(manager.stateManager.errorDisplay.textContent, 'ui.mobileNav.noTrack');
  });
});

test('rapid mini player toggles preserve the latest requested mode', async () => {
  const ipcCalls = [];
  await withUIHarness({
    electronAPI: {
      onToggleMiniPlayer() {},
      async setMiniPlayerMode(options) {
        ipcCalls.push(options.enabled);
        return { success: true };
      }
    }
  }, async ({ audioManager, document, manager }) => {
    audioManager.powerPolicyController = { setDspUiSuppressed() {} };
    manager.audioPlayer = {
      ui: {
        container: {},
        setMiniMode() {},
        setMiniPlayerAlwaysOnTop() {}
      }
    };

    const enter = manager.toggleMiniPlayer();
    const exit = manager.toggleMiniPlayer();
    await Promise.all([enter, exit]);

    assert.deepEqual(ipcCalls, [true, false]);
    assert.equal(manager.miniPlayerMode, false);
    assert.equal(manager.miniPlayerTargetMode, false);
    assert.equal(document.body.classList.contains('layout-mini-player'), false);
  });
});

test('starting the onboarding tour waits for Mini Player to return to the Effect Pipeline', async () => {
  await withUIHarness({}, async ({ manager }) => {
    const restoration = createDeferred();
    const starts = [];
    manager.miniPlayerMode = true;
    manager.miniPlayerTargetMode = true;
    manager.setMiniPlayerMode = async enabled => {
      assert.equal(enabled, false);
      await restoration.promise;
      manager.miniPlayerMode = false;
      manager.miniPlayerTargetMode = false;
      return true;
    };
    manager.onboardingTour.start = () => starts.push(manager.miniPlayerMode);

    const started = manager.startOnboardingTour();
    await flushMicrotasks();
    assert.deepEqual(starts, []);
    restoration.resolve();
    assert.equal(await started, true);
    assert.deepEqual(starts, [false]);
  });
});

test('starting the onboarding tour leaves an active Library dialog open', async () => {
  await withUIHarness({ bodyClassName: 'view-library' }, async ({ document, manager }) => {
    let starts = 0;
    manager.libraryView = { hasActiveDialog: () => true };
    manager.onboardingTour.start = () => { starts += 1; };

    assert.equal(await manager.startOnboardingTour(), false);
    assert.equal(starts, 0);
    assert.equal(document.body.classList.contains('view-library'), true);
  });
});

test('suppresses analyzer DSP whenever the Effect Pipeline is not displayed', async () => {
  const startupSuppression = [];
  await withUIHarness({
    bodyClassName: 'view-library',
    powerPolicyController: {
      setDspUiSuppressed: (reason, suppressed) => startupSuppression.push([reason, suppressed])
    }
  }, async ({ manager }) => {
    assert.equal(manager.effectPipelineHidden, true);
  });
  await withUIHarness({
    bodyClassName: 'view-visualizer',
    powerPolicyController: {
      setDspUiSuppressed: (reason, suppressed) => startupSuppression.push([reason, suppressed])
    }
  }, async ({ manager }) => {
    assert.equal(manager.effectPipelineHidden, true);
  });
  assert.deepEqual(startupSuppression, [
    ['effect-pipeline-hidden', true],
    ['effect-pipeline-hidden', true]
  ]);

  await withUIHarness({}, async ({ audioManager, document, manager }) => {
    const suppression = [];
    audioManager.powerPolicyController = {
      setDspUiSuppressed: (reason, suppressed) => suppression.push([reason, suppressed])
    };
    const observer = manager.effectPipelineVisibilityObserver;
    assert.equal(observer.target, document.body);
    assert.equal(manager.effectPipelineHidden, false);
    const setBodyClasses = (...classes) => {
      document.body.className = classes.join(' ');
      observer.listener([{ type: 'attributes', attributeName: 'class' }]);
    };

    setBodyClasses('view-visualizer');
    setBodyClasses('view-library');
    setBodyClasses('view-library', 'layout-mini-player');
    setBodyClasses();
    setBodyClasses('view-visualizer');
    setBodyClasses();
    setBodyClasses('view-player');
    setBodyClasses('layout-mobile', 'view-player');
    setBodyClasses('layout-mobile', 'view-effects');
    manager.doubleBlindTest = { isActive: () => true };
    manager.updateEffectPipelineVisibility();
    setBodyClasses('layout-mobile', 'view-effects', 'layout-mini-player');
    manager.doubleBlindTest = { isActive: () => false };
    manager.updateEffectPipelineVisibility();

    assert.deepEqual(suppression, [
      ['effect-pipeline-hidden', true],
      ['effect-pipeline-hidden', false],
      ['effect-pipeline-hidden', true],
      ['effect-pipeline-hidden', false],
      ['effect-pipeline-hidden', true],
      ['effect-pipeline-hidden', false],
      ['effect-pipeline-hidden', true],
      ['effect-pipeline-hidden', false]
    ]);
  });
});

test('handles invalid URL state and URL updates', async () => {
  await withUIHarness({ search: '?p=bad!' }, async ({ calls, manager, timers, window }) => {
    manager.audioManager.pipeline = [createPlugin('Gain')];
    assert.equal(manager.parsePipelineState(), null);
    assert.equal(manager.stateManager.errorDisplay.textContent, 'The link contains invalid effect settings.');
    assert.equal(manager.stateManager.errorDisplay.textContent.includes('base64'), false);
    assert.ok(calls.some(call => call[0] === 'console.error' &&
      call[1] === 'Failed to parse pipeline state:' &&
      String(call[2]?.message).includes('base64')));

    manager.urlReflectionEnabled = false;
    manager.updateURL();
    assert.equal(calls.some(call => call[0] === 'history.replaceState'), false);

    manager.urlReflectionEnabled = true;
    manager.updateURL();
    manager.updateURL();
    assert.equal(calls.some(call => call[0] === 'clearTimeout'), true);
    timers.splice(0).forEach(timer => timer.fn());
    assert.equal(calls.some(call => call[0] === 'history.replaceState'), true);
    assert.ok(window.uiManager);
  });

  await withUIHarness({}, async ({ manager }) => {
    assert.equal(manager.parsePipelineState(), null);
  });

  for (const state of ['not-array', [null], [{ nm: '' }], [{ nm: 'Gain', en: 'yes' }]]) {
    await withUIHarness({ search: `?p=${encodePipelineState(state)}` }, async ({ manager }) => {
      assert.equal(manager.parsePipelineState(), null);
    });
  }
});

test('pending URL reflection preserves reload restoration and other current URL state', async () => {
  await withUIHarness({}, async ({ manager, timers, window }) => {
    window.location.href = 'https://example.test/effetune.html?view=before#before';
    window.history.state = { effetuneVisualizer: 1 };
    window.history.replaceState = (state, title, url) => {
      window.history.state = state;
      window.location.href = String(url);
    };
    manager.urlReflectionEnabled = true;
    const pipeline = encodePipelineState([{ nm: 'Gain', amount: 2 }]);
    manager.getPipelineStateJson = () => JSON.stringify([{ nm: 'Gain', amount: 2 }]);
    manager.updateURL();
    const reflection = timers.at(-1);

    const restoringURL = new URL(window.location.href);
    restoringURL.searchParams.set('restorePipeline', 'reload');
    restoringURL.searchParams.set('view', 'after');
    restoringURL.hash = 'after';
    window.history.replaceState({ ...window.history.state, update: true }, '', restoringURL);
    reflection.fn();

    const result = new URL(window.location.href);
    assert.equal(result.searchParams.get('restorePipeline'), 'reload');
    assert.equal(result.searchParams.get('view'), 'after');
    assert.equal(result.hash, '#after');
    assert.equal(result.searchParams.get('p'), pipeline);
    assert.equal(window.history.state.effetuneReflectedPipeline, pipeline);
    assert.equal(window.history.state.update, true);
  });
});

test('URL reflection snapshots state per call and shares one deferred encode between URL and storage', async () => {
  await withUIHarness({}, async ({ audioManager, manager, timers, window }) => {
    window.history.replaceState = (state, title, url) => {
      window.history.state = state;
      window.location.href = String(url);
    };
    const params = { amount: 1 };
    audioManager.pipeline = [{ name: 'Gain', enabled: true, getSerializableParameters: () => ({ ...params }) }];
    manager.urlReflectionEnabled = true;
    manager.updateURL();
    const expected = manager.getPipelineState();
    // State changes that never reach updateURL (e.g. MIDI automation) must not leak.
    params.amount = 2;
    let encodes = 0;
    const btoa = globalThis.btoa;
    globalThis.btoa = text => (encodes++, btoa(text));
    try {
      timers.splice(0).forEach(timer => timer.fn());
    } finally {
      globalThis.btoa = btoa;
    }
    assert.equal(encodes, 1);
    assert.equal(new URL(window.location.href).searchParams.get('p'), expected);
    assert.equal(globalThis.localStorage.getItem('effetune_pipeline_state'), expected);
  });
});

test('sharing and reflection move the same complete pipeline between query and fragment', async () => {
  let copied;
  await withUIHarness({ clipboardWrite: async text => { copied = new URL(text); } }, async ({ manager, timers, window }) => {
    const base = 'https://effetune.frieve.com/effetune.html';
    window.location = new URL(base);
    window.history.replaceState = (state, title, url) => { window.history.state = state; window.location = new URL(url); };
    manager.urlReflectionEnabled = true;
    const headphone = createPlugin('Headphone EQ');
    let label = '';
    headphone.getSerializableParameters = () => ({ label, selectedMeasurements: headphone.selectedMeasurements });
    manager.audioManager.pipeline = [createPlugin('Gain'), headphone];
    for (const [count, size, hash] of [[1, 0, false], [2, 0, true], [1, 5000, true], [1, 0, false]]) {
      headphone.selectedMeasurements = Array.from({ length: count }, (_, k) => ({ key: String(k) }));
      label = 'a'.repeat(size);
      await manager.shareButton.click();
      manager.updateURL();
      timers.splice(0).forEach(timer => timer.fn());
      assert.equal(copied.href, window.location.href);
      assert.equal(copied.hash.startsWith('#p='), hash);
      assert.equal(copied.searchParams.has('p'), !hash);
      const state = readPipelineParam(copied);
      assert.equal(window.history.state.effetuneReflectedPipeline, state);
      assert.equal(manager.parsePipelineState()[1].parameters.label, label);
    }
    const before = window.location.href;
    manager.updateURL();
    window.location.hash = 'p=' + encodeURIComponent(encodePipelineState([{ nm: 'New' }]));
    const incoming = window.location.href;
    timers.splice(0).forEach(timer => timer.fn());
    assert.notEqual(before, incoming);
    assert.equal(window.location.href, incoming, 'a pending timer must leave a new incoming link alone');

    label = 'x'.repeat(2 * 1024 * 1024);
    window.location.searchParams.set('view', 'keep');
    window.location.hash += '&section';
    manager.updateURL();
    timers.splice(0).forEach(timer => timer.fn());
    assert.equal(readPipelineParam(window.location), null);
    assert.equal(window.location.hash, '#section');
    assert.equal(window.location.searchParams.get('view'), 'keep');
    assert.equal(window.history.state.effetuneReflectedPipeline, undefined);
    assert.equal(manager.stateManager.errorDisplay.textContent, 'error.pipelineUrlTooLarge');
  });
});

test('URL reflection preserves local reload provenance and existing history without claiming external shares', async () => {
  for (const [search, historyState, expectedLocal] of [
    ['', { effetuneVisualizer: 1 }, true],
    ['?p=old', { effetuneVisualizer: 2, effetuneReflectedPipeline: 'old' }, true],
    ['?p=shared', { effetuneVisualizer: 1 }, false],
    ['?p=shared', { effetuneVisualizer: 1, effetuneReflectedPipeline: 'old' }, false]
  ]) {
    await withUIHarness({}, async ({ manager, timers, window }) => {
      window.location.href = `https://example.test/effetune.html${search}`;
      window.history.state = historyState;
      window.history.replaceState = (state, title, url) => {
        window.history.state = state;
        window.location.href = String(url);
      };
      manager.urlReflectionEnabled = true;
      for (const amount of [1, 2]) {
        manager.getPipelineStateJson = () => JSON.stringify([{ nm: 'Gain', amount }]);
        manager.updateURL();
        timers.splice(0).forEach(timer => timer.fn());
        const reflected = new URL(window.location.href).searchParams.get('p');
        assert.equal(window.history.state.effetuneVisualizer, historyState.effetuneVisualizer);
        assert.equal(window.history.state.effetuneReflectedPipeline,
          expectedLocal ? reflected : undefined, `${search}: update ${amount}`);
      }
    });
  }
});

test('updates audio, sleep, sample-rate, language, translations, and UI text', async () => {
  await withUIHarness({ isElectron: true, appConfig: { language: 'ja' }, language: 'ja-JP' }, async ({ calls, document, manager }) => {
    manager.initAudio();
    assert.equal(calls.some(call => call[0] === 'MutationObserver.observe' && call[1] === manager.sampleRate), true);
    const observer = calls.find(call => call[0] === 'MutationObserver' && call[1].target === manager.sampleRate)?.[1];
    manager.sampleRate.textContent = 'Sleep';
    observer.listener([{ type: 'childList' }]);
    assert.match(manager.sampleRate.textContent, /Hz/);
    manager.sampleRate.textContent = 'Sleep';
    observer.listener([{ type: 'characterData' }]);
    assert.match(manager.sampleRate.textContent, /Hz/);
    manager.audioManager.listeners.get('sleepModeChanged')?.({ isSleepMode: true, sampleRate: 48000 });
    assert.match(manager.sampleRate.textContent, / - Sleep Mode$/);
    manager.sampleRate.textContent = '48000 Hz';
    manager.audioManager.powerPolicyController = { isControllerEnabled: () => true };
    manager.audioManager.listeners.get('sleepModeChanged')?.({ isSleepMode: true, sampleRate: 48000 });
    assert.equal(manager.sampleRate.textContent, '48000 Hz');
    manager.audioManager.powerPolicyController = null;
    const sampleRateElement = manager.sampleRate;
    manager.sampleRate = null;
    manager.updateSleepModeDisplay(false, 48000);
    manager.sampleRate = sampleRateElement;
    manager.sampleRate.textContent = '48000 Hz';
    manager.updateSleepModeDisplay(true, 48000);
    assert.equal(manager.sampleRate.textContent, '48000 Hz - Sleep Mode');
    manager.audioManager.audioContext.destination.channelCount = 6;
    manager.sampleRate.textContent = 'Sleep';
    manager.updateSleepModeDisplay(false, 96000);
    assert.equal(manager.sampleRate.textContent, '96000 Hz 6ch');
    manager.audioManager.audioContext.destination.channelCount = 2;
    manager.sampleRate.textContent = 'Sleep';
    manager.updateSleepModeDisplay(false, 44100);
    assert.equal(manager.sampleRate.textContent, '44100 Hz');
    manager.audioManager.getOutputChannelCount = () => 4;
    manager.sampleRate.textContent = 'Sleep';
    manager.updateSleepModeDisplay(false, 44100);
    assert.equal(manager.sampleRate.textContent, '44100 Hz 4ch');
    manager.updateSampleRateDisplay();
    assert.equal(manager.sampleRate.textContent, '48000 Hz 4ch');
    delete manager.audioManager.getOutputChannelCount;
    manager.audioManager.audioContext.destination.channelCount = 0;
    manager.sampleRate.textContent = 'Sleep';
    manager.updateSleepModeDisplay(false, 32000);
    assert.equal(manager.sampleRate.textContent, '32000 Hz');

    manager.audioManager.audioContext.sampleRate = 44100;
    manager.updateSampleRateDisplay();
    assert.equal(manager.sampleRate.classList.contains('low-sample-rate'), true);
    manager.sampleRate.textContent = '48000 Hz - Sleep Mode';
    manager.audioManager.audioContext.destination.channelCount = 6;
    manager.audioManager.audioContext.sampleRate = 96000;
    manager.updateSampleRateDisplay();
    assert.equal(manager.sampleRate.classList.contains('low-sample-rate'), false);
    assert.equal(manager.sampleRate.textContent, '96000 Hz 6ch - Sleep Mode');
    manager.sampleRate.textContent = '48000 Hz';
    manager.audioManager.audioContext = { sampleRate: 88200, destination: { channelCount: 4 } };
    manager.audioManager.listeners.get('audioGraphRebuilt')?.({
      audioContext: manager.audioManager.audioContext
    });
    assert.equal(manager.sampleRate.textContent, '88200 Hz 4ch');

    assert.equal(manager.getStoredLanguagePreference(), 'ja');
    assert.equal(manager.determineUserLanguage('auto'), 'ja');
    assert.equal(await manager.syncLanguageWithConfig({ language: 'ja' }), 'ja');
    assert.equal(await manager.setLanguagePreference('en'), 'en');
    assert.equal(await manager.syncLanguageWithConfig({ language: 'ja' }), 'ja');
    window.appConfig = null;
    assert.equal(await manager.setLanguagePreference('en'), 'en');
    await manager.loadTranslations();
    assert.equal(calls.some(call => call[0] === 'electron.saveConfig'), true);
    await manager.setLanguagePreference('ja', { persist: false });
    assert.equal(manager.t('hello', { name: 'A' }), 'こんにちは A');
    assert.equal(manager.t('missing.key'), 'missing.key');
    manager.doubleBlindTest = {
      isActive: () => true,
      updateTexts: () => calls.push(['doubleBlind.updateTexts'])
    };
    manager.pluginListManager.dragMessage = document.createElement('div');
    const browserButton = document.createElement('button');
    browserButton.id = 'browserButton';
    document.body.appendChild(browserButton);
    manager.translations['dialog.config.browser.title'] = 'ブラウザ';
    manager.updateUITexts();
    assert.equal(browserButton.title, 'ブラウザ');
    assert.equal(browserButton['aria-label'], 'ブラウザ');
    assert.equal(manager.shareButton.textContent, '');
    assert.equal(manager.shareButton['aria-label'], manager.t('ui.title.sharePipeline'));
    assert.equal(manager.pipelineEmpty.querySelector('.pipeline-empty-message').textContent, 'Drag effects here to build your effect pipeline');
    assert.equal(manager.pipelineEmpty.querySelector('.mobile-effects-open-music'), null);
    assert.equal(calls.some(call => call[0] === 'doubleBlind.updateTexts'), true);
    assert.equal(manager.pluginListManager.dragMessage.textContent, 'Drag effect');
  });

  await withUIHarness({ enResponse: { ok: false } }, async ({ manager }) => {
    await manager.loadEnglishTranslations();
    assert.deepEqual(manager.englishTranslations, {});
  });
  await withUIHarness({ enResponse: new Error('fetch failed') }, async ({ manager }) => {
    await manager.loadEnglishTranslations();
    assert.deepEqual(manager.englishTranslations, {});
  });
  await withUIHarness({}, async ({ manager }) => {
    manager.loadEnglishTranslations = async () => { throw new Error('fetch failed'); };
    assert.equal(await manager.initLocalization(), false);
  });
  await withUIHarness({ isElectron: true, jaResponse: { ok: false } }, async ({ calls, manager }) => {
    await manager.setLanguagePreference('ja', { persist: false });
    assert.equal(manager.translations, manager.englishTranslations);
    assert.equal(calls.some(call => call[0] === 'electron.updateApplicationMenu'), true);
  });
  await withUIHarness({ isElectron: true, jaResponse: new Error('locale failed') }, async ({ calls, manager }) => {
    await manager.setLanguagePreference('ja', { persist: false });
    assert.equal(manager.translations, manager.englishTranslations);
    assert.equal(calls.some(call => call[0] === 'electron.updateApplicationMenu'), true);
  });
});

test('applies the document language and direction at startup and when switching languages', async () => {
  await withUIHarness({
    appConfig: { language: 'auto' },
    language: 'ar-EG',
    defaultFetch: { text: JSON.stringify({ 'ui.whatsThisApp': 'ما هذا؟' }) }
  }, async ({ document, manager }) => {
    await manager.localizationReady;
    const root = document.documentElement;
    assert.equal(root.lang, 'ar');
    assert.equal(root.dir, 'rtl');

    await manager.setLanguagePreference('ja', { persist: false });
    assert.equal(root.lang, 'ja');
    assert.equal(root.dir, 'ltr');
  });

  await withUIHarness({}, async ({ document, manager }) => {
    await manager.localizationReady;
    const root = document.documentElement;
    assert.equal(root.lang, 'en');
    assert.equal(root.dir, 'ltr');

    await manager.setLanguagePreference('ar', { persist: false });
    assert.equal(root.lang, 'en');
    assert.equal(root.dir, 'ltr');
  });
});

test('effect list preset tabs keep English captions when the language changes', async () => {
  const html = fs.readFileSync(new URL('../../effetune.html', import.meta.url), 'utf8');
  const ids = ['systemPresetsTab', 'userPresetsTab'];
  const captions = ids.map(id => html.match(new RegExp('<button\\b[^>]*\\sid="' + id + '"[^>]*>\\s*([^<]*?)\\s*</button>'))?.[1]);
  assert.deepEqual(captions, ['S.Preset', 'U.Preset']);

  await withUIHarness({
    enResponse: { text: fs.readFileSync(new URL('../../js/locales/en.json5', import.meta.url), 'utf8') },
    jaResponse: { text: fs.readFileSync(new URL('../../js/locales/ja.json5', import.meta.url), 'utf8') }
  }, async ({ document, manager }) => {
    await manager.localizationReady;
    const tabs = ids.map(id => document.getElementById(id));
    tabs.forEach((tab, index) => { tab.textContent = captions[index]; });

    await manager.setLanguagePreference('ja', { persist: false });
    assert.deepEqual(tabs.map(tab => tab.textContent), captions);
    assert.deepEqual(tabs.map(tab => tab.title), ['\u30b7\u30b9\u30c6\u30e0\u30d7\u30ea\u30bb\u30c3\u30c8', '\u30e6\u30fc\u30b6\u30fc\u30d7\u30ea\u30bb\u30c3\u30c8']);

    await manager.setLanguagePreference('en', { persist: false });
    assert.deepEqual(tabs.map(tab => tab.textContent), captions);
    assert.deepEqual(tabs.map(tab => tab.title), ['System Presets', 'User Presets']);
  });
});

test('language changes refresh the existing Visualizer after loading translations', async () => {
  await withUIHarness({
    englishTranslations: { 'visualizer.quality': 'Quality' },
    jaResponse: { text: JSON.stringify({ 'visualizer.quality': '画質' }) }
  }, async ({ manager }) => {
    const labels = [];
    const visualizer = { updateUITexts: () => labels.push(manager.t('visualizer.quality')) };
    manager.visualizerView = visualizer;

    await manager.setLanguagePreference('ja', { persist: false });
    await manager.setLanguagePreference('en', { persist: false });

    assert.deepEqual(labels, ['画質', 'Quality']);
    assert.equal(manager.visualizerView, visualizer);
  });
});

test('initAudio serves native hosts that have no AudioContext', async () => {
  await withUIHarness({}, async ({ manager }) => {
    let rangeFillInstalls = 0;
    manager.initRangeFillStyling = () => rangeFillInstalls++;
    let nativeRate = 48000;
    manager.audioManager.audioContext = null;
    manager.audioManager.getReportedSampleRate = () => nativeRate;
    manager.audioManager.getOutputChannelCount = () => 2;

    manager.initAudio();
    assert.equal(rangeFillInstalls, 1);
    assert.equal(manager.sampleRate.textContent, '48000 Hz');

    nativeRate = 96000;
    manager.audioManager.listeners.get('nativeSnapshot')?.();
    assert.equal(manager.sampleRate.textContent, '96000 Hz');
  });
});

test('shows a temporary prioritized warning for worklet processing overloads', async () => {
  await withUIHarness({
    englishTranslations: {
      'error.sampleRateWarning': 'Low sample rate',
      'error.audioPlaybackGlitch': 'Playback glitch'
    }
  }, async ({ calls, manager, timers }) => {
    manager.translations = { ...manager.englishTranslations };

    const intervalCount = calls.filter(call => call[0] === 'setInterval').length;
    manager.initAudio();

    assert.equal(manager.sampleRate.classList.contains('low-sample-rate'), true);
    assert.equal(manager.sampleRate.classList.contains('audio-glitch-warning'), false);
    assert.equal(manager.sampleRate.title, 'Low sample rate');
    assert.equal(calls.filter(call => call[0] === 'setInterval').length, intervalCount);

    manager.audioManager.listeners.get('audioProcessingOverload')?.({ active: true });

    assert.equal(manager.sampleRate.classList.contains('audio-glitch-warning'), true);
    assert.equal(manager.sampleRate.classList.contains('audio-glitch-warning-pulse'), true);
    assert.equal(manager.sampleRate.title, 'Playback glitch');
    let warningTimer = timers[manager.audioGlitchWarningTimer - 1];
    assert.ok(warningTimer);
    assert.equal(warningTimer.delay, 10000);

    const firstWarningTimerId = manager.audioGlitchWarningTimer;
    manager.sampleRate.classList.remove('audio-glitch-warning-pulse');
    manager.audioManager.listeners.get('audioProcessingOverload')?.({ active: true });
    assert.notEqual(manager.audioGlitchWarningTimer, firstWarningTimerId);
    assert.equal(manager.sampleRate.classList.contains('audio-glitch-warning-pulse'), false);
    assert.equal(calls.some(call => call[0] === 'clearTimeout' && call[1] === firstWarningTimerId), true);
    manager.updateSampleRateDisplay();
    assert.equal(manager.sampleRate.title, 'Playback glitch');

    const activeWarningTimerId = manager.audioGlitchWarningTimer;
    manager.audioManager.listeners.get('audioProcessingOverload')?.({ active: false });
    assert.notEqual(manager.audioGlitchWarningTimer, activeWarningTimerId);
    assert.equal(
      calls.some(call => call[0] === 'clearTimeout' && call[1] === activeWarningTimerId),
      true
    );

    warningTimer = timers[manager.audioGlitchWarningTimer - 1];
    assert.equal(warningTimer.delay, 10000);
    warningTimer.fn();
    assert.equal(manager.sampleRate.classList.contains('audio-glitch-warning'), false);
    assert.equal(manager.sampleRate.classList.contains('audio-glitch-warning-pulse'), false);
    assert.equal(manager.sampleRate.title, 'Low sample rate');
  });
});

test('publishes only the latest requested language when translation loads finish out of order', async () => {
  const jaTranslations = createDeferred();
  const frTranslations = createDeferred();
  await withUIHarness({
    isElectron: true,
    jaResponse: { text: jaTranslations.promise },
    defaultFetch: { text: frTranslations.promise }
  }, async ({ calls, document, manager }) => {
    calls.length = 0;
    const japanese = manager.setLanguagePreference('ja', { persist: false });
    const french = manager.setLanguagePreference('fr', { persist: false });

    frTranslations.resolve(JSON.stringify({ 'ui.whatsThisApp': 'Qu’est-ce que c’est ?' }));
    await french;
    assert.equal(manager.userLanguage, 'fr');
    assert.equal(manager.translations['ui.whatsThisApp'], 'Qu’est-ce que c’est ?');
    assert.equal(document.querySelector('.whats-this').textContent, 'Qu’est-ce que c’est ?');
    assert.equal(calls.filter(call => call[0] === 'electron.updateApplicationMenu').length, 1);

    jaTranslations.resolve(JSON.stringify({ 'ui.whatsThisApp': 'これは何ですか' }));
    await japanese;
    assert.equal(manager.userLanguage, 'fr');
    assert.equal(manager.translations['ui.whatsThisApp'], 'Qu’est-ce que c’est ?');
    assert.equal(document.querySelector('.whats-this').textContent, 'Qu’est-ce que c’est ?');
    assert.equal(calls.filter(call => call[0] === 'electron.updateApplicationMenu').length, 1);
  });
});

test('resolves documentation paths and whats-this link behavior', async () => {
  await withUIHarness({ isElectron: false }, async ({ document, manager, opened }) => {
    assert.equal(manager.getLocalizedDocPath('/README.md'), 'https://effetune.frieve.com/');
    assert.equal(manager.getLocalizedDocPath('/plugins/eq.md#p'), 'https://effetune.frieve.com/docs/plugins/eq.html#p');
    assert.equal(manager.getLocalizedDocPath('/index.html'), 'https://effetune.frieve.com/docs/');
    assert.equal(manager.getLocalizedDocPath('/guide/page.html'), 'https://effetune.frieve.com/docs/guide/page.html');
    manager.userLanguage = 'ja';
    assert.equal(manager.getLocalizedDocPath('/README.html'), 'https://effetune.frieve.com/docs/i18n/ja/');
    assert.equal(manager.getLocalizedDocPath('/plugins/eq.md#p'), 'https://effetune.frieve.com/docs/i18n/ja/plugins/eq.html#p');
    assert.equal(manager.getLocalizedDocPath('/index.html'), 'https://effetune.frieve.com/docs/i18n/ja/');
    assert.equal(manager.getLocalizedDocPath('/guide/page.html'), 'https://effetune.frieve.com/docs/i18n/ja/guide/page.html');
    document.querySelector('.whats-this').click();
    assert.equal(opened[0][0], 'https://effetune.frieve.com/docs/i18n/ja/');
  });

  await withUIHarness({}, async ({ document, manager }) => {
    document.allElements.delete(document.querySelector('.whats-this'));
    manager.updateWhatsThisLinkTarget();
  });

  await withUIHarness({ electronAPI: { openExternalUrl: async () => { throw new Error('open failed'); } } }, async ({ document, opened }) => {
    await document.querySelector('.whats-this').click();
    await flushMicrotasks();
    assert.equal(opened.length, 1);
  });
});

test('shares URLs, opens music, manages presets, and creates audio players', async () => {
  const originalLoadFiles = AudioPlayer.prototype.loadFiles;
  const originalClose = AudioPlayer.prototype.close;
  let activeCalls = null;

  AudioPlayer.prototype.loadFiles = function loadFiles(files, append) {
    activeCalls?.push(['AudioPlayer.loadFiles', files, append]);
  };
  AudioPlayer.prototype.close = function close() {
    activeCalls?.push(['AudioPlayer.close']);
  };

  try {
    await withUIHarness({ isElectron: true, electronAPI: { openExternalUrl: async () => true } }, async ({ calls, document, manager, timers }) => {
      activeCalls = calls;
      const sharedPlugin = createPlugin('Gain');
      sharedPlugin.externalAssetInfo = {
        missing: false,
        kind: 'IR',
        ids: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
        names: ['Measured Hall']
      };
      const missingBPlugin = createPlugin('IR Reverb');
      missingBPlugin.externalAssetInfo = {
        missing: true,
        kind: 'IR',
        ids: ['bbbbbbbbbbbbbbbbbbbbbbbb'],
        names: ['Missing B Hall']
      };
      manager.audioManager.pipelineA = [sharedPlugin];
      manager.audioManager.pipelineB = [missingBPlugin];
      manager.audioManager.pipeline = [sharedPlugin];
      await manager.shareButton.click();
      const shareMessageTimer = [...timers].reverse().find(timer => timer.delay === 3000);
      assert.ok(shareMessageTimer);
      assert.equal(manager.stateManager.errorDisplay.textContent, 'Copied URL');

      manager.queueMissingExternalAssetSummary();
      manager.queueMissingExternalAssetSummary();
      const summaryTimers = timers.filter(timer => timer.delay === 50);
      assert.equal(summaryTimers.length, 2);
      assert.equal(calls.some(call => call[0] === 'clearTimeout'), true);
      summaryTimers.at(-1).fn();
      assert.match(manager.stateManager.errorDisplay.textContent, /One external file could not be found/);
      shareMessageTimer.fn();
      assert.match(manager.stateManager.errorDisplay.textContent, /One external file could not be found/);
      for (let index = timers.length - 1; index >= 0; index -= 1) {
        if (timers[index].delay === 50) timers.splice(index, 1);
      }
      timers.splice(0).forEach(timer => timer.fn());
      assert.equal(manager.stateManager.errorDisplay.textContent, '');

      await manager.openMusicButton.click();
      assert.equal(calls.some(call => call[0] === 'electron.openMusicFile'), true);

      assert.deepEqual(manager.getCurrentPresetData(), { preset: true });
      manager.loadPreset(null);
      assert.match(manager.stateManager.errorDisplay.textContent, /invalidPresetData/);
      manager.loadPreset({ pipeline: [{ name: 'A' }] });
      manager.loadPreset({ plugins: [{ name: 'B' }] });
      manager.loadPreset({ nope: true });
      manager.pipelineManager.loadPreset = () => { throw new Error('load failed'); };
      manager.loadPreset({ plugins: [] });

      const player = await manager.createAudioPlayer(['a.wav']);
      assert.equal(await manager.createAudioPlayer(['b.wav']), player);
      assert.equal(calls.some(call => call[0] === 'AudioPlayer.loadFiles'), true);
      const replacement = await manager.createAudioPlayer(['c.wav'], true);
      assert.notEqual(replacement, player);
      assert.equal(calls.some(call => call[0] === 'AudioPlayer.close'), true);

      assert.equal(manager.pipelineManager.presetManager.currentPresetName, '');
    });

    await withUIHarness({ isElectron: false }, async ({ calls, document, objectUrls, manager }) => {
      activeCalls = calls;
      await manager.openMusicButton.click();
      const fileInput = [...document.allElements].find(element => element.type === 'file' && element.parentNode);
      assert.equal(fileInput.accept, 'audio/*,video/mp4,image/jpeg,image/png,.dsf,.dff,.mid,.midi,.kar,.musicxml,.xml,.mxl,.zip,.lzh,.lha,.tar,.tgz,.gz,.mp4,.webm,.m4v,.mov,.mkv,.3gp,.cue,.lrc,.wrd,.jpg,.png');
      fileInput.files = [{ name: 'song.wav', async arrayBuffer() { return new ArrayBuffer(0); } }];
      await fileInput.dispatch('change', { target: fileInput });
      await flushMicrotasks();
      const loadFilesCall = calls.find(call => call[0] === 'AudioPlayer.loadFiles');
      assert.equal(loadFilesCall[1][0].name, 'song.wav');
      assert.equal(objectUrls.length, 0);
      assert.equal(calls.some(call => call[0] === 'window.addEventListener' && call[1] === 'unload'), false);
      assert.ok(manager.audioPlayer);
    });

    const cue = { name: 'album.cue', size: 100, async arrayBuffer() { return new ArrayBuffer(0); } };
    const cueHandle = { kind: 'file', async getFile() { return cue; } };
    await withUIHarness({
      isElectron: false,
      async showOpenFilePicker(options) {
        assert.equal(options.multiple, true);
        assert.deepEqual(options.types[0].accept['application/x-lzh-compressed'], ['.lzh', '.lha']);
        assert.deepEqual(options.types[0].accept['application/gzip'], ['.gz', '.tgz']);
        return [cueHandle];
      }
    }, async ({ calls, document, manager }) => {
      activeCalls = calls;
      const source = { name: 'album.wav', size: 1000, async arrayBuffer() { return new ArrayBuffer(0); } };
      manager.webCueSourceResolver = async request => {
        assert.equal(request.cueFileHandle, cueHandle);
        return [source];
      };
      manager.playbackSelectionResolver = async (files, options) => {
        assert.deepEqual(files, [cue]);
        assert.equal(typeof options.cueSourceProvider, 'function');
        return { kind: 'cue', tracks: await options.cueSourceProvider({ parsedCue: { ok: true } }) };
      };

      await manager.openMusicButton.click();
      await flushMicrotasks();
      await flushMicrotasks();

      assert.equal([...document.allElements].some(element => element.type === 'file' && element.parentNode), false);
      const loadFilesCall = calls.find(call => call[0] === 'AudioPlayer.loadFiles');
      assert.deepEqual(loadFilesCall[1], [source]);
    });

    await withUIHarness({
      isElectron: false,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'
    }, async ({ document, manager }) => {
      await manager.openMusicButton.click();
      const fileInput = [...document.allElements].find(element => element.type === 'file');
      assert.equal(fileInput.accept, '');
      assert.equal(fileInput.multiple, true);
    });
  } finally {
    activeCalls = null;
    AudioPlayer.prototype.loadFiles = originalLoadFiles;
    AudioPlayer.prototype.close = originalClose;
  }
});

test('initializing network playback preserves local player creation while a changed selection cancels it', async () => {
  const originalLoadFiles = AudioPlayer.prototype.loadFiles;
  const loaded = [];
  AudioPlayer.prototype.loadFiles = function(files) { loaded.push(files); };
  try {
    for (const playerGeneration of [0, 1]) {
      await withUIHarness({}, async ({ manager }) => {
        manager.networkMusic = undefined;
        const files = ['initial.wav'];
        const pending = manager.createAudioPlayer(files);
        manager.networkMusic = { selectedPlayerId: playerGeneration ? 'remote' : 'local', playerGeneration };
        const player = await pending;
        assert.equal(player !== null, playerGeneration === 0);
        assert.equal(manager.audioPlayer !== null, playerGeneration === 0);
      });
    }
    assert.deepEqual(loaded, [['initial.wav']]);
  } finally {
    AudioPlayer.prototype.loadFiles = originalLoadFiles;
  }
});

test('a background player load retains every selected filename until the load settles', async t => {
  t.after(startDiagnosticRecording({}));
  let finish;
  const player = { loadFiles: () => new Promise(resolve => { finish = resolve; }) };
  const manager = Object.assign(Object.create(UIManager.prototype), { audioPlayer: player });
  const files = Array.from({ length: 205 }, (_, i) => ({ name: `Family recording ${i}.wav` }));
  assert.equal(await manager.createAudioPlayer(files), player);
  assert.equal(diagnosticDictionary().get(files[0].name), '<track>');
  finish();
  await Promise.resolve();
  assert.equal(diagnosticDictionary().has(files[0].name), false);
  assert.equal(diagnosticDictionary().get(files.at(-1).name), '<track>');
});

test('a caller can await a player load and receive its failure', async () => {
  let rejectLoad;
  const player = { loadFiles: () => new Promise((resolve, reject) => { rejectLoad = reject; }) };
  const manager = Object.assign(Object.create(UIManager.prototype), { audioPlayer: player });
  const pending = manager.createAudioPlayer(['shared.wav'], false, { waitForLoad: true });
  await Promise.resolve();
  const error = Object.assign(new Error('blocked'), { code: 'visible-start-required' });
  rejectLoad(error);
  await assert.rejects(pending, failure => failure === error);
});

test('web selection survives network initialization but cancels real target changes across both waits', async () => {
  for (const stage of ['resolve', 'create']) {
    for (const playerGeneration of [0, 1]) {
      const loaded = [], file = { name: 'initial.wav' };
      const target = { selectedPlayerId: playerGeneration ? 'remote' : 'local', playerGeneration };
      const manager = Object.assign(Object.create(UIManager.prototype), {
        playbackSelectionGeneration: 0,
        playbackSelectionResolver: async () => {
          if (stage === 'resolve') manager.networkMusic = target;
          return { tracks: [file] };
        },
        createAudioPlayer: async () => {
          if (stage === 'create') manager.networkMusic = target;
          return { async loadFiles(files) { loaded.push(files); } };
        },
        setError() { assert.fail('A selection race must not produce an error'); }
      });
      assert.equal(await manager.openWebPlaybackSelection([file], true), playerGeneration === 0);
      assert.deepEqual(loaded, playerGeneration === 0 ? [[file]] : []);
    }
  }
});

test('opening a web music file keeps Visualizer open and still selects Player from other views', async () => {
  for (const [initialView, expectedView] of [
    ['view-visualizer', 'view-visualizer'],
    ['view-effects', 'view-player'],
    ['view-library', 'view-player']
  ]) {
    await withUIHarness({ bodyClassName: initialView }, async ({ calls, document, manager }) => {
      const file = { name: 'song.wav' };
      manager.playbackSelectionResolver = async files => ({ tracks: files });
      manager.beginPlaybackSelectionGestureResume = () => Promise.resolve(true);
      manager.createAudioPlayer = async () => ({
        async loadFiles(files) { calls.push(['loadFiles', files]); }
      });

      assert.equal(await manager.handleWebPlaybackFiles([file]), true);
      assert.deepEqual(calls.find(call => call[0] === 'loadFiles'), ['loadFiles', [file]]);
      assert.equal(document.body.classList.contains(expectedView), true);
      assert.equal(document.body.classList.contains('view-visualizer'), initialView === 'view-visualizer');
    });
  }
});

test('local Remote Control starts and releases its renderer without enabling OpenHome advertisement', async () => {
  const calls = [];
  const bridge = createOpenHomeBridge(calls, { localControlEnabled: true });
  await withUIHarness({ appConfig: { openHomeRemoteControl: false }, electronAPI: { openHomeV1: bridge } }, async ({ manager }) => {
    assert.equal(manager.audioPlayer, null);
    const player = await manager.setOpenHomeRemoteRuntimeReady();
    assert.ok(player);
    assert.equal(manager.openHomeRemoteControlEnabled, false);
    assert.equal(manager.shouldRetainAudioPlayerForOpenHome(player), true);
    assert.equal(calls.filter(call => call[0] === 'openHome.rendererReady').length, 1);
    await bridge.emitStatus({ localControlEnabled: false });
    assert.equal(manager.audioPlayer, null);
    assert.equal(calls.filter(call => call[0] === 'openHome.rendererUnavailable').length, 1);
  });
});

test('Remote Control status changes share renderer ownership with OpenHome advertisement', async () => {
  const bridge = createOpenHomeBridge([]);
  await withUIHarness({ appConfig: { openHomeRemoteControl: false }, electronAPI: { openHomeV1: bridge } }, async ({ manager }) => {
    await manager.setOpenHomeRemoteRuntimeReady();
    assert.equal(manager.audioPlayer, null);
    await bridge.emitStatus({ localControlEnabled: true });
    const player = manager.audioPlayer;
    assert.ok(player);
    await manager.setOpenHomeRemoteControlEnabled(true);
    await bridge.emitStatus({ localControlEnabled: false });
    assert.equal(manager.audioPlayer, player);
    assert.equal(manager.shouldRetainAudioPlayerForOpenHome(player), true);
    await manager.setOpenHomeRemoteControlEnabled(false);
    assert.equal(manager.audioPlayer, null);
  });
});

test('a newer Remote Control notification owns the renderer when the initial status arrives late', async () => {
  const bridgeCalls = [], initialStatus = createDeferred();
  const bridge = createOpenHomeBridge(bridgeCalls);
  bridge.getStatus = () => initialStatus.promise;
  await withUIHarness({ appConfig: { openHomeRemoteControl: false }, electronAPI: { openHomeV1: bridge } }, async ({ manager, calls }) => {
    const ready = manager.setOpenHomeRemoteRuntimeReady();
    await bridge.emitStatus({ localControlEnabled: true });
    const player = manager.audioPlayer;
    assert.ok(player);
    initialStatus.resolve({ localControlEnabled: false });
    assert.equal(await ready, player);
    assert.equal(manager.audioPlayer, player);
    assert.equal(manager.shouldRetainAudioPlayerForOpenHome(player), true);
    assert.equal(bridgeCalls.filter(call => call[0] === 'openHome.rendererReady').length, 1);
    assert.equal(bridgeCalls.filter(call => call[0] === 'openHome.rendererUnavailable').length, 0);

    const pageHide = calls.findLast(call => call[0] === 'window.addEventListener' && call[1] === 'pagehide');
    assert.ok(pageHide);
    pageHide[2]();
    await bridge.emitStatus({ localControlEnabled: false });
    assert.equal(manager.openHomeLocalControlEnabled, true, 'Page teardown unsubscribes from later host status changes');
    assert.equal(manager.audioPlayer, player);
    player.close({ force: true });
  });
});

test('saved OpenHome enablement waits for runtime readiness before creating its renderer', async () => {
  const enabledCalls = [];
  const enabledBridge = createOpenHomeBridge(enabledCalls);
  await withUIHarness({
    appConfig: { openHomeRemoteControl: true },
    electronAPI: { openHomeV1: enabledBridge }
  }, async ({ manager }) => {
    assert.equal(manager.audioPlayer, null);
    assert.equal(enabledCalls.some(call => call[0] === 'openHome.rendererReady'), false);

    const player = await manager.setOpenHomeRemoteRuntimeReady();
    assert.ok(player);
    assert.equal(player.ui.container, null);
    assert.equal(manager.openHomeRendererPlayer, player);
    assert.equal(enabledCalls.filter(call => call[0] === 'openHome.rendererReady').length, 1);

    await manager.setOpenHomeRemoteControlEnabled(false);
    assert.equal(manager.audioPlayer, null);
    assert.equal(enabledCalls.filter(call => call[0] === 'openHome.rendererUnavailable').length, 1);
  });

  const disabledCalls = [];
  await withUIHarness({
    appConfig: { openHomeRemoteControl: false },
    electronAPI: { openHomeV1: createOpenHomeBridge(disabledCalls) }
  }, async ({ manager }) => {
    await manager.setOpenHomeRemoteRuntimeReady();
    assert.equal(manager.audioPlayer, null);
    assert.equal(disabledCalls.some(call => call[0] === 'openHome.rendererReady'), false);
  });
});

test('enabling OpenHome before runtime readiness defers and then reuses one renderer endpoint', async () => {
  const bridgeCalls = [];
  await withUIHarness({
    appConfig: { openHomeRemoteControl: false },
    electronAPI: { openHomeV1: createOpenHomeBridge(bridgeCalls) }
  }, async ({ manager }) => {
    assert.equal(manager.audioPlayer, null);

    assert.equal(await manager.setOpenHomeRemoteControlEnabled(true), null);
    assert.equal(bridgeCalls.some(call => call[0] === 'openHome.rendererReady'), false);

    const earlyPlayer = await manager.createAudioPlayer([], false);
    assert.equal(bridgeCalls.some(call => call[0] === 'openHome.rendererReady'), false);

    const player = await manager.setOpenHomeRemoteRuntimeReady();
    assert.ok(player);
    assert.equal(player, earlyPlayer);
    assert.equal(manager.audioPlayer, player);
    assert.equal(await manager.setOpenHomeRemoteControlEnabled(true), player);
    assert.equal(bridgeCalls.filter(call => call[0] === 'openHome.rendererReady').length, 1);

    await manager.setOpenHomeRemoteControlEnabled(false);
    assert.equal(manager.audioPlayer, null);
    assert.equal(bridgeCalls.filter(call => call[0] === 'openHome.rendererUnavailable').length, 1);
  });
});

test('enabling OpenHome after runtime readiness creates its renderer immediately', async () => {
  const bridgeCalls = [];
  await withUIHarness({
    appConfig: { openHomeRemoteControl: false },
    electronAPI: { openHomeV1: createOpenHomeBridge(bridgeCalls) }
  }, async ({ manager }) => {
    assert.equal(await manager.setOpenHomeRemoteRuntimeReady(), null);
    const player = await manager.setOpenHomeRemoteControlEnabled(true);
    assert.ok(player);
    assert.equal(manager.audioPlayer, player);
    assert.equal(bridgeCalls.filter(call => call[0] === 'openHome.rendererReady').length, 1);

    await manager.setOpenHomeRemoteControlEnabled(false);
  });
});

test('closing the player UI keeps the OpenHome renderer alive until the feature is disabled', async () => {
  const bridgeCalls = [];
  await withUIHarness({
    appConfig: { openHomeRemoteControl: true },
    electronAPI: { openHomeV1: createOpenHomeBridge(bridgeCalls) }
  }, async ({ calls, manager }) => {
    const player = await manager.setOpenHomeRemoteRuntimeReady();
    const track = { name: 'Song.flac', meta: { title: 'Song', album: 'Album', artist: 'Artist' } };
    player.stateManager.updateState({ currentTrack: track, artworkUrl: 'blob:cover' }, 'test');
    const visualizer = Object.assign(Object.create(VisualizerView.prototype), { uiManager: manager });
    player.ui.container = { id: 'player-ui' };
    assert.deepEqual(visualizer.metadata(), {
      title: 'Song', album: 'Album', artist: 'Artist', artwork: [{ src: 'blob:cover' }],
      artworkPending: false,
      'track-info': 'Title: Song\nArtist: Artist\nAlbum: Album'
    });
    player.ui.removeUI = () => {
      calls.push(['AudioPlayerUI.removeUI']);
      player.ui.container = null;
    };
    player.playbackManager.savePlayerState = () => calls.push(['AudioPlayer.savePlayerState']);
    player.stop = async () => calls.push(['AudioPlayer.stop']);

    assert.equal(player.close(), false);
    assert.equal(visualizer.metadata(), null);
    await flushMicrotasks();
    assert.equal(manager.audioPlayer, player);
    assert.equal(player.ui.container, null);
    assert.equal(player.stateManager.getStateSnapshot().currentTrack, track);
    assert.equal(visualizer.metadata(), null);
    assert.equal(calls.some(call => call[0] === 'AudioPlayer.savePlayerState'), true);
    assert.equal(calls.some(call => call[0] === 'AudioPlayer.stop'), true);
    assert.equal(calls.some(call => call[0] === 'AudioPlayerUI.removeUI'), true);
    assert.equal(bridgeCalls.some(call => call[0] === 'openHome.rendererUnavailable'), false);

    player.ui.container = { id: 'reopened-player-ui' };
    assert.equal(visualizer.metadata().title, 'Song');
    player.ui.removeUI();

    await manager.setOpenHomeRemoteControlEnabled(false);
    assert.equal(manager.audioPlayer, null);
    assert.equal(visualizer.metadata(), null);
    assert.equal(bridgeCalls.filter(call => call[0] === 'openHome.rendererUnavailable').length, 1);
  });
});

test('share success only shows copy confirmation for external Measurement and IR data', async () => {
  for (const kind of ['Measurement', 'IR']) {
    await withUIHarness({}, async ({ manager }) => {
      const plugin = createPlugin(kind === 'IR' ? 'IR Reverb' : 'Room EQ');
      plugin.externalAssetInfo = {
        missing: false,
        kind,
        ids: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
        names: ['External data']
      };
      manager.audioManager.pipeline = [plugin];

      await manager.shareButton.click();

      assert.equal(manager.stateManager.errorDisplay.textContent, 'Copied URL');
    });
  }
});

test('VST 3 state bodies stay out of the address bar but travel in a share URL that fits', async () => {
  const copied = [];
  await withUIHarness({
    clipboardWrite(text) {
      copied.push(text);
      return Promise.resolve();
    }
  }, async ({ calls, manager, timers }) => {
    const vst3 = state => ({ ...createPlugin('VST 3'), getSerializableParameters: () => ({ cid: 'C', sh: 'h', st: state }) });
    manager.audioManager.pipeline = [vst3('Qk9EWQ==')];
    manager.urlReflectionEnabled = true;
    manager.updateURL();
    timers.splice(0).forEach(timer => timer.fn());
    const reflected = calls.find(call => call[0] === 'history.replaceState')[3];
    const [barState] = decodePipelineState(reflected.searchParams.get('p'));
    assert.equal(barState.st, undefined);
    assert.equal(barState.sh, 'h');
    assert.equal(barState.cid, 'C');

    await manager.shareButton.click();
    assert.equal(decodePipelineState(new URL(copied[0]).searchParams.get('p'))[0].st, 'Qk9EWQ==');

    manager.audioManager.pipeline = [vst3('A'.repeat(2 * 1024 * 1024))];
    await manager.shareButton.click();
    assert.equal(copied.length, 1, 'a URL too long to open is not shared');
    // The harness shows keys it has no translation for.
    assert.equal(manager.stateManager.errorDisplay.textContent, 'error.pipelineUrlTooLarge');
  });
});

test('only the latest pipeline share attempt can publish completion feedback', async () => {
  const scenarios = [
    {
      latestSucceeds: true,
      completeLatest: deferred => deferred.resolve(),
      completeStale: deferred => deferred.reject(new Error('stale copy failure')),
      expectedMessage: /Copied URL/,
      unexpectedMessage: /Copy failed/,
      expectedTimerDuration: 3000
    },
    {
      latestSucceeds: false,
      completeLatest: deferred => deferred.reject(new Error('latest copy failure')),
      completeStale: deferred => deferred.resolve(),
      expectedMessage: /Copy failed/,
      unexpectedMessage: /Copied URL/,
      expectedTimerDuration: 5000
    }
  ];

  for (const scenario of scenarios) {
    const clipboardAttempts = [createDeferred(), createDeferred()];
    let clipboardIndex = 0;
    await withUIHarness({
      clipboardWrite() {
        return clipboardAttempts[clipboardIndex++].promise;
      }
    }, async ({ manager, timers }) => {
      manager.audioManager.pipeline = [createPlugin('Gain')];

      const staleShare = manager.shareButton.click();
      const latestShare = manager.shareButton.click();
      assert.equal(clipboardIndex, 2);

      scenario.completeLatest(clipboardAttempts[1]);
      await latestShare;
      scenario.completeStale(clipboardAttempts[0]);
      await staleShare;

      assert.match(manager.stateManager.errorDisplay.textContent, scenario.expectedMessage);
      assert.doesNotMatch(manager.stateManager.errorDisplay.textContent, scenario.unexpectedMessage);
      assert.equal(timers.filter(timer => timer.delay === scenario.expectedTimerDuration).length, 1);
      const staleDuration = scenario.latestSucceeds ? 5000 : 3000;
      assert.equal(timers.some(timer => timer.delay === staleDuration), false);
    });
  }
});

test('audio player replacement reserves layout until the new player mounts', async () => {
  await withUIHarness({}, async ({ document, manager, timers }) => {
    const container = document.createElement('div');
    container.className = 'audio-player';
    container.rect = { left: 0, top: 0, right: 640, bottom: 72, width: 640, height: 72 };
    container.style.margin = '1px 2px 3px 4px';
    document.body.appendChild(container);
    manager.audioPlayer = { ui: { container } };

    manager.preserveAudioPlayerLayoutForReplacement();

    const placeholder = manager.audioPlayerLayoutPlaceholder;
    assert.ok(placeholder);
    assert.equal(placeholder.className, 'audio-player-layout-placeholder');
    assert.equal(placeholder.style.height, '72px');
    assert.deepEqual(['Top', 'Right', 'Bottom', 'Left'].map(side => placeholder.style[`margin${side}`]),
      ['1px', '2px', '3px', '4px']);
    assert.equal(placeholder.parentNode, document.body);
    assert.equal(timers.at(-1).delay, 5000);

    manager.releaseAudioPlayerLayoutPlaceholder();

    assert.equal(manager.audioPlayerLayoutPlaceholder, null);
    assert.equal(placeholder.parentNode, null);
  });
});

test('pipeline menus follow copy sources and blind test availability after edits and restores', async () => {
  await withUIHarness({}, async ({ audioManager, manager }) => {
    const assertDisabled = (copyAToB, copyBToA, blindTest) => {
      assert.deepEqual([
        manager.copyAToBButton.disabled,
        manager.copyBToAButton.disabled,
        manager.doubleBlindTestButton.disabled
      ], [copyAToB, copyBToA, blindTest]);
    };
    assertDisabled(false, true, true);

    let menuRefreshes = 0;
    manager.refreshApplicationMenu = () => { menuRefreshes++; };
    await manager.copyAToBButton.click();
    assertDisabled(false, false, false);
    assert.equal(menuRefreshes, 1);

    manager.updateEditButtons();
    assert.equal(menuRefreshes, 1);

    // An empty pipeline still counts as present for the blind test.
    audioManager.pipelineA = [];
    audioManager.pipelineB = [];
    manager.updateEditButtons();
    assertDisabled(false, false, false);
    assert.equal(menuRefreshes, 1);

    audioManager.pipelineA = [createPlugin('A')];
    audioManager.pipelineB = null;
    audioManager.listeners.get('pipelineChanged')({ pipeline: 'A' });
    assertDisabled(false, true, true);
    assert.equal(menuRefreshes, 2);

    audioManager.pipelineB = [createPlugin('B')];
    audioManager.listeners.get('pipelineChanged')({ pipeline: 'B' });
    assertDisabled(false, false, false);

    manager.doubleBlindTest = { isActive: () => true };
    manager.togglePipelineMenu();
    assertDisabled(true, true, true);

    manager.doubleBlindTest = null;
    manager.updatePipelineToggleButton();
    assertDisabled(false, false, false);
  });
});

test('wires clipboard, history, pipeline toggles, menus, and keyboard shortcuts', async () => {
  await withUIHarness({}, async ({ audioManager, calls, document, manager }) => {
    await manager.cutButton.click();
    await manager.copyButton.click();
    await manager.pasteButton.click();
    await flushMicrotasks();
    assert.equal(calls.some(call => call[0] === 'clipboard.cut'), true);
    assert.equal(calls.some(call => call[0] === 'clipboard.copy'), true);

    await manager.undoButton.click();
    await manager.redoButton.click();
    assert.equal(calls.some(call => call[0] === 'pipeline.undo'), true);
    assert.equal(calls.some(call => call[0] === 'pipeline.redo'), true);

    await manager.pipelineToggleButton.click();
    assert.equal(calls.some(call => call[0] === 'audio.togglePipelineWithTransition'), true);
    await manager.pipelineMenuButton.click();
    assert.equal(manager.pipelineMenu.classList.contains('show'), true);
    await manager.copyAToBButton.click();
    assert.equal(manager.pipelineMenu.classList.contains('show'), false);
    manager.pipelineMenu.classList.add('show');
    document.dispatch('click', { target: document.body });
    assert.equal(manager.pipelineMenu.classList.contains('show'), false);
    await manager.copyBToAButton.click();
    const doubleBlind = {
      active: false,
      enterFresh() {
        calls.push(['doubleBlind.enterFresh']);
        this.active = true;
      },
      isActive() {
        return this.active;
      }
    };
    manager.doubleBlindTest = doubleBlind;
    manager.getDoubleBlindTest = () => doubleBlind;
    await manager.doubleBlindTestButton.click();
    assert.equal(manager.getDoubleBlindTest().isActive(), true);
    doubleBlind.active = false;

    manager.updatePipelineToggleButton();
    assert.equal(manager.pipelineToggleButton.textContent, audioManager.currentPipeline);
    manager.togglePipelineMenu();
    manager.hidePipelineMenu();

    manager._pipelineSwitching = true;
    await manager.togglePipeline();
    await manager.switchPipelineWithTransition('A');
    manager._pipelineSwitching = false;
    audioManager.currentPipeline = 'A';
    await manager.switchPipelineWithTransition('A');
    await manager.switchPipelineWithTransition('B');
    assert.equal(calls.some(call => call[0] === 'audio.setCurrentPipelineWithTransition' && call[1] === 'B'), true);

    document.dispatch('keydown', { key: 't', target: document.body });
    document.dispatch('keydown', { key: 'a', target: document.body });
    audioManager.pipelineB = null;
    document.dispatch('keydown', { key: 'b', target: document.body });
    audioManager.pipelineB = [createPlugin('B')];
    document.dispatch('keydown', { key: 'b', target: document.body });
    document.dispatch('keydown', { key: 'b', ctrlKey: true, target: document.body });
    const input = document.createElement('input');
    document.dispatch('keydown', { key: 'b', target: input });
    doubleBlind.isActive = () => true;
    document.dispatch('keydown', { key: 't', target: document.body });
  });

  await withUIHarness({}, async ({ manager }) => {
    manager.pipelineManager.clipboardManager.handlePaste = () => { throw new Error('paste failed'); };
    await manager.pasteButton.click();
    await flushMicrotasks();
    assert.match(manager.stateManager.errorDisplay.textContent, /Read failed/);
  });
});

test('keeps a parameter slider fill synced during consecutive direct number input', async () => {
  await withUIHarness({}, async ({ document, manager }) => {
    const row = appendElement(document, document.body, 'div', '', 'parameter-row');
    const slider = appendElement(document, row, 'input', 'parameter-slider');
    slider.type = 'range';
    slider.min = '-10';
    slider.max = '30';
    slider.value = '0';
    const valueInput = appendElement(document, row, 'input', 'parameter-value');
    valueInput.type = 'number';
    valueInput.addEventListener('input', (event) => {
      slider.value = event.target.value;
    });

    manager.initRangeFillStyling();
    assert.equal(slider.style['--et-range-fill'], '25%');
    assert.equal(slider.style['--et-range-origin'], '25%');

    valueInput.focus();
    for (const [value, expectedFill] of [['-5', '12.5%'], ['20', '75%'], ['30', '100%']]) {
      valueInput.value = value;
      await valueInput.dispatch('input');
      document.dispatch('input', { target: valueInput });

      assert.equal(document.activeElement, valueInput);
      assert.equal(slider.style['--et-range-fill'], expectedFill);
      assert.equal(slider.style['--et-range-origin'], '25%');
    }
  });
});

test('keeps a custom plugin parameter slider fill synced from number input', async () => {
  await withUIHarness({}, async ({ document, manager }) => {
    const pluginUi = appendElement(document, document.body, 'div', '', 'plugin-parameter-ui');
    const customRow = appendElement(document, pluginUi, 'div', '', 'band-controls');
    const slider = appendElement(document, customRow, 'input', 'band-q-slider');
    slider.type = 'range';
    slider.min = '0.1';
    slider.max = '10.1';
    slider.value = '2.1';
    const valueInput = appendElement(document, customRow, 'input', 'band-q-value');
    valueInput.type = 'number';
    valueInput.addEventListener('input', (event) => {
      slider.value = event.target.value;
    });

    manager.initRangeFillStyling();
    assert.equal(slider.style['--et-range-fill'], '20%');

    valueInput.value = '8.1';
    await valueInput.dispatch('input');
    document.dispatch('input', { target: valueInput });

    assert.equal(slider.style['--et-range-fill'], '80%');
  });
});

test('keeps a vertical slider fill synced when a double-click resets the band', async () => {
  await withUIHarness({}, async ({ document, manager }) => {
    const pluginUi = appendElement(document, document.body, 'div', '', 'plugin-parameter-ui');
    const sliderContainer = appendElement(document, pluginUi, 'div', '', 'slider-container');
    const slider = appendElement(document, sliderContainer, 'input', 'band-slider', 'vertical-slider');
    slider.type = 'range';
    slider.min = '-12';
    slider.max = '12';
    slider.value = '6';
    slider.addEventListener('dblclick', () => {
      slider.value = '0';
    });

    manager.initRangeFillStyling();
    assert.equal(slider.style['--et-range-fill'], '75%');
    assert.equal(slider.style['--et-range-origin'], '50%');

    await slider.dispatch('dblclick');
    document.dispatch('dblclick', { target: slider });

    assert.equal(slider.style['--et-range-fill'], '50%');
    assert.equal(slider.style['--et-range-origin'], '50%');
  });
});

test('keeps sliders synced when a reset button rewrites values', async () => {
  await withUIHarness({}, async ({ document, manager }) => {
    const pluginUi = appendElement(document, document.body, 'div', '', 'plugin-parameter-ui');
    const sliderContainer = appendElement(document, pluginUi, 'div', '', 'slider-container');
    const slider = appendElement(document, sliderContainer, 'input', 'geq-slider', 'vertical-slider');
    slider.type = 'range';
    slider.min = '-12';
    slider.max = '12';
    slider.value = '12';
    const resetButton = appendElement(document, pluginUi, 'button', 'geq-reset', 'eq-reset-button');
    resetButton.addEventListener('click', () => {
      slider.value = '0';
    });

    manager.initRangeFillStyling();
    assert.equal(slider.style['--et-range-fill'], '100%');

    await resetButton.dispatch('click');
    document.dispatch('click', { target: resetButton });

    assert.equal(slider.style['--et-range-fill'], '50%');
    assert.equal(slider.style['--et-range-origin'], '50%');
  });
});

test('handles constructor localization rejection, menu refresh, and share failure', async () => {
  const originalInitLocalization = UIManager.prototype.initLocalization;
  UIManager.prototype.initLocalization = async () => { throw new Error('init failed'); };
  try {
    await withUIHarness({}, async ({ manager }) => {
      assert.ok(manager);
      await flushMicrotasks();
    });
  } finally {
    UIManager.prototype.initLocalization = originalInitLocalization;
  }

  await withUIHarness({}, async ({ manager }) => {
    manager.refreshApplicationMenu();
  });

  await withUIHarness({
    isElectron: true,
    electronAPI: {
      updateApplicationMenu: async () => ({ success: true }),
      getUserPresetsForTray: async () => ({ success: true, presets: [] }),
      updateTrayMenu: async () => ({ success: true })
    }
  }, async ({ manager, window }) => {
    manager.refreshApplicationMenu();
    await flushMicrotasks();
    const savedWindow = globalThis.window;
    manager.refreshApplicationMenu();
    const rejectingWindow = {};
    Object.defineProperty(rejectingWindow, 'uiManager', {
      get() {
        throw new Error('window unavailable');
      }
    });
    globalThis.window = rejectingWindow;
    await delay(0);
    globalThis.window = savedWindow;
  });

  await withUIHarness({ clipboardWriteError: new Error('copy failed') }, async ({ manager }) => {
    manager.audioManager.pipeline = [createPlugin('Gain')];
    await manager.shareButton.click();
    await flushMicrotasks();
    assert.match(manager.stateManager.errorDisplay.textContent, /Copy failed/);
  });
});


test('UI construction synchronously applies saved themes without needing a theme-color meta element', async () => {
  for (const [appConfig, expected] of [[{ theme: 'paper' }, 'paper'], [{}, 'graphite'], [{ theme: 'invalid' }, 'graphite']]) {
    await withUIHarness({ appConfig }, async ({ document, manager, window }) => {
      assert.equal(document.documentElement.dataset.theme, expected);
      const calls = [];
      window.ThemePalette = { refresh: () => calls.push('refresh') };
      manager.pipelineManager.core.updatePipelineUI = redraw => calls.push(redraw);
      const meta = document.createElement('meta');
      document.querySelector = () => meta;
      manager.setThemePreference('mint');
      assert.equal(document.documentElement.dataset.theme, 'mint');
      assert.equal(meta.content, '#eef6f1');
      assert.deepEqual(calls, ['refresh', true]);
      manager.syncThemeWithConfig(undefined);
      assert.equal(document.documentElement.dataset.theme, expected);
    });
  }
});


test('startup progress uses the current overlay, clamps percentages, and translates messages', async () => {
  const progress = { textContent: '' };
  const manager = Object.create(UIManager.prototype);
  await withGlobals({ document: { getElementById: id => id === 'startupProgress' ? progress : null } }, async () => {
    manager.updateLoadingProgress(-1);
    assert.equal(progress.textContent, 'Loading effects… 0%');
    manager.updateLoadingProgress(101);
    assert.equal(progress.textContent, 'Loading effects… 100%');
    manager.updateLoadingProgress(44.4);
    assert.equal(progress.textContent, 'Loading effects… 44%');
    manager.translations = { 'status.loadingPlugins': 'Effects: {percent}%', 'status.starting': 'Starting…' };
    manager.updateLoadingProgress(42);
    assert.equal(progress.textContent, 'Effects: 42%');
    manager.updateLoadingProgress();
    assert.equal(progress.textContent, 'Starting…');
  });
});

test('pipeline delay uses confirmed totals and stays in English on redraw', async () => {
  await withUIHarness({}, async ({ audioManager, document, manager }) => {
    const label = document.getElementById('pipelineLatency');
    const notify = totalSamples => {
      audioManager.totalPipelineLatencySamples = totalSamples;
      audioManager.listeners.get('dspLatency')({ samples: 384, totalSamples });
    };
    audioManager.dspPipelineLatencySamples = 384;
    notify(1024);
    assert.equal(label.textContent, 'Total Delay: 1024 samples');

    audioManager.visualSyncDelayFrames = 5000;
    manager.updateUITexts();
    assert.equal(label.textContent, 'Total Delay: 1024 samples');

    notify(5384);
    assert.equal(label.textContent, 'Total Delay: 5384 samples');
    manager.translations['ui.pipelineLatency'] = 'Delay: {samples}';
    manager.updateUITexts();
    assert.equal(label.textContent, 'Total Delay: 5384 samples');

    notify(384);
    assert.equal(label.textContent, 'Total Delay: 384 samples');
    manager.updateUITexts();
    assert.equal(label.textContent, 'Total Delay: 384 samples');
  });
});

test('Browser passes synchronous capture to its view and keeps audio selected when showing effects', async () => {
  await withUIHarness({ electronAPI: { browser: {} } }, async ({ manager, document }) => {
    let selections = 0;
    let shows = 0;
    let restores = 0;
    let finishCapture;
    let capture;
    manager.browserView = { input: {
      select() {
        selections++;
        capture = selections === 1 ? new Promise(resolve => { finishCapture = resolve; }) : Promise.resolve(true);
        return capture;
      },
      restoreDevice() { restores++; return Promise.resolve(true); }
    },
      async show(pendingCapture) { shows++; assert.equal(pendingCapture, capture); await pendingCapture; }, hide() {} };
    const firstVisit = manager.showBrowserView();
    assert.equal(selections, 1);
    await flushMicrotasks();
    assert.equal(shows, 1);
    finishCapture(true);
    assert.equal(await firstVisit, true);
    assert.equal(shows, 1);
    assert.equal(document.body.classList.contains('view-browser'), true);
    manager.showEffectPipelineView();
    assert.equal(document.body.classList.contains('view-browser'), false);
    assert.equal(restores, 0);
    assert.equal(await manager.showBrowserView(), true);
    assert.equal(await manager.showBrowserView(), true);
    assert.equal(selections, 3);
    assert.equal(shows, 3);
  });
});

test('a library dialog prevents Browser from acquiring audio or changing the view', async () => {
  await withUIHarness({ electronAPI: { browser: {} } }, async ({ manager, document }) => {
    let selections = 0;
    let shows = 0;
    manager.libraryView = { hasActiveDialog: () => true };
    manager.browserView = { input: { select() { selections++; return Promise.resolve(true); } },
      async show() { shows++; } };
    document.body.classList.add('view-library');
    assert.equal(await manager.showBrowserView(), false);
    assert.equal(selections, 0);
    assert.equal(shows, 0);
    assert.equal(document.body.classList.contains('view-library'), true);
    assert.equal(document.body.classList.contains('view-browser'), false);
  });
});

test('an active Double Blind Test permits Browser visits without forcing a return', async () => {
  await withUIHarness({ electronAPI: { browser: {} } }, async ({ manager, document }) => {
    let selections = 0;
    let shows = 0;
    let hides = 0;
    manager.doubleBlindTest = { isActive: () => true };
    manager.browserButton = document.createElement('button');
    manager.browserButton.disabled = false;
    manager.browserView = {
      input: { select() { selections++; return Promise.resolve(true); } },
      async show() { shows++; },
      hide() { hides++; }
    };
    assert.equal(await manager.showBrowserView(), true);
    assert.equal(manager.browserButton.disabled, false);

    manager.updateEffectPipelineVisibility();
    assert.equal(hides, 0);
    assert.equal(document.body.classList.contains('view-browser'), true);
    assert.equal(manager.browserButton.disabled, false);
    assert.equal(manager.browserButton['aria-pressed'], 'true');
    assert.equal(selections, 1);
    assert.equal(shows, 1);
    assert.equal(manager.showEffectPipelineView(), true);
    assert.equal(hides, 1);
    assert.equal(await manager.showBrowserView(), true);
    assert.equal(selections, 2);
    assert.equal(shows, 2);
  });
});

test('a pending Browser visit can finish while a Double Blind Test is active', async () => {
  await withUIHarness({ electronAPI: { browser: {} } }, async ({ manager, document }) => {
    let active = false;
    let finishRestore;
    let selections = 0;
    let shows = 0;
    manager.doubleBlindTest = { isActive: () => active };
    manager.browserButton = document.createElement('button');
    manager.browserButton.disabled = false;
    manager.browserView = {
      input: { select() { selections++; return Promise.resolve(true); } },
      async show() { shows++; }
    };
    manager.miniPlayerMode = true;
    manager.setMiniPlayerMode = () => new Promise(resolve => { finishRestore = resolve; });
    const visit = manager.showBrowserView();
    assert.equal(selections, 1);
    active = true;
    manager.updateEffectPipelineVisibility();
    finishRestore(true);
    assert.equal(await visit, true);
    assert.equal(shows, 1);
    assert.equal(document.body.classList.contains('view-browser'), true);
    assert.equal(manager.browserButton.disabled, false);
  });
});

test('Double Blind Test entry waits for successful Effects restoration from Mini Player', async () => {
  for (const encoded of [undefined, 'shared-test']) {
    for (const restored of [true, false]) {
      await withUIHarness({}, async ({ manager, document }) => {
        let finishRestore;
        let entries = 0;
        manager.doubleBlindTest = { isActive: () => false, enterFresh() { entries++; },
          restoreFromShare(value) { assert.equal(value, encoded); entries++; return true; } };
        manager.miniPlayerMode = true;
        document.body.classList.add('view-browser');
        manager.setMiniPlayerMode = () => new Promise(resolve => {
          finishRestore = () => { manager.miniPlayerMode = !restored; resolve(restored); };
        });
        const entry = manager.startDoubleBlindTest(encoded);
        await flushMicrotasks();
        assert.equal(entries, 0);
        finishRestore();
        assert.equal(await entry, restored);
        assert.equal(entries, restored ? 1 : 0);
        assert.equal(document.body.classList.contains('view-browser'), !restored);
      });
    }
  }
});

test('UPnP AV and AirPlay status listeners retain the shared renderer without returning it across IPC', async () => {
  for (const protocol of ['upnp', 'airplay']) {
    const openHome = createOpenHomeBridge([], { localControlEnabled: false, upnpAvEnabled: protocol === 'upnp' });
    const airPlay = createOpenHomeBridge([], { enabled: protocol === 'airplay' });
    await withUIHarness({ appConfig: { openHomeRemoteControl: false,
      upnpAvRemoteControl: protocol === 'upnp', airPlayReceiver: protocol === 'airplay' },
      electronAPI: { openHomeV1: openHome, airPlayV1: airPlay } }, async ({ manager }) => {
      assert.equal(manager.audioPlayer, null);
      const player = await manager.setOpenHomeRemoteRuntimeReady();
      assert.ok(player);
      assert.equal(manager.shouldRetainAudioPlayerForOpenHome(player), true);
      const statusResults = protocol === 'upnp'
        ? await openHome.emitStatus({ upnpAvEnabled: true })
        : await airPlay.emitStatus({ enabled: true });
      assert.equal(statusResults.length, 1);
      assert.ok(statusResults[0] === undefined, 'IPC status callbacks must not return the renderer-owned player');
      assert.equal(manager.audioPlayer, player);
      assert.equal(player.close(), false);
      assert.equal(manager.audioPlayer, player);
      if (protocol === 'upnp') await openHome.emitStatus({ upnpAvEnabled: false });
      else await airPlay.emitStatus({ enabled: false });
      assert.equal(manager.audioPlayer, null);
      assert.equal(manager.isNetworkPlayerRequired(), false);
    });
  }
});
