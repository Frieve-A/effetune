import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { DoubleBlindTest } from '../../js/ui/double-blind-test/double-blind-test.js';
import { UIManager } from '../../js/ui-manager.js';
import { PluginManager } from '../../js/plugin-manager.js';
import { encodePipelineState, decodePipelineState } from '../../js/utils/pipeline-state-codec.js';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';

function createDeferred() {
  let resolve;
  const promise = new Promise(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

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

  add(...tokensToAdd) {
    const tokens = this._tokens();
    tokensToAdd.forEach(token => tokens.add(token));
    this._write(tokens);
  }

  remove(...tokensToRemove) {
    const tokens = this._tokens();
    tokensToRemove.forEach(token => tokens.delete(token));
    this._write(tokens);
  }

  contains(token) {
    return this._tokens().has(token);
  }

  toggle(token, force) {
    const tokens = this._tokens();
    const shouldAdd = force === undefined ? !tokens.has(token) : Boolean(force);
    if (shouldAdd) {
      tokens.add(token);
    } else {
      tokens.delete(token);
    }
    this._write(tokens);
    return shouldAdd;
  }
}

function parseAttributes(source) {
  const attrs = {};
  const pattern = /([:\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? match[4] ?? true;
  }
  return attrs;
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.eventListeners = new Map();
    this.attributes = {};
    this.className = '';
    this.classList = new FakeClassList(this);
    this.id = '';
    this.type = '';
    this.value = '';
    this.disabled = false;
    this.checked = false;
    this.textContent = '';
    this.style = { minWidth: '' };
    this.dataset = {};
    this.title = '';
    this.placeholder = '';
    this.isContentEditable = false;
    this.rect = { left: 0, top: 0, right: 640, bottom: 100, width: 640, height: 100 };
    this._innerHTML = '';
    this.focused = false;
    this.selected = false;
  }

  set innerHTML(value) {
    this._innerHTML = value;
    this.replaceChildren();
    this._seedChildrenFromHTML(value);
  }

  get innerHTML() {
    return this._innerHTML;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const siblings = this.parentNode.children;
    const index = siblings.indexOf(this);
    return index === -1 ? null : siblings[index + 1] || null;
  }

  setAttribute(name, value) {
    const normalized = value === undefined ? '' : String(value);
    this.attributes[name] = normalized;
    if (name === 'class') this.className = normalized;
    if (name === 'id') {
      this.id = normalized;
      this.ownerDocument.elementsById.set(normalized, this);
    }
    if (name === 'value') this.value = normalized;
    if (name === 'type') this.type = normalized;
    this[name] = normalized;
  }

  getAttribute(name) {
    return this.attributes[name];
  }

  hasAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  }

  appendChild(child) {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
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

  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    const index = this.children.indexOf(reference);
    if (index === -1) return this.appendChild(child);
    child.parentNode = this;
    this.children.splice(index, 0, child);
    this.childNodes = this.children;
    this.ownerDocument.allElements.add(child);
    if (child.id) this.ownerDocument.elementsById.set(child.id, child);
    return child;
  }

  replaceChildren(...nodes) {
    this.children.forEach(child => {
      child.parentNode = null;
    });
    this.children = [];
    this.childNodes = this.children;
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
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  addEventListener(type, listener) {
    if (!this.eventListeners.has(type)) {
      this.eventListeners.set(type, []);
    }
    this.eventListeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    if (!this.eventListeners.has(type)) return;
    this.eventListeners.set(
      type,
      this.eventListeners.get(type).filter(candidate => candidate !== listener)
    );
  }

  dispatch(type, event = {}) {
    const eventObject = createEvent(this, event);
    const results = [];
    for (const listener of this.eventListeners.get(type) || []) {
      results.push(listener(eventObject));
    }
    return Promise.all(results);
  }

  click() {
    return this.dispatch('click');
  }

  focus() {
    this.focused = true;
    this.ownerDocument.activeElement = this;
  }

  select() {
    this.selected = true;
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
    return selector.split(',').some(part => this._matchesSingle(part.trim()));
  }

  _matchesSingle(selector) {
    if (!selector) return false;
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector === 'input[type="range"]') return this.tagName === 'INPUT' && this.type === 'range';
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  querySelectorAll(selector) {
    const results = [];
    const visit = element => {
      for (const child of element.children) {
        if (child.matches(selector)) results.push(child);
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  _seedChildrenFromHTML(html) {
    if (!html.includes('dbt-')) return;

    const elementPattern = /<(div|h2|h3|button|p|label|input|datalist|ul|span)\b([^>]*)>/gi;
    let match;
    while ((match = elementPattern.exec(html)) !== null) {
      const tagName = match[1];
      const attrs = parseAttributes(match[2]);
      const child = this.ownerDocument.createElement(tagName);
      if (attrs.class) child.className = attrs.class;
      if (attrs.id) child.id = attrs.id;
      if (attrs.type) child.type = attrs.type;
      if (attrs.value !== undefined) child.value = String(attrs.value);
      if (attrs.disabled === true) child.disabled = true;
      if (attrs.checked === true) child.checked = true;
      child.attributes = attrs;
      this.appendChild(child);
    }
  }
}

function createEvent(defaultTarget, options = {}) {
  return {
    key: options.key,
    ctrlKey: Boolean(options.ctrlKey),
    metaKey: Boolean(options.metaKey),
    altKey: Boolean(options.altKey),
    repeat: Boolean(options.repeat),
    target: options.target ?? defaultTarget,
    prevented: 0,
    preventDefault() {
      this.prevented++;
    },
    ...options
  };
}

function createDocument(options = {}) {
  const documentRef = {
    allElements: new Set(),
    elementsById: new Map(),
    eventListeners: new Map(),
    body: null,
    head: null,
    activeElement: null,
    copiedBySelection: '',
    createElement(tagName) {
      const element = new FakeElement(tagName, documentRef);
      documentRef.allElements.add(element);
      return element;
    },
    getElementById(id) {
      return documentRef.elementsById.get(id) || null;
    },
    querySelector(selector) {
      return documentRef.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      return [...documentRef.allElements].filter(element => element.matches(selector));
    },
    addEventListener(type, listener) {
      if (!documentRef.eventListeners.has(type)) {
        documentRef.eventListeners.set(type, []);
      }
      documentRef.eventListeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      if (!documentRef.eventListeners.has(type)) return;
      documentRef.eventListeners.set(
        type,
        documentRef.eventListeners.get(type).filter(candidate => candidate !== listener)
      );
    },
    dispatch(type, event = {}) {
      const eventObject = createEvent(documentRef, event);
      const results = [];
      for (const listener of documentRef.eventListeners.get(type) || []) {
        results.push(listener(eventObject));
      }
      return { event: eventObject, results };
    },
    listenerCount(type) {
      return (documentRef.eventListeners.get(type) || []).length;
    },
    getSelection() {
      return options.selection ?? null;
    }
  };

  if (options.execCommand) {
    documentRef.execCommand = command => {
      documentRef.copiedBySelection = command;
      return options.execCommand(command);
    };
  }

  documentRef.body = documentRef.createElement('body');
  documentRef.head = documentRef.createElement('head');
  return documentRef;
}

function createStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
    clear() {
      data.clear();
    }
  };
}

function appendElement(parent, tagName, className, options = {}) {
  const element = parent.ownerDocument.createElement(tagName);
  element.className = className;
  if (options.id) element.id = options.id;
  if (options.width !== undefined) {
    element.rect = { ...element.rect, width: options.width };
  }
  parent.appendChild(element);
  return element;
}

function createPlugin(name, params = {}) {
  return {
    name,
    enabled: true,
    inputBus: params.inputBus ?? null,
    outputBus: params.outputBus ?? null,
    channel: params.channel ?? null,
    parameters: { gain: params.gain ?? 1 },
    updateCount: 0,
    setEnabled(value) {
      this.enabled = value;
    },
    getSerializableParameters() {
      return {
        ...this.parameters,
        id: 'ignored-id',
        type: 'ignored-type',
        enabled: 'ignored-enabled'
      };
    },
    setParameters(parameters) {
      this.parameters = { ...parameters };
    },
    updateParameters() {
      this.updateCount++;
    }
  };
}

function createHarness(options = {}) {
  const document = createDocument(options.documentOptions);
  const storage = createStorage(options.storage);
  const timers = [];
  const errors = [];
  const consoleMessages = [];
  const menuRefreshes = [];
  const urlUpdates = [];
  const historyReplacements = [];

  const mobilePlayerView = options.includeMobilePlayerView
    ? appendElement(document.body, 'div', 'mobile-player-view', { id: 'mobilePlayerView' })
    : null;
  const playerParent = options.playerInMobileView && mobilePlayerView
    ? mobilePlayerView
    : document.body;
  const player = options.includePlayer === false
    ? null
    : appendElement(playerParent, 'div', 'audio-player');
  const main = options.includeMain === false
    ? null
    : appendElement(document.body, 'div', 'main-container', { width: options.mainWidth ?? 640 });
  if (main) {
    appendElement(main, 'div', 'pipeline-child-a');
    appendElement(main, 'div', 'pipeline-child-b');
    main.style.display = options.mainDisplay ?? '';
  }

  const calls = [];
  const audioEvents = new Map();
  const audioManager = {
    pipelineA: options.pipelineA ?? [createPlugin('Alpha', { gain: 1, inputBus: 0, outputBus: 1, channel: 'L' })],
    pipelineB: 'pipelineB' in options ? options.pipelineB : [createPlugin('Beta', { gain: 2 })],
    currentPipeline: options.currentPipeline ?? 'B',
    audioContext: options.audioContext ?? { sampleRate: 48000 },
    _outputFadeToken: 0,
    setCurrentPipeline(label, silent) {
      calls.push(['setCurrentPipeline', label, silent]);
      if (options.throwSetCurrentPipeline) throw new Error('set current failed');
      this.currentPipeline = label;
    },
    enableParallelPipelines(label) {
      calls.push(['enableParallelPipelines', label]);
      if (options.enableParallelPromise) return options.enableParallelPromise;
      return options.rejectEnableParallel
        ? Promise.reject(new Error('parallel failed'))
        : Promise.resolve(options.enableParallelResult ?? true);
    },
    disableParallelPipelines(disableOptions) {
      calls.push(['disableParallelPipelines', disableOptions]);
      if (options.throwDisableParallel) throw new Error('disable failed');
      return options.disableParallelPromise ?? true;
    },
    fadeInOutput(seconds) {
      calls.push(['fadeInOutput', seconds]);
      if (options.throwFadeIn) throw new Error('fade in failed');
    },
    fadeInOutputForToken(token, seconds) {
      calls.push(['fadeInOutputForToken', token, seconds]);
      if (token !== this._outputFadeToken) return false;
      this.fadeInOutput(seconds);
      return true;
    },
    fadeOutOutput(seconds) {
      calls.push(['fadeOutOutput', seconds]);
      const token = ++this._outputFadeToken;
      if (options.throwFadeOut) throw new Error('fade out failed');
      return token;
    },
    setBlindSelection(label, seconds) {
      calls.push(['setBlindSelection', label, seconds]);
    },
    addEventListener(type, listener) {
      if (!audioEvents.has(type)) audioEvents.set(type, []);
      audioEvents.get(type).push(listener);
    },
    emit(type, detail) {
      for (const listener of audioEvents.get(type) || []) listener(detail);
    }
  };

  const createdPlugins = [];
  const pluginManager = {
    createPlugin(name) {
      calls.push(['createPlugin', name]);
      if (options.throwCreatePluginNames?.has(name)) throw new Error(`boom ${name}`);
      if (options.nullCreatePluginNames?.has(name)) return null;
      const plugin = createPlugin(name, { gain: 0 });
      createdPlugins.push(plugin);
      return plugin;
    }
  };

  let messageRevision = 0;
  const uiManager = {
    audioManager,
    pluginManager,
    expandedPlugins: new Set(),
    urlReflectionEnabled: true,
    t(key, params = undefined) {
      if (!params) return key;
      return `${key}:${JSON.stringify(params)}`;
    },
    setError(message, isError) {
      messageRevision += 1;
      errors.push({ message, isError });
    },
    clearError() {
      messageRevision += 1;
      errors.push({ clear: true });
    },
    showTransientMessage(message, isError, params = {}, duration = 3000) {
      const revision = ++messageRevision;
      errors.push({ message, isError });
      setTimeout(() => {
        if (revision !== messageRevision) return;
        this.clearError();
      }, duration);
    },
    refreshApplicationMenu: options.omitRefreshMenu ? undefined : () => {
      menuRefreshes.push('refresh');
    },
    updateURL() {
      urlUpdates.push('update');
      if (options.throwUpdateURL) throw new Error('url failed');
    },
    updatePipelineToggleButton() {
      calls.push(['updatePipelineToggleButton']);
      if (options.throwPipelineRestore) throw new Error('toggle failed');
    },
    updateEffectPipelineVisibility() {
      calls.push(['updateEffectPipelineVisibility', dbt.isActive(), main?.style.display]);
    },
    pipelineManager: {
      updatePipelineUI() {
        calls.push(['updatePipelineUI']);
        if (options.throwPipelineRestore) throw new Error('pipeline ui failed');
      }
    }
  };

  const windowObject = {
    document,
    location: {
      origin: 'https://example.test',
      pathname: '/effetune.html'
    },
    history: {
      replaceState(state, title, url) {
        historyReplacements.push({ state, title, url });
        if (options.throwReplaceState) throw new Error('replace failed');
      }
    },
    electronAPI: options.electronAPI ?? null,
    electronIntegration: options.electronIntegration ?? null
  };

  const navigator = {
    clipboard: options.clipboard
  };

  const globals = {
    document,
    window: windowObject,
    localStorage: storage,
    navigator,
    confirm: options.confirm ?? (() => true),
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout() {},
    console: {
      ...console,
      error(...args) {
        consoleMessages.push(['error', ...args]);
      },
      warn(...args) {
        consoleMessages.push(['warn', ...args]);
      }
    },
    btoa(text) {
      return Buffer.from(text, 'binary').toString('base64');
    },
    atob(text) {
      return Buffer.from(text, 'base64').toString('binary');
    }
  };

  const dbt = new DoubleBlindTest(uiManager);

  return {
    calls,
    consoleMessages,
    createdPlugins,
    dbt,
    document,
    errors,
    globals,
    historyReplacements,
    main,
    menuRefreshes,
    mobilePlayerView,
    player,
    runTimers() {
      while (timers.length) {
        timers.shift().fn();
      }
    },
    storage,
    timers,
    uiManager,
    urlUpdates,
    windowObject
  };
}

async function withHarness(options, callback) {
  const harness = createHarness(options);
  return withGlobals(harness.globals, () => callback(harness));
}

test('Browser roundtrip preserves a running test and suspends hidden sample and vote shortcuts', async () => {
  await withHarness({ electronAPI: { browser: {} } }, async h => {
    const ui = h.uiManager;
    ui.doubleBlindTest = h.dbt;
    for (const method of ['getDoubleBlindTest', 'startDoubleBlindTest', 'isDoubleBlindActive',
      'showBrowserView', 'showEffectPipelineView', 'cancelPendingVisualizerOpen', 'updateViewSwitchButtons',
      'updateEffectPipelineVisibility', 'isEffectPipelineHidden', 'reportVisualizerFeedAllowed', 'hideLibraryView',
      'hideLibraryRecoveryShell']) {
      ui[method] = UIManager.prototype[method];
    }
    ui.browserButton = h.document.createElement('button');
    const stream = { getAudioTracks: () => [{ readyState: 'live' }] };
    ui.browserView = {
      input: { stream, selected: true, active: true, select() { return Promise.resolve(true); } },
      async show() {}, hide() {}
    };
    await ui.startDoubleBlindTest();
    h.dbt.els.countInput.value = '3';
    await h.dbt._startTest('ABX');
    h.dbt._vote('A');
    h.dbt._switchToLabel('X');
    const panel = h.dbt.container;
    const state = () => [h.dbt.testRunning, h.dbt.totalCount, h.dbt.correctCount,
      h.dbt.prefACount, h.dbt._aIsPhysicalA, h.dbt._xIsA, h.dbt._activeLabel];
    const before = state();
    assert.equal(await ui.showBrowserView(), true);
    ui.updateEffectPipelineVisibility();
    assert.equal(h.document.body.classList.contains('view-browser'), true);
    for (const key of ['a', 'b', 'x', '1', '2', '3', 'q', 'w']) {
      assert.equal(h.document.dispatch('keydown', { key, target: h.document.body }).event.prevented, 0);
    }
    assert.deepEqual(state(), before);
    assert.equal(ui.showEffectPipelineView(), true);
    assert.equal(h.dbt.container, panel);
    assert.equal(panel.parentNode, h.document.body);
    assert.deepEqual(state(), before);
    assert.equal(ui.browserView.input.stream, stream);
    assert.equal(ui.browserView.input.selected && ui.browserView.input.active, true);
    assert.equal(ui.browserView.input.stream.getAudioTracks()[0].readyState, 'live');
    // The menu path also returns to the existing panel without entering a fresh test.
    await ui.showBrowserView();
    assert.equal(await ui.startDoubleBlindTest(), true);
    assert.equal(h.document.body.classList.contains('view-browser'), false);
    assert.equal(h.dbt.container, panel);
    assert.deepEqual(state(), before);
    assert.equal(h.document.dispatch('keydown', { key: 'b', target: h.document.body }).event.prevented, 1);
    assert.equal(h.dbt._activeLabel, 'B');
    h.document.dispatch('keydown', { key: 'q', target: h.document.body });
    assert.equal(h.dbt.totalCount, 2);
    assert.equal(ui.urlReflectionEnabled, false);
    assert.equal(h.main.children.length, 0);
    const shared = encodePipelineState(h.dbt._buildSharePayload());
    await ui.showBrowserView();
    assert.equal(await ui.startDoubleBlindTest(shared), false, 'shared tests cannot replace an active test');
    assert.equal(h.document.body.classList.contains('view-browser'), true);
    await h.dbt.exit();
    assert.equal(await ui.startDoubleBlindTest('invalid!'), false);
    await ui.showBrowserView();
    assert.equal(await ui.startDoubleBlindTest(shared), true);
    assert.equal(h.dbt.restoredFromURI, true);
    assert.equal(h.document.body.classList.contains('view-browser'), false);
    await h.dbt.exit();
  });
});

test('validates pipeline availability and manages entry/exit gating', async () => {
  await withHarness({}, async h => {
    assert.equal(DoubleBlindTest.abValid(null), false);
    assert.equal(DoubleBlindTest.abValid({ pipelineA: [], pipelineB: [] }), true);
    assert.equal(DoubleBlindTest.abValid({ pipelineA: [1], pipelineB: null }), false);
    assert.equal(DoubleBlindTest.abValid(h.uiManager.audioManager), true);
    assert.equal(h.dbt.isActive(), false);

    h.dbt.enterFresh();
    await flushMicrotasks();
    assert.equal(h.dbt.els.configError.getAttribute('role'), 'alert');

    assert.equal(h.dbt.isActive(), true);
    assert.equal(h.uiManager.urlReflectionEnabled, false);
    assert.equal(h.historyReplacements[0].url, 'https://example.test/effetune.html');
    assert.equal(h.main.style.display, 'none');
    assert.deepEqual(h.calls.filter(call => call[0] === 'updateEffectPipelineVisibility'), [
      ['updateEffectPipelineVisibility', true, 'none']
    ]);
    assert.equal(h.document.body.style.minWidth, '640px');
    assert.equal(h.document.listenerCount('keydown'), 1);
    assert.equal(h.menuRefreshes.length, 1);

    h.dbt.enterFresh();
    assert.equal(h.document.listenerCount('keydown'), 1);

    await h.dbt.exit();
    assert.equal(h.dbt.isActive(), false);
    assert.equal(h.document.listenerCount('keydown'), 0);
    assert.equal(h.uiManager.urlReflectionEnabled, true);
    assert.equal(h.urlUpdates.length, 1);
    assert.equal(h.main.style.display, '');
    assert.deepEqual(h.calls.filter(call => call[0] === 'updateEffectPipelineVisibility').at(-1),
      ['updateEffectPipelineVisibility', false, '']);
    assert.equal(h.main.children.length, 2);
    assert.equal(h.document.body.style.minWidth, '');
    assert.deepEqual(h.calls.filter(call => call[0] === 'setCurrentPipeline').at(-1), ['setCurrentPipeline', 'B', true]);
    assert.equal(h.calls.some(call => call[0] === 'fadeInOutput'), false);

    await h.dbt.exit();
    assert.equal(h.menuRefreshes.length, 2);
  });
});

test('the Android host opens the blind test and restores shared pipelines', async () => {
  await withHarness({}, async h => {
    h.windowObject.location.origin = 'https://appassets.androidplatform.net';
    h.windowObject.effetuneAndroid = { postMessage() {} };
    const share = encodePipelineState({ pA: [], pB: [] });

    assert.equal(DoubleBlindTest.abValid(h.uiManager.audioManager), true);
    h.dbt.enterFresh();
    assert.equal(h.dbt.isActive(), true);
    await h.dbt.exit();
    assert.equal(h.dbt.restoreFromShare(share), true);
    assert.equal(h.dbt.isActive(), true);
  });
});

test('waits for primary pipeline teardown before completing DBT exit and finish', async () => {
  for (const mode of ['exit', 'finish']) {
    let resolveTeardown;
    const disableParallelPromise = new Promise(resolve => { resolveTeardown = resolve; });
    await withHarness({ disableParallelPromise }, async h => {
      h.dbt.enterFresh();
      await flushMicrotasks();
      let completion;
      if (mode === 'exit') {
        completion = h.dbt.exit();
        await flushMicrotasks();
        assert.equal(h.main.style.display, 'none');
      } else {
        h.dbt.localName = 'Finished';
        h.dbt.totalCount = 1;
        completion = h.dbt._finishTest();
        await flushMicrotasks();
        assert.equal(h.dbt.els.result.classList.contains('hidden'), false);
      }

      resolveTeardown(true);
      await completion;
      if (mode === 'exit') {
        assert.equal(h.main.style.display, '');
      } else {
        assert.equal(h.dbt.els.result.classList.contains('hidden'), false);
      }
    });
  }
});

test('gating fallbacks and panel insertion keep the panel usable', async () => {
  await withHarness({ includeMain: false, throwReplaceState: true, throwUpdateURL: true, omitRefreshMenu: true }, async h => {
    h.dbt._applyGating(true);
    assert.equal(h.uiManager.urlReflectionEnabled, false);
    h.dbt._applyGating(false);
    assert.equal(h.uiManager.urlReflectionEnabled, true);
    h.dbt._refreshNativeMenu();
  });

  await withHarness({ includePlayer: false, mainWidth: 0 }, async h => {
    h.dbt._buildPanel();
    assert.equal(h.dbt.container.parentNode, h.document.body);
    assert.equal(h.document.body.children.indexOf(h.dbt.container), 0);
    h.dbt._removePanel();
    h.dbt._removePanel();
    h.dbt._detachPipelineUI();
    assert.equal(h.document.body.style.minWidth, '');
    h.dbt._reattachPipelineUI();
  });

  await withHarness({ mainWidth: 640 }, async h => {
    h.document.body.classList.add('layout-mobile');
    h.dbt._detachPipelineUI();
    assert.equal(h.document.body.style.minWidth, '');
    assert.equal(h.main.style.display, 'none');
    h.dbt._reattachPipelineUI();
    assert.equal(h.main.style.display, '');
  });

  await withHarness({ includePlayer: false, includeMain: false }, async h => {
    h.dbt._buildPanel();
    assert.equal(h.dbt.container.parentNode, h.document.body);
  });
});

test('mobile panel insertion keeps DBT shared by Player and Effects tabs', async () => {
  await withHarness({ includeMobilePlayerView: true, playerInMobileView: true }, async h => {
    h.document.body.classList.add('layout-mobile');
    h.document.body.classList.add('view-player');

    h.dbt.enterFresh();
    await flushMicrotasks();

    assert.equal(h.player.parentNode, h.mobilePlayerView);
    assert.equal(h.dbt.container.parentNode, h.document.body);
    assert.equal(h.mobilePlayerView.children.includes(h.dbt.container), false);
    assert.equal(h.main.children.includes(h.dbt.container), false);
    assert.equal(
      h.document.body.children[h.document.body.children.indexOf(h.main) - 1],
      h.dbt.container
    );

    h.document.body.classList.remove('view-player');
    h.document.body.classList.add('view-effects');
    assert.equal(h.dbt.container.parentNode, h.document.body);
    assert.equal(h.mobilePlayerView.children.includes(h.dbt.container), false);
    assert.equal(h.main.children.includes(h.dbt.container), false);

    await h.dbt.exit();
    h.dbt.enterFresh();
    await flushMicrotasks();

    assert.equal(h.dbt.container.parentNode, h.document.body);
    assert.equal(h.mobilePlayerView.children.includes(h.dbt.container), false);
    assert.equal(h.main.children.includes(h.dbt.container), false);
    assert.equal(
      h.document.body.children[h.document.body.children.indexOf(h.main) - 1],
      h.dbt.container
    );
  });
});

test('builds the panel and runs every event listener path', async () => {
  await withHarness({
    storage: {
      effetune_dbt_tests: JSON.stringify({
        Existing: {
          v: 1,
          tc: 7,
          pA: [{ nm: 'SavedA', en: true, gain: 4 }],
          pB: [{ nm: 'SavedB', en: false, gain: 5 }]
        }
      })
    },
    electronAPI: {
      async writeClipboardText(text) {
        this.text = text;
        return true;
      }
    }
  }, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    const e = h.dbt.els;

    e.testNameInput.value = ' Listener test ';
    await e.testNameInput.dispatch('input');
    assert.equal(h.dbt.testName, ' Listener test ');
    assert.equal(e.testNameClear.classList.contains('visible'), true);

    await e.testNameInput.dispatch('keydown', { key: 'Escape' });
    assert.equal(h.dbt.testName, '');
    await e.testNameInput.dispatch('keydown', { key: 'Tab' });

    e.testNameInput.value = 'To clear';
    await e.testNameClear.dispatch('click');
    assert.equal(e.testNameInput.focused, true);

    e.testNameInput.value = '';
    await e.testSaveBtn.dispatch('click');
    e.testNameInput.value = 'Saved via click';
    e.countInput.value = '9';
    await e.testSaveBtn.dispatch('click');
    await flushMicrotasks();
    h.runTimers();
    assert.match(h.storage.getItem('effetune_dbt_tests'), /Saved via click/);

    e.testNameInput.value = 'Existing';
    await e.testDeleteBtn.dispatch('click');
    await flushMicrotasks();
    h.runTimers();
    assert.doesNotMatch(h.storage.getItem('effetune_dbt_tests'), /"Existing"/);

    e.testNameInput.value = 'Missing';
    await e.testDeleteBtn.dispatch('click');

    const tests = JSON.parse(h.storage.getItem('effetune_dbt_tests'));
    tests.Recall = { v: 1, tc: 3, pA: [{ nm: 'RecallA', en: true }], pB: [{ nm: 'RecallB', en: true }] };
    h.storage.setItem('effetune_dbt_tests', JSON.stringify(tests));
    e.testNameInput.value = 'Recall';
    await e.testNameInput.dispatch('change');
    await flushMicrotasks();
    assert.equal(h.dbt.testName, 'Recall');
    assert.equal(h.uiManager.audioManager.pipelineA[0].name, 'RecallA');

    e.testNameInput.value = 'Not found';
    await e.testNameInput.dispatch('change');
    await e.nameInput.dispatch('input');
    e.nameInput.value = 'Listener';
    await e.nameInput.dispatch('input');
    assert.equal(h.dbt.localName, 'Listener');

    e.countInput.value = '11';
    await e.countInput.dispatch('input');
    assert.equal(e.countRange.value, '11');
    e.countRange.value = '12';
    await e.countRange.dispatch('input');
    assert.equal(e.countInput.value, '12');

    await e.configShareBtn.dispatch('click');
    await flushMicrotasks();
    h.runTimers();
    assert.match(h.windowObject.electronAPI.text, /^https:\/\/effetune\.frieve\.com\/effetune\.html\?dbt=/);

    await e.startAbx.dispatch('click');
    await flushMicrotasks();
    assert.equal(h.dbt.testRunning, true);
    await e.switchA.dispatch('click');
    await e.switchB.dispatch('click');
    await e.switchX.dispatch('click');
    h.runTimers();
    await e.voteA.dispatch('click');
    await e.voteB.dispatch('click');

    await e.startAbpref.dispatch('click');
    assert.equal(h.dbt.testType, 'ABPREF');

    await e.close.dispatch('click');
    assert.equal(h.dbt.isActive(), false);
  });
});

test('shows configuration states and localizes both ABX and preference text', async () => {
  await withHarness({ pipelineB: null }, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    assert.equal(h.dbt.els.startAbx.disabled, true);
    assert.equal(h.dbt.els.bWarning.classList.contains('hidden'), false);
    assert.equal(h.dbt.els.configShareBtn.disabled, true);

    h.dbt.els = {};
    h.dbt._showConfigScreen();
    h.dbt._applyConfigToInputs();
    h.dbt._updateTestNameClear();
    h.dbt._updateStartAvailability();
    h.dbt.container = {};
    h.dbt.updateTexts();
    h.dbt.container = null;
    h.dbt.updateTexts();
  });

  await withHarness({}, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt.testName = 'Named';
    h.dbt._applyConfigToInputs();
    assert.equal(h.dbt.els.countRange.value, 20);
    h.dbt.testCount = 100;
    h.dbt._applyConfigToInputs();
    assert.equal(h.dbt.els.countRange.value, 20);

    h.dbt.updateTexts();
    assert.equal(h.dbt.els.voteA.textContent, 'dbt.voteXisA');
    h.dbt.testType = 'ABPREF';
    h.dbt.updateTexts();
    assert.equal(h.dbt.els.voteA.textContent, 'dbt.preferA');
    h.dbt.audioManager.audioContext = null;
    h.dbt._updateSampleRateText();
    assert.equal(h.dbt.els.sampleRate.textContent, '');
  });
});

test('stores, loads, deletes, and recovers saved test definitions', async () => {
  await withHarness({}, async h => {
    assert.deepEqual(await h.dbt._getTests(), {});
    h.storage.setItem('effetune_dbt_tests', '{bad json');
    assert.deepEqual(await h.dbt._getTests(), {});

    h.dbt._buildPanel();
    await h.dbt._loadTestList();
    await h.dbt._loadTestList('Preserve me');
    assert.equal(h.dbt.els.testNameInput.value, 'Preserve me');

    h.dbt.els.countInput.value = '0';
    await h.dbt._saveTest('Fallback Count');
    await flushMicrotasks();
    h.runTimers();
    assert.equal(JSON.parse(h.storage.getItem('effetune_dbt_tests'))['Fallback Count'].tc, 20);

    await h.dbt._deleteTest('Missing');
    await h.dbt._deleteTest('Fallback Count');
    await flushMicrotasks();
    h.runTimers();
    assert.deepEqual(JSON.parse(h.storage.getItem('effetune_dbt_tests')), {});

    h.dbt._persistTests = async () => {
      throw new Error('persist failed');
    };
    await h.dbt._saveTest('Bad Save');
    h.storage.setItem('effetune_dbt_tests', JSON.stringify({ 'Bad Delete': { tc: 1 } }));
    await h.dbt._deleteTest('Bad Delete');
    h.runTimers();
    assert.equal(h.errors.some(error => error.message === 'dbt.testDeleteFailed'), true);
  });

  const electronFiles = new Map();
  const electronAPI = {
    async getPath(name) {
      assert.equal(name, 'userData');
      return 'C:/user-data';
    },
    async joinPaths(...parts) {
      return parts.join('/');
    },
    async fileExists(path) {
      return electronFiles.has(path);
    },
    async readFile(path) {
      return electronFiles.get(path);
    },
    async saveFile(path, content) {
      electronFiles.set(path, { success: true, content });
    }
  };

  await withHarness({ electronAPI, electronIntegration: { isElectron: true } }, async h => {
    assert.deepEqual(await h.dbt._getTests(), {});
    await h.dbt._persistTests({ Electron: { tc: 5 } });
    assert.deepEqual(await h.dbt._getTests(), { Electron: { tc: 5 } });
    electronFiles.set('C:/user-data/effetune_dbt_tests.json', { success: false, error: 'read failed' });
    assert.deepEqual(await h.dbt._getTests(), {});
  });
});

test('a failed saved test recall leaves both pipelines and settings in place', async () => {
  await withHarness({
    nullCreatePluginNames: new Set(['NullB']),
    throwCreatePluginNames: new Set(['ThrowA']),
    storage: {
      effetune_dbt_tests: JSON.stringify({
        Broken: { v: 1, tc: 8, pA: [{ nm: 'ThrowA' }], pB: [] },
        Partial: { v: 1, tc: 6, fAB: false, pA: [{ nm: 'GoodA' }], pB: [{ nm: 'GoodB' }, { nm: 'NullB' }] },
        Malformed: { v: 2, tc: 2, pA: [null], pB: [] }
      })
    }
  }, async h => {
    h.dbt.enterFresh();
    const { audioManager, expandedPlugins, pluginManager } = h.uiManager;
    const { pipelineA, pipelineB } = audioManager;
    for (const plugin of [...pipelineA, ...pipelineB]) expandedPlugins.add(plugin);
    const create = pluginManager.createPlugin;
    const cleaned = [];
    pluginManager.createPlugin = name => {
      const plugin = create(name);
      if (plugin) plugin.cleanup = () => cleaned.push(name);
      return plugin;
    };

    await h.dbt._loadTest('Broken');
    await h.dbt._loadTest('Malformed');
    h.dbt.els.testNameInput.value = 'Partial';
    await h.dbt.els.testNameInput.dispatch('change');
    assert.equal(audioManager.pipelineA, pipelineA);
    assert.equal(audioManager.pipelineB, pipelineB);
    assert.equal(audioManager.currentPipeline, 'B');
    assert.equal(h.dbt.testCount, 20);
    assert.equal(h.dbt.fixAB, true);
    assert.equal(h.dbt.testName, '');
    assert.equal(h.dbt.els.testNameInput.value, '');
    assert.deepEqual(expandedPlugins, new Set([...pipelineA, ...pipelineB]));
    assert.deepEqual(cleaned, ['GoodA', 'GoodB']);
    assert.equal(h.errors.filter(error => error.isError && error.message === 'error.failedToLoadPreset').length, 3);
  });
});

test('host DBT rejection preserves the prior test and reports both recall and share failures', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    h.dbt.testName = 'Previous';
    const saved = { v: 1, tc: 8, pA: [{ nm: 'RestoredA' }], pB: [{ nm: 'RestoredB' }] };
    await h.dbt._persistTests({ Rejected: saved });
    const { audioManager } = h.uiManager;
    const { pipelineA, pipelineB } = audioManager;
    let rejectRestoration;
    let entered;
    const enteredRestoration = new Promise(resolve => { entered = resolve; });
    audioManager.restoreBlindTestPipelines = () => new Promise((_resolve, reject) => {
      rejectRestoration = reject;
      entered();
    });

    h.dbt.els.testNameInput.value = 'Rejected';
    await h.dbt.els.testNameInput.dispatch('input');
    assert.equal(h.dbt.testName, 'Previous');
    const load = h.dbt.els.testNameInput.dispatch('change');
    await enteredRestoration;
    assert.equal(h.dbt.testName, 'Previous');
    assert.equal(h.dbt.els.config.inert, true);
    assert.equal(h.errors.length, 0);
    rejectRestoration(new Error('Host rejected the restore'));
    await load;
    assert.equal(h.dbt.testName, 'Previous');
    assert.equal(h.dbt.els.testNameInput.value, 'Previous');
    assert.equal(h.dbt.els.config.inert, false);
    assert.equal(audioManager.pipelineA, pipelineA);
    assert.equal(audioManager.pipelineB, pipelineB);
    assert.equal(h.errors.at(-1).message, 'error.failedToLoadPreset');

    h.dbt.active = false;
    audioManager.restoreBlindTestPipelines = async () => { throw new Error('Host rejected the share'); };
    assert.equal(await h.dbt.restoreFromShare(encodePipelineState(saved)), false);
    assert.equal(h.dbt.active, false);
    assert.equal(h.dbt.restoredFromURI, false);
    assert.equal(h.errors.length, 2);
    assert.ok(h.errors.every(error => error.isError && error.message === 'error.failedToLoadPreset'));
  });
});

test('saved tests distinguish an intentional empty Pipeline B from an absent Pipeline B', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    await h.dbt._persistTests({
      Legacy: { v: 1, tc: 4, pA: [{ nm: 'GoodA', en: false, ch: 'Right', gain: 7 }], pB: [] }
    });
    await h.dbt._loadTest('Legacy');
    const { audioManager } = h.uiManager;
    assert.equal(audioManager.pipelineA[0].enabled, false);
    assert.equal(audioManager.pipelineA[0].channel, 'R');
    assert.equal(audioManager.pipelineB, null);
    assert.equal(h.dbt.els.startAbx.disabled, true);
    await h.dbt._saveTest('Absent');

    audioManager.pipelineB = [];
    await h.dbt._saveTest('Empty');
    await h.dbt._loadTest('Absent');
    assert.equal(audioManager.pipelineB, null);
    assert.equal(h.dbt.els.startAbx.disabled, true);

    await h.dbt._loadTest('Empty');
    assert.deepEqual(audioManager.pipelineB, []);
    assert.equal(h.dbt.els.startAbx.disabled, false);
  });
});

test('restores shared payloads and rejects malformed or empty shares', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    assert.equal(h.dbt.restoreFromShare('AAAA'), false);
  });

  await withHarness({}, async h => {
    assert.equal(h.dbt.restoreFromShare('not-url-safe!'), false);
    assert.equal(h.dbt.restoreFromShare(encodePipelineState({ pA: [] })), false);
  });

  await withHarness({ nullCreatePluginNames: new Set(['Missing']) }, async h => {
    const encoded = encodePipelineState({ pA: [{ nm: 'Missing', en: true }], pB: [{ nm: 'Missing', en: true }] });
    assert.equal(h.dbt.restoreFromShare(encoded), false);
  });

  await withHarness({ throwCreatePluginNames: new Set(['Broken']) }, async h => {
    const encoded = encodePipelineState({ pA: [{ nm: 'Broken', en: true }], pB: [{ nm: 'Good', en: true }] });
    assert.equal(h.dbt.restoreFromShare(encoded), false);
  });

  await withHarness({}, async h => {
    h.dbt._loadTestList = () => Promise.resolve();
    const encoded = encodePipelineState({ pA: [{ nm: 'ShareA', en: true }], pB: [] });
    assert.equal(h.dbt.restoreFromShare(encoded), true);
    assert.deepEqual(h.uiManager.audioManager.pipelineB, []);
  });

  await withHarness({}, async h => {
    h.dbt._loadTestList = () => Promise.reject(new Error('list failed'));
    const encoded = encodePipelineState({
      pA: [{ nm: 'ShareA', en: true, ib: 1, ob: 2, ch: 'All', gain: 3 }],
      pB: [{ nm: 'ShareB', en: false, ch: '3', gain: 4 }],
      tT: 'ABPREF',
      tn: 'Completed share',
      tc: '2',
      n: 'Alice',
      cC: 1,
      tC: 2,
      pa: 2,
      ts: 123000
    });
    assert.equal(h.dbt.restoreFromShare(encoded), true);
    await flushMicrotasks();
    assert.equal(h.dbt.restoredFromURI, true);
    assert.equal(h.dbt.els.shareBtn.classList.contains('hidden'), true);
    assert.equal(h.uiManager.audioManager.pipelineA[0].channel, 'A');
    assert.equal(h.uiManager.audioManager.pipelineB[0].channel, '3');
  });
});

for (const source of ['saved', 'shared']) {
  test(`repeated ${source} test replacement releases the previous plugins`, async () => {
    await withHarness({}, async h => {
      const listeners = new Set();
      const observers = new Set();
      h.windowObject.workletNode = { port: {
        addEventListener(_type, callback) { listeners.add(callback); },
        removeEventListener(_type, callback) { listeners.delete(callback); },
        postMessage() {}
      } };
      const context = vm.createContext({
        window: h.windowObject, document: h.document, console, setTimeout, clearTimeout,
        MutationObserver: class {
          observe() { observers.add(this); }
          disconnect() { observers.delete(this); }
        }
      });
      vm.runInContext(readFileSync(new URL('../../plugins/plugin-base.js', import.meta.url), 'utf8') + '\n' +
        'globalThis.TestPlugin = class extends PluginBase { constructor() { super("Lifetime", "Lifetime"); } getParameters() { return {}; } updateParameters() {} };', context);
      const pluginManager = new PluginManager();
      pluginManager.pluginClasses.Lifetime = context.TestPlugin;
      h.dbt.pluginManager = pluginManager;
      const audioManager = h.uiManager.audioManager;
      audioManager.pipelineA = [pluginManager.createPlugin('Lifetime')];
      audioManager.pipelineB = [pluginManager.createPlugin('Lifetime')];
      for (const plugin of [...audioManager.pipelineA, ...audioManager.pipelineB]) h.uiManager.expandedPlugins.add(plugin);
      const state = { pA: [{ nm: 'Lifetime', en: true }], pB: [{ nm: 'Lifetime', en: true }], tc: 20 };
      await h.dbt._persistTests({ saved: state });
      h.dbt.enterFresh();
      for (let count = 0; count < 5; count++) {
        if (source === 'saved') await h.dbt._loadTest('saved');
        else {
          await h.dbt.exit();
          assert.equal(h.dbt.restoreFromShare(encodePipelineState(state)), true);
        }
        assert.equal(listeners.size, 2);
        assert.equal(observers.size, 0);
        assert.deepEqual(h.uiManager.expandedPlugins, new Set([...audioManager.pipelineA, ...audioManager.pipelineB]));
      }
      await h.dbt.exit();
    });
  });
}

for (const type of ['ABX', 'ABPREF']) {
  for (const fixAB of [true, false]) {
    test(`${type} routes and scores trials with fixed A/B ${fixAB ? 'on' : 'off'}`, async t => {
      let randomValue = 0.75;
      t.mock.method(Math, 'random', () => randomValue);
      await withHarness({}, async h => {
        h.dbt.enterFresh();
        const e = h.dbt.els;
        assert.equal(e.fixABInput.checked, true);
        assert.equal(e.fixABLabel.textContent, 'dbt.fixAB');
        e.fixABInput.checked = fixAB;
        await e.fixABInput.dispatch('change');
        e.countInput.value = '2';
        await h.dbt._startTest(type);

        const fixed = type === 'ABX' && fixAB;
        const labels = type === 'ABX' ? ['A', 'B', 'X'] : ['A', 'B'];
        for (const label of labels) h.dbt._switchToLabel(label);
        const firstRoutes = fixed ? ['A', 'B', 'B'] : ['B', 'A', 'A'];
        assert.deepEqual(
          h.calls.filter(call => call[0] === 'setBlindSelection').map(call => call[1]),
          firstRoutes.slice(0, labels.length)
        );

        randomValue = 0.25;
        h.dbt._vote('B');
        h.calls.length = 0;
        for (const label of labels) h.dbt._switchToLabel(label);
        assert.deepEqual(
          h.calls.filter(call => call[0] === 'setBlindSelection').map(call => call[1]),
          ['A', 'B', 'A'].slice(0, labels.length)
        );
        h.dbt._vote('A');
        assert.equal(h.dbt.totalCount, 2);
        assert.equal(type === 'ABX' ? h.dbt.correctCount : h.dbt.prefACount, 2);
        assert.equal(h.dbt.testRunning, false);
      });
    });
  }
}

test('preserves fixed A/B in saved and shared tests and defaults older tests to on', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    for (const fixAB of [false, true]) {
      h.dbt.els.fixABInput.checked = fixAB;
      await h.dbt.els.fixABInput.dispatch('change');
      await h.dbt._saveTest('Fixed A/B');
      const saved = (await h.dbt._getTests())['Fixed A/B'];
      assert.equal(saved.fAB, fixAB);
      const payload = h.dbt._buildSharePayload();
      assert.equal(payload.fAB, fixAB);

      h.dbt.fixAB = !fixAB;
      await h.dbt._loadTest('Fixed A/B');
      assert.equal(h.dbt.fixAB, fixAB);
      assert.equal(h.dbt.els.fixABInput.checked, fixAB);

      await h.dbt.exit();
      assert.equal(h.dbt.restoreFromShare(encodePipelineState(payload)), true);
      assert.equal(h.dbt.fixAB, fixAB);
      assert.equal(h.dbt.els.fixABInput.checked, fixAB);
    }

    const legacy = h.dbt._buildSharePayload();
    delete legacy.fAB;
    await h.dbt._persistTests({ Legacy: legacy });
    h.dbt.fixAB = false;
    await h.dbt._loadTest('Legacy');
    assert.equal(h.dbt.fixAB, true);
    assert.equal(h.dbt.els.fixABInput.checked, true);
    await h.dbt.exit();
    assert.equal(h.dbt.restoreFromShare(encodePipelineState(legacy)), true);
    assert.equal(h.dbt.fixAB, true);
    assert.equal(h.dbt.els.fixABInput.checked, true);
  });
});

test('starts tests, randomizes trials, switches labels, and handles keyboard shortcuts', async () => {
  await withHarness({ rejectEnableParallel: true, throwFadeOut: true, throwFadeIn: true }, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();

    h.dbt.audioManager.pipelineB = null;
    h.dbt._startTest('ABX');
    assert.equal(h.dbt.testRunning, false);
    h.dbt.audioManager.pipelineB = [createPlugin('Beta')];

    h.dbt.els.countInput.value = '0';
    h.dbt._startTest('ABX');
    assert.equal(h.dbt.els.configError.classList.contains('hidden'), false);

    h.dbt.els.countInput.value = '2';
    const originalRandom = Math.random;
    Math.random = () => 0.25;
    try {
      await h.dbt._startTest('ABX');
      assert.equal(h.dbt.testRunning, false);
      assert.equal(h.dbt.els.configError.textContent, 'dbt.error.parallelStartFailed');
      assert.equal(h.dbt.els.configError.classList.contains('hidden'), false);
      h.dbt.audioManager.enableParallelPipelines = label => {
        h.calls.push(['enableParallelPipelines', label]);
        return Promise.resolve(true);
      };
      await h.dbt._startTest('ABX');
      assert.equal(h.dbt.testRunning, true);
      assert.equal(h.dbt.els.configError.textContent, '');
      assert.equal(h.dbt.els.configError.classList.contains('hidden'), true);
      assert.equal(h.dbt._aIsPhysicalA, true);
      assert.equal(h.dbt._xIsA, true);
    } finally {
      Math.random = originalRandom;
    }

    const input = h.document.createElement('input');
    h.dbt._onKeyDown({ key: 'a', target: input, preventDefault() { this.prevented = true; } });
    h.dbt._onKeyDown({ key: 'a', ctrlKey: true });
    h.dbt._onKeyDown({ key: 'a', metaKey: true });
    h.dbt._onKeyDown({ key: 'a', altKey: true });
    h.dbt._onKeyDown({ key: 'a', repeat: true });
    h.dbt._onKeyDown({ key: 'z', target: h.document.body });

    const q = createEvent(h.document.body, { key: 'q' });
    h.dbt._onKeyDown(q);
    assert.equal(q.prevented, 1);

    h.dbt.testRunning = true;
    const w = createEvent(h.document.body, { key: 'W' });
    h.dbt._onKeyDown(w);
    assert.equal(w.prevented, 1);

    h.dbt.testRunning = true;
    const one = createEvent(h.document.body, { key: '1' });
    h.dbt._onKeyDown(one);
    assert.equal(one.prevented, 1);
    const two = createEvent(h.document.body, { key: '2' });
    h.dbt._onKeyDown(two);
    const three = createEvent(h.document.body, { key: '3' });
    h.dbt._onKeyDown(three);
    h.runTimers();

    h.dbt.testType = 'ABPREF';
    const x = createEvent(h.document.body, { key: 'X' });
    h.dbt._onKeyDown(x);
    assert.equal(x.prevented, 0);
    h.dbt._switchToLabel('X');

    h.dbt.testRunning = false;
    h.dbt._switchToLabel('A');
    h.dbt._onKeyDown(createEvent(h.document.body, { key: 'A' }));
  });

  await withHarness({}, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt.els.countInput.value = '1';
    const values = [0.75, 0.75];
    const originalRandom = Math.random;
    Math.random = () => values.shift() ?? 0.75;
    try {
      await h.dbt._startTest('ABPREF');
      assert.equal(h.dbt._aIsPhysicalA, false);
      assert.equal(h.dbt._xIsA, false);
      assert.equal(h.dbt.els.switchX.style.display, 'none');
    } finally {
      Math.random = originalRandom;
    }
  });
});

test('blind switches complete only the fade token owned by the latest switch', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt.els.countInput.value = '2';
    await h.dbt._startTest('ABX');
    h.runTimers();
    h.calls.length = 0;

    h.dbt._switchToLabel('A');
    const completedToken = h.uiManager.audioManager._outputFadeToken;
    h.runTimers();
    assert.deepEqual(
      h.calls.filter(call => call[0] === 'fadeInOutputForToken'),
      [['fadeInOutputForToken', completedToken, 0.04]]
    );
    assert.equal(h.calls.filter(call => call[0] === 'fadeInOutput').length, 1);

    h.calls.length = 0;
    h.dbt._switchToLabel('A');
    const staleToken = h.uiManager.audioManager._outputFadeToken;
    h.dbt._switchToLabel('B');
    const latestToken = h.uiManager.audioManager._outputFadeToken;
    assert.ok(latestToken > staleToken);
    h.runTimers();
    assert.deepEqual(
      h.calls.filter(call => call[0] === 'fadeInOutputForToken'),
      [['fadeInOutputForToken', latestToken, 0.04]]
    );
    assert.equal(h.calls.filter(call => call[0] === 'fadeInOutput').length, 1);
  });
});

test('DBT teardown restores an interrupted switch only while it owns the fade', async () => {
  for (const externalFade of [false,true]) {
    let resolveTeardown;
    const disableParallelPromise = new Promise(resolve => { resolveTeardown = resolve; });
    await withHarness({disableParallelPromise}, async h => {
      h.dbt.enterFresh();
      await flushMicrotasks();
      h.dbt.els.countInput.value = '1';
      await h.dbt._startTest('ABX');
      h.dbt._switchToLabel('X');
      const fadeToken = h.uiManager.audioManager._outputFadeToken;
      const closing = h.dbt.exit();

      h.runTimers();
      assert.equal(h.calls.some(call => call[0] === 'fadeInOutput'), false);
      if (externalFade) h.uiManager.audioManager.fadeOutOutput(0);
      resolveTeardown(true);
      await closing;

      assert.deepEqual(h.calls.filter(call => call[0] === 'fadeInOutputForToken'),
        [['fadeInOutputForToken',fadeToken,0.05]]);
      assert.equal(h.calls.some(call => call[0] === 'fadeInOutput'), !externalFade);
    });
  }
});

test('clears the switch highlight when an answer advances to the next trial', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt.els.countInput.value = '2';
    await h.dbt._startTest('ABX');

    h.dbt._switchToLabel('A');
    assert.equal(h.dbt.els.switchA.classList.contains('active'), true);

    h.dbt._vote('A');
    assert.equal(h.dbt.totalCount, 1);
    assert.equal(h.dbt._activeLabel, null);
    assert.equal(h.dbt.els.switchA.classList.contains('active'), false);
    assert.equal(h.dbt.els.switchB.classList.contains('active'), false);
    assert.equal(h.dbt.els.switchX.classList.contains('active'), false);
  });
});

test('waits for parallel readiness and ignores stale completion after close or finish', async () => {
  for (const stopMode of ['close', 'finish']) {
    let resolveParallel;
    const parallelPromise = new Promise(resolve => { resolveParallel = resolve; });
    await withHarness({ enableParallelPromise: parallelPromise }, async h => {
      h.dbt.enterFresh();
      await flushMicrotasks();
      h.dbt.els.countInput.value = '1';
      let trials = 0;
      h.dbt._nextTrial = () => { trials++; };

      const starting = h.dbt._startTest('ABX');
      await flushMicrotasks();
      assert.equal(h.dbt.els.config.classList.contains('hidden'), false);
      assert.equal(h.dbt.els.test.classList.contains('hidden'), true);
      assert.equal(h.dbt.els.startAbx.disabled, true);
      assert.equal(h.dbt.els.startAbpref.disabled, true);
      assert.equal(trials, 0);
      assert.equal(h.dbt.testRunning, true);
      h.dbt._vote('A');
      h.dbt._switchToLabel('A');
      assert.equal(trials, 0);
      if (stopMode === 'close') {
        h.dbt.exit();
      } else {
        h.dbt._finishTest();
      }
      resolveParallel(true);
      await starting;

      assert.equal(trials, 0);
      assert.equal(h.dbt.testRunning, false);
    });
  }

  await withHarness({ enableParallelResult: false }, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt.els.countInput.value = '1';
    let trials = 0;
    h.dbt._nextTrial = () => { trials++; };
    await h.dbt._startTest('ABX');
    assert.equal(trials, 0);
    assert.equal(h.dbt.testRunning, false);
    assert.equal(h.dbt.els.configError.textContent, 'dbt.error.parallelStartFailed');
    assert.equal(h.dbt.els.configError.classList.contains('hidden'), false);
  });
});

test('parallel invalidation aborts active trials and rejects further votes', async () => {
  for (const detail of [
    { reason: 'dspFailed', restorePrimaryDsp: true },
    { reason: 'audioReset', restorePrimaryDsp: false }
  ]) {
    await withHarness({}, async h => {
      h.dbt.enterFresh();
      await flushMicrotasks();
      h.dbt.els.countInput.value = '2';
      await h.dbt._startTest('ABX');
      h.dbt._switchToLabel('A');
      const switchSeq = h.dbt._switchSeq;
      const total = h.dbt.totalCount;

      h.dbt.audioManager.emit('parallelInvalidated', detail);
      assert.equal(h.dbt.testRunning, false);
      assert.equal(h.dbt._startPending, false);
      assert.ok(h.dbt._switchSeq > switchSeq);
      assert.equal(h.dbt.els.config.classList.contains('hidden'), false);
      assert.equal(h.dbt.els.test.classList.contains('hidden'), true);
      assert.equal(h.dbt.els.configError.textContent, 'dbt.error.parallelStartFailed');
      assert.equal(h.dbt.els.configError.classList.contains('hidden'), false);
      h.dbt._vote('A');
      assert.equal(h.dbt.totalCount, total);

      const teardown = h.calls.filter(call => call[0] === 'disableParallelPipelines').at(-1);
      assert.equal(teardown[1].restorePrimaryDsp, detail.restorePrimaryDsp);
      h.runTimers();
      await flushMicrotasks();
    });
  }
});

test('all locales include the parallel start failure message', () => {
  for (const locale of ['en', 'ja', 'ar', 'es', 'fr', 'hi', 'ko', 'pt', 'ru', 'zh']) {
    const source = readFileSync(new URL(`../../js/locales/${locale}.json5`, import.meta.url), 'utf8');
    assert.match(
      source,
      /^\s*"dbt\.error\.parallelStartFailed":\s*"[^"]+"/m,
      `${locale} is missing dbt.error.parallelStartFailed`
    );
  }
});

test('resolves physical labels, votes, finishes, and displays result variants', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt._aIsPhysicalA = true;
    h.dbt._xIsA = false;
    assert.equal(h.dbt._physicalFor('A'), 'A');
    assert.equal(h.dbt._physicalFor('B'), 'B');
    assert.equal(h.dbt._physicalFor('X'), 'B');
    h.dbt._aIsPhysicalA = false;
    h.dbt._xIsA = true;
    assert.equal(h.dbt._physicalFor('A'), 'B');
    assert.equal(h.dbt._physicalFor('B'), 'A');
    assert.equal(h.dbt._physicalFor('X'), 'B');

    h.dbt.testRunning = false;
    h.dbt._vote('A');
    assert.equal(h.dbt.totalCount, 0);

    h.dbt.testRunning = true;
    h.dbt.testCount = 3;
    h.dbt.testType = 'ABX';
    h.dbt._xIsA = true;
    h.dbt._vote('A');
    h.dbt.testRunning = true;
    h.dbt._xIsA = true;
    h.dbt._vote('B');
    assert.equal(h.dbt.correctCount, 1);

    h.dbt.testRunning = true;
    h.dbt.testType = 'ABPREF';
    h.dbt._aIsPhysicalA = true;
    h.dbt._vote('A');
    assert.equal(h.dbt.prefACount, 1);
    h.dbt.testRunning = true;
    h.dbt._aIsPhysicalA = true;
    h.dbt._vote('B');
    assert.equal(h.dbt.prefACount, 1);

    h.dbt.testRunning = true;
    h.dbt.testCount = h.dbt.totalCount;
    h.dbt.localName = '';
    h.dbt.startTime = 0;
    h.dbt.timeSpent = 45000;
    h.dbt._nextTrial();
    assert.equal(h.dbt.name, 'dbt.anonymous');
    assert.equal(h.dbt.testRunning, false);
  });

  await withHarness({ throwDisableParallel: true, throwFadeIn: true }, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt.testRunning = true;
    h.dbt.testType = 'ABX';
    h.dbt.testName = '';
    h.dbt.name = 'No total';
    h.dbt.localName = 'No total';
    h.dbt.totalCount = 0;
    h.dbt.correctCount = 0;
    h.dbt.startTime = Date.now() - 1000;
    h.dbt._finishTest();
    assert.match(h.dbt.els.resultTitle.textContent, /No total/);
  });
});

test('renders ABX and preference result significance states', async () => {
  await withHarness({}, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();

    h.dbt.testType = 'ABX';
    h.dbt.testName = 'ABX named';
    h.dbt.name = 'Bob';
    h.dbt.totalCount = 10;
    h.dbt.correctCount = 10;
    h.dbt.timeSpent = 61000;
    h.dbt.restoredFromURI = false;
    h.dbt._displayResult();
    assert.match(h.dbt.els.resultConclusion.textContent, /abxSignificant/);
    assert.equal(h.dbt.els.resultTestName.classList.contains('hidden'), false);

    h.dbt.testName = '';
    h.dbt.correctCount = 5;
    h.dbt._displayResult();
    assert.match(h.dbt.els.resultConclusion.textContent, /abxNotSignificant/);
    assert.equal(h.dbt.els.resultTestName.classList.contains('hidden'), true);

    h.dbt.testType = 'ABPREF';
    h.dbt.testName = 'Preference named';
    h.dbt.totalCount = 10;
    h.dbt.prefACount = 10;
    h.dbt._displayResult();
    assert.match(h.dbt.els.resultConclusion.textContent, /abprefSignificant/);
    assert.match(h.dbt.els.resultAnswers.textContent, /"pipeline":"A"/);

    h.dbt.prefACount = 1;
    h.dbt._displayResult();
    assert.match(h.dbt.els.resultAnswers.textContent, /"pipeline":"B"/);

    h.dbt.prefACount = 5;
    h.dbt.restoredFromURI = true;
    h.dbt._displayResult();
    assert.match(h.dbt.els.resultConclusion.textContent, /abprefNotSignificant/);
    assert.equal(h.dbt.els.shareBtn.classList.contains('hidden'), true);
  });
});

test('builds and shares payloads through success and failure clipboard paths', async () => {
  await withHarness({
    electronAPI: {
      async writeClipboardText(text) {
        this.text = text;
        return true;
      }
    }
  }, async h => {
    h.dbt.enterFresh();
    await flushMicrotasks();
    h.dbt.testName = 'Shareable';
    h.dbt.name = 'Sharer';
    h.dbt.testType = 'ABX';
    h.dbt.testCount = 4;
    h.dbt.correctCount = 3;
    h.dbt.totalCount = 4;
    h.dbt.prefACount = 0;
    h.dbt.timeSpent = 1000;
    h.dbt.audioManager.pipelineA[0].externalAssetInfo = {
      missing: false,
      kind: 'IR',
      ids: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
      names: ['Hall A']
    };
    h.dbt.audioManager.pipelineB[0].externalAssetInfo = {
      missing: false,
      kind: 'IR',
      ids: ['bbbbbbbbbbbbbbbbbbbbbbbb'],
      names: ['Hall B']
    };

    const payload = h.dbt._buildSharePayload();
    assert.equal(payload.pA[0].nm, 'Alpha');
    assert.equal(payload.pA[0].ib, 0);
    assert.equal(payload.pA[0].ob, 1);
    assert.equal(payload.pA[0].ch, 'L');
    assert.equal(payload.pA[0].id, undefined);

    await h.dbt._share();
    await flushMicrotasks();
    h.runTimers();
    const dbtParam = new URL(h.windowObject.electronAPI.text).searchParams.get('dbt');
    assert.equal(decodePipelineState(dbtParam).tn, 'Shareable');
    assert.deepEqual(h.errors.at(-2), {
      message: 'dbt.copySuccess This pipeline references external IR data (Hall A, Hall B). Recipients must import the same files; they are not included.',
      isError: false
    });
    assert.equal(h.errors.at(-2).message.match(/Recipients must import/g)?.length, 1);
  });

  await withHarness({
    clipboard: {
      async writeText() {
        throw new Error('denied');
      }
    }
  }, async h => {
    h.dbt._buildPanel();
    await h.dbt._share();
    assert.deepEqual(h.errors.at(-1), { message: 'dbt.copyFailure', isError: true });
  });

  await withHarness({ documentOptions: { execCommand: command => command === 'copy' } }, async h => {
    h.dbt._buildPanel();
    await h.dbt._share();
    await flushMicrotasks();
    h.runTimers();
    assert.deepEqual(h.errors.at(-1), { clear: true });
  });
});

test('share success warning stays bound to the A/B payload copied before clipboard completion', async () => {
  let releaseClipboard;
  let clipboardStarted;
  const clipboardReady = new Promise(resolve => {
    clipboardStarted = resolve;
  });
  const clipboardPending = new Promise(resolve => {
    releaseClipboard = resolve;
  });

  await withHarness({
    electronAPI: {
      writeClipboardText(text) {
        this.text = text;
        clipboardStarted();
        return clipboardPending.then(() => true);
      }
    }
  }, async h => {
    h.dbt.audioManager.pipelineA[0].externalAssetInfo = {
      missing: false,
      kind: 'IR',
      ids: ['aaaaaaaaaaaaaaaaaaaaaaaa'],
      names: ['Copied Hall A']
    };
    h.dbt.audioManager.pipelineB[0].externalAssetInfo = {
      missing: false,
      kind: 'IR',
      ids: ['bbbbbbbbbbbbbbbbbbbbbbbb'],
      names: ['Copied Hall B']
    };

    const share = h.dbt._share();
    await clipboardReady;
    h.dbt.audioManager.pipelineA[0].externalAssetInfo.names = ['Later Hall'];
    h.dbt.audioManager.pipelineA = [];
    h.dbt.audioManager.pipelineB = [];
    releaseClipboard();
    await share;

    assert.match(h.errors.at(-1).message, /external IR data \(Copied Hall A, Copied Hall B\)/);
    assert.doesNotMatch(h.errors.at(-1).message, /Later Hall/);
  });
});

test('only the latest DBT share attempt can publish completion feedback', async () => {
  const scenarios = [
    { latestResult: true, staleResult: false, expected: 'dbt.copySuccess', unexpected: 'dbt.copyFailure', timerCount: 1 },
    { latestResult: false, staleResult: true, expected: 'dbt.copyFailure', unexpected: 'dbt.copySuccess', timerCount: 0 }
  ];

  for (const scenario of scenarios) {
    const clipboardAttempts = [createDeferred(), createDeferred()];
    let clipboardIndex = 0;
    await withHarness({
      electronAPI: {
        writeClipboardText() {
          return clipboardAttempts[clipboardIndex++].promise;
        }
      }
    }, async h => {
      const staleShare = h.dbt._share();
      const latestShare = h.dbt._share();
      assert.equal(clipboardIndex, 2);

      clipboardAttempts[1].resolve(scenario.latestResult);
      await latestShare;
      clipboardAttempts[0].resolve(scenario.staleResult);
      await staleShare;

      const messages = h.errors.filter(entry => entry.message);
      assert.equal(messages.filter(entry => entry.message.includes(scenario.expected)).length, 1);
      assert.equal(messages.some(entry => entry.message.includes(scenario.unexpected)), false);
      assert.equal(h.timers.filter(timer => timer.delay === 3000).length, scenario.timerCount);
    });
  }
});

test('a DBT success timeout cannot clear a newer preparation error', async () => {
  await withHarness({ documentOptions: { execCommand: command => command === 'copy' } }, async h => {
    h.dbt._buildPanel();
    await h.dbt._share();
    await flushMicrotasks();
    const successTimer = h.timers.find(timer => timer.delay === 3000);
    assert.ok(successTimer);

    h.uiManager.setError('dbt.parallelStartFailed', true);
    successTimer.fn();

    assert.deepEqual(h.errors.at(-1), { message: 'dbt.parallelStartFailed', isError: true });
  });
});

test('computes binomial probabilities and coefficients at edge cases', async () => {
  await withHarness({}, async h => {
    assert.equal(h.dbt._binomialOneSided(0, 0), 1);
    assert.equal(h.dbt._binomialTwoSided(0, 0), 1);
    assert.equal(h.dbt._binomialCoeff(5, -1), 0);
    assert.equal(h.dbt._binomialCoeff(5, 6), 0);
    assert.equal(h.dbt._binomialCoeff(5, 3), 10);
    assert.equal(h.dbt._binomialOneSided(3, 4), 0.3125);
    assert.equal(h.dbt._binomialTwoSided(3, 4), 0.625);
  });
});
