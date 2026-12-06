import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { PluginManager } from '../../js/plugin-manager.js';
import { PluginListManager } from '../../js/ui/plugin-list-manager.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

class FakeElement {
  constructor(tagName = 'div', options = {}) {
    this.tagName = tagName.toUpperCase();
    this.id = options.id ?? '';
    this.dataset = options.dataset ?? {};
    this.children = [];
    this.parentNode = null;
    this.style = {};
    this.listeners = new Map();
    this.textContent = options.textContent ?? '';
    this.value = options.value ?? '';
    this.draggable = false;
    this.type = '';
    this.offsetWidth = options.offsetWidth ?? 120;
    this.offsetLeft = options.offsetLeft ?? 20;
    this.offsetTop = options.offsetTop ?? 0;
    this.scrollTop = 0;
    this.rect = options.rect ?? {
      left: this.offsetLeft,
      top: this.offsetTop,
      right: this.offsetLeft + this.offsetWidth,
      bottom: this.offsetTop + 40,
      width: this.offsetWidth,
      height: 40
    };
    this._className = '';
    this.classes = new Set();
    this.classList = {
      add: className => {
        this.classes.add(className);
        this._className = [...this.classes].join(' ');
      },
      remove: className => {
        this.classes.delete(className);
        this._className = [...this.classes].join(' ');
      },
      contains: className => this.classes.has(className),
      toggle: (className, force) => {
        const shouldAdd = force === undefined ? !this.classes.has(className) : Boolean(force);
        if (shouldAdd) {
          this.classes.add(className);
        } else {
          this.classes.delete(className);
        }
        this._className = [...this.classes].join(' ');
        return shouldAdd;
      }
    };
    this.className = options.className ?? '';
  }

  set className(value) {
    this._className = value;
    this.classes = new Set(String(value).split(/\s+/).filter(Boolean));
  }

  get className() {
    return this._className;
  }

  set innerHTML(value) {
    this.textContent = value;
  }

  get innerHTML() {
    return this.textContent;
  }

  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index !== -1) {
      this.children.splice(index, 1);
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
    if (!this.listeners.has(type)) {
      this.listeners.set(type, []);
    }
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(type, listeners.filter(candidate => candidate !== listener));
  }

  async dispatchEvent(type, event = {}) {
    const eventObject = { target: this, type, ...event };
    await Promise.all((this.listeners.get(type) || []).map(listener => listener(eventObject)));
    return true;
  }

  click() {
    return this.dispatchEvent('click', {
      preventDefault() {},
      stopPropagation() {}
    });
  }

  focus() {
    this.focused = true;
  }

  select() {
    this.selected = true;
  }

  matches(selector) {
    if (selector.startsWith('.category-row[data-category="')) {
      const category = selector.slice('.category-row[data-category="'.length, -2);
      return this.classes.has('category-row') && this.dataset.category === category;
    }
    if (selector.startsWith('.')) {
      return this.classes.has(selector.slice(1));
    }
    if (selector.startsWith('#')) {
      return this.id === selector.slice(1);
    }
    return selector.toUpperCase() === this.tagName;
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (current.matches(selector)) {
        return current;
      }
      current = current.parentNode;
    }
    return null;
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) {
        return child;
      }
      const nested = child.querySelector?.(selector);
      if (nested) {
        return nested;
      }
    }
    return null;
  }

  querySelectorAll(selector) {
    const results = [];
    const visit = element => {
      for (const child of element.children) {
        if (child.matches(selector)) {
          results.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return results;
  }

  getBoundingClientRect() {
    return this.rect;
  }
}

class AlphaPlugin {
  constructor() {
    this.name = 'Alpha';
    this.description = 'Alpha description';
  }

  cleanup() {}
}

class BetaPlugin {
  constructor() {
    this.name = 'Beta';
    this.description = 'Beta description';
  }

  cleanup() {}
}

function createDocument() {
  const elements = new Map();
  const body = new FakeElement('body', { rect: { left: 0, top: 0, right: 1000, bottom: 1000, width: 1000, height: 1000 } });
  body.scrollHeight = 1500;
  const head = new FakeElement('head');
  const mainContainer = new FakeElement('div', { className: 'main-container' });

  const register = element => {
    if (element.id) {
      elements.set(element.id, element);
    }
    body.appendChild(element);
    return element;
  };

  const pluginList = register(new FakeElement('div', {
    id: 'pluginList',
    offsetWidth: 180,
    offsetLeft: 20,
    rect: { left: 20, top: 0, right: 200, bottom: 500, width: 180, height: 500 }
  }));
  const pipeline = register(new FakeElement('div', {
    id: 'pipeline',
    rect: { left: 220, top: 0, right: 800, bottom: 500, width: 580, height: 500 }
  }));
  register(new FakeElement('div', { id: 'pipelineList' }));
  register(new FakeElement('div', { id: 'pluginListPullTab' }));
  register(new FakeElement('button', { id: 'sidebarButton' }));
  register(new FakeElement('button', { id: 'effectSearchButton' }));
  register(new FakeElement('input', { id: 'effectSearchInput' }));
  register(new FakeElement('button', { id: 'effectSearchClearButton' }));
  register(new FakeElement('h2', { id: 'availableEffectsTitle' }));
  register(new FakeElement('div', { id: 'tabSwitcher' }));
  register(new FakeElement('button', { id: 'effectsTab' }));
  register(new FakeElement('button', { id: 'systemPresetsTab' }));
  register(new FakeElement('button', { id: 'userPresetsTab' }));
  body.appendChild(mainContainer);

  const documentRef = {
    body,
    head,
    documentElement: {
      style: {
        values: {},
        setProperty(name, value) {
          this.values[name] = value;
        }
      }
    },
    createElement(tagName) {
      return new FakeElement(tagName);
    },
    createTextNode(text) {
      return new FakeElement('#text', { textContent: text });
    },
    getElementById(id) {
      return elements.get(id) ?? null;
    },
    querySelector(selector) {
      if (selector === '.main-container') return mainContainer;
      return body.querySelector(selector);
    },
    querySelectorAll(selector) {
      if (selector === '.pipeline-column') return [];
      return body.querySelectorAll(selector);
    },
    elementFromPoint() {
      return null;
    }
  };

  return { documentRef, elements, pluginList, pipeline, body };
}

function createPluginManager() {
  const calls = [];
  return {
    calls,
    effectCategories: {
      Tone: { description: 'Tone category', plugins: ['Alpha', 'Missing'] },
      Dynamics: { description: 'Dynamics category', plugins: ['Beta'] }
    },
    pluginClasses: {
      Alpha: AlphaPlugin,
      Beta: BetaPlugin
    },
    createPlugin(name) {
      calls.push(['createPlugin', name]);
      if (name === 'Missing') return null;
      return { name, description: `${name} copy` };
    }
  };
}

function createPipelineManager(options = {}) {
  const calls = [];
  const firstPlugin = { name: 'Existing A' };
  const secondPlugin = { name: 'Existing B' };
  return {
    calls,
    audioManager: {
      pipeline: options.pipeline ?? [firstPlugin, secondPlugin]
    },
    selectedPlugins: options.selectedPlugins ?? new Set(),
    expandedPlugins: new Set(),
    core: options.core ?? {
      updateWorkletPlugins() {
        calls.push(['updateWorkletPlugins']);
      },
      updatePipelineUI(immediate) {
        calls.push(['updatePipelineUI', immediate]);
      }
    },
    historyManager: {
      saveState() {
        calls.push(['saveState']);
      }
    },
    updateSelectionClasses() {
      calls.push(['updateSelectionClasses']);
    },
    updateURL() {
      calls.push(['updateURL']);
    },
    firstPlugin,
    secondPlugin
  };
}

async function withPluginListGlobals(callback) {
  const dom = createDocument();
  const calls = [];
  const frameCallbacks = [];
  const windowListeners = new Map();
  const windowRef = {
    innerWidth: 1200,
    app: { initialized: true },
    uiManager: null,
    addEventListener(type, listener) {
      if (!windowListeners.has(type)) {
        windowListeners.set(type, []);
      }
      windowListeners.get(type).push(listener);
    },
    getComputedStyle() {
      return { paddingLeft: '20px' };
    },
    scrollTo(options) {
      calls.push(['scrollTo', options]);
    },
    listeners: windowListeners
  };
  const localStorageRef = {
    getItem() {
      return null;
    },
    setItem(key, value) {
      calls.push(['localStorageSet', key, value]);
    }
  };
  const consoleRef = {
    error(...args) {
      calls.push(['console.error', ...args]);
    },
    warn(...args) {
      calls.push(['console.warn', ...args]);
    },
    log(...args) {
      calls.push(['console.log', ...args]);
    }
  };

  await withGlobals({
    document: dom.documentRef,
    window: windowRef,
    localStorage: localStorageRef,
    console: consoleRef,
    requestAnimationFrame(callbackRef) {
      frameCallbacks.push(callbackRef);
      return frameCallbacks.length;
    },
    cancelAnimationFrame() {},
    setTimeout(callbackRef) {
      callbackRef();
      return 1;
    },
    clearTimeout() {},
    setInterval() {
      return 1;
    },
    clearInterval() {}
  }, async () => {
    await callback({
      dom,
      calls,
      windowRef,
      frameCallbacks,
      runFrames() {
        for (const callbackRef of frameCallbacks.splice(0)) {
          callbackRef();
        }
      }
    });
  });
}

test('initPluginList builds categorized plugin rows and loading state', async () => {
  await withPluginListGlobals(async ({ dom, windowRef }) => {
    const manager = new PluginListManager(createPluginManager());
    const dragSetupCalls = [];
    manager.dragDropManager.setupPluginItemDragEvents = (item, plugin) => {
      dragSetupCalls.push([item.textContent, plugin.name]);
    };
    manager.collapseManager.collapsedCategories = { Tone: true };
    manager.collapseManager.toggleCategoryCollapse = category => {
      dragSetupCalls.push(['toggleCategoryCollapse', category]);
    };

    const staleContent = new FakeElement('div', { className: 'plugin-list-content' });
    dom.pluginList.appendChild(staleContent);
    windowRef.uiManager = { t: (key, params) => `${key}:${params.count}` };
    manager.initPluginList();

    assert.equal(dom.pluginList.children.includes(staleContent), false);
    assert.equal(dom.pluginList.querySelector('.loading-spinner'), null);
    assert.equal(dom.pluginList.querySelector('#effectCount').textContent, '3 effects available');
    assert.deepEqual(dragSetupCalls.filter(call => call[0] !== 'toggleCategoryCollapse'), [
      ['Alpha', 'Alpha'],
      ['Beta', 'Beta']
    ]);

    const rows = dom.pluginList.querySelectorAll('.category-row');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector('.plugin-category-items').style.display, 'none');
    assert.equal(rows[0].querySelector('.category-effects-count').style.display, 'block');
    assert.equal(rows[1].querySelector('.plugin-category-items').style.display, '');
    assert.equal(rows[1].querySelector('.category-effects-count').style.display, 'none');
    await rows[0].querySelector('h3').dispatchEvent('click');
    assert.deepEqual(dragSetupCalls.at(-1), ['toggleCategoryCollapse', 'Tone']);

    manager.searchManager.applySearchFilter = () => {};
    await dom.elements.get('effectSearchButton').click();
    assert.equal(dom.elements.get('tabSwitcher').style.display, 'none');
    await dom.elements.get('effectSearchButton').click();
    assert.equal(dom.elements.get('tabSwitcher').style.display, '');

    windowRef.uiManager = null;
    manager.initPluginList();
    assert.equal(dom.pluginList.querySelectorAll('#effectCount').length, 1);
    assert.equal(dom.pluginList.children.at(-1).id, 'effectCount');
    assert.equal(dom.pluginList.children.at(-1).textContent, '3 effects available');
  });
});

test('plugin item events add plugins at selected and appended positions', async () => {
  await withPluginListGlobals(async ({ dom, windowRef, calls, runFrames }) => {
    const pluginManager = createPluginManager();
    const manager = new PluginListManager(pluginManager);
    manager.dragDropManager = {
      dragMessage: { style: {} },
      setupPluginItemDragEvents(item, plugin) {
        calls.push(['setupPluginItemDragEvents', item.textContent, plugin.name]);
      }
    };
    manager.collapseManager.checkWindowWidthAndAdjust = () => calls.push(['checkWindowWidthAndAdjust']);

    const plugin = { name: 'Alpha', description: 'Alpha description' };
    const item = manager.createPluginItem(plugin);
    dom.pluginList.appendChild(item);

    await item.dispatchEvent('mousedown', { button: 0 });
    assert.equal(manager.dragDropManager.dragMessage.style.display, 'block');
    await item.dispatchEvent('mouseenter');
    assert.equal(item.querySelector('.plugin-description').style.left, '150px');
    await item.dispatchEvent('mouseup');
    assert.equal(manager.dragDropManager.dragMessage.style.display, 'none');
    item.classList.add('dragging');
    manager.dragDropManager.dragMessage.style.display = 'block';
    await item.dispatchEvent('mouseup');
    assert.equal(manager.dragDropManager.dragMessage.style.display, 'block');
    item.classList.remove('dragging');

    const noDescriptionItem = new FakeElement('div');
    manager.setupPluginItemEvents(noDescriptionItem, plugin);

    pluginManager.createPlugin = () => null;
    let prevented = 0;
    let stopped = 0;
    await item.dispatchEvent('dblclick', {
      preventDefault() { prevented += 1; },
      stopPropagation() { stopped += 1; }
    });
    assert.deepEqual([prevented, stopped], [1, 1]);

    pluginManager.createPlugin = name => ({ name, description: `${name} copy` });
    windowRef.uiManager = { pipelineManager: null };
    await item.dispatchEvent('dblclick', {
      preventDefault() {},
      stopPropagation() {}
    });

    const appendPipelineManager = createPipelineManager({ pipeline: [] });
    windowRef.uiManager = { pipelineManager: appendPipelineManager };
    await item.dispatchEvent('dblclick', {
      preventDefault() {},
      stopPropagation() {}
    });
    runFrames();
    assert.deepEqual(appendPipelineManager.audioManager.pipeline.map(entry => entry.name), ['Alpha']);
    assert.equal(appendPipelineManager.expandedPlugins.size, 1);
    assert.deepEqual(appendPipelineManager.calls, [
      ['updateSelectionClasses'],
      ['updateWorkletPlugins'],
      ['saveState'],
      ['updateURL'],
      ['updatePipelineUI', true]
    ]);
    assert.deepEqual(calls.filter(call => call[0] === 'scrollTo').at(-1), [
      'scrollTo',
      { top: 1500, behavior: 'smooth' }
    ]);

    const selectedPipelineManager = createPipelineManager();
    selectedPipelineManager.selectedPlugins.add(selectedPipelineManager.secondPlugin);
    selectedPipelineManager.core = {
      updateWorkletPlugins() {
        selectedPipelineManager.calls.push(['updateWorkletPlugins']);
      }
    };
    windowRef.uiManager = { pipelineManager: selectedPipelineManager };
    await item.dispatchEvent('dblclick', {
      preventDefault() {},
      stopPropagation() {}
    });
    runFrames();
    assert.deepEqual(
      selectedPipelineManager.audioManager.pipeline.map(entry => entry.name),
      ['Existing A', 'Alpha', 'Existing B']
    );
    assert.ok(calls.some(call => call[0] === 'console.error'));

    const beforePlugin = { name: 'Before' };
    const selectedPlugin = { name: 'Selected' };
    const afterPlugin = { name: 'After' };
    const mobilePipelineManager = createPipelineManager({
      pipeline: [beforePlugin, selectedPlugin, afterPlugin],
      selectedPlugins: new Set([selectedPlugin])
    });
    const mobileNavCalls = [];
    windowRef.uiManager = {
      layoutMode: { isMobile: true },
      pipelineManager: mobilePipelineManager,
      mobileNav: {
        closePluginList() {
          mobileNavCalls.push(['closePluginList']);
        },
        setView(view) {
          mobileNavCalls.push(['setView', view]);
        }
      }
    };
    manager.dragDropManager.dragMessage.style.display = 'none';
    await item.dispatchEvent('mousedown', { button: 0 });
    assert.equal(manager.dragDropManager.dragMessage.style.display, 'none');
    await item.dispatchEvent('pointerdown', {
      pointerId: 1,
      clientX: 10,
      clientY: 20
    });
    assert.equal(manager.dragDropManager.dragMessage.style.display, 'none');
    let pointerPrevented = 0;
    let pointerStopped = 0;
    await item.dispatchEvent('pointerup', {
      pointerId: 1,
      clientX: 13,
      clientY: 22,
      preventDefault() { pointerPrevented += 1; },
      stopPropagation() { pointerStopped += 1; }
    });
    assert.deepEqual(mobileNavCalls, [], 'the list must cover the tabs until the click is targeted');
    let clickPrevented = 0;
    let clickStopped = 0;
    await item.dispatchEvent('click', {
      detail: 1,
      preventDefault() { clickPrevented += 1; },
      stopPropagation() { clickStopped += 1; }
    });
    runFrames();
    assert.deepEqual(
      mobilePipelineManager.audioManager.pipeline.map(entry => entry.name),
      ['Before', 'Selected', 'Alpha', 'After']
    );
    assert.equal(
      mobilePipelineManager.audioManager.pipeline.filter(entry => entry.name === 'Alpha').length,
      1
    );
    assert.deepEqual([pointerPrevented, pointerStopped], [1, 1]);
    assert.deepEqual([clickPrevented, clickStopped], [1, 1]);
    assert.deepEqual(mobileNavCalls, [
      ['closePluginList'],
      ['setView', 'effects']
    ]);

    const swipePipelineManager = createPipelineManager({ pipeline: [] });
    windowRef.uiManager = {
      layoutMode: { isMobile: true },
      pipelineManager: swipePipelineManager,
      mobileNav: {
        closePluginList() {},
        setView() {}
      }
    };
    await item.dispatchEvent('pointerdown', {
      pointerId: 2,
      clientX: 10,
      clientY: 20
    });
    await item.dispatchEvent('pointerup', {
      pointerId: 2,
      clientX: 19,
      clientY: 20,
      preventDefault() {},
      stopPropagation() {}
    });
    await item.dispatchEvent('click', {
      preventDefault() {},
      stopPropagation() {}
    });
    runFrames();
    assert.deepEqual(swipePipelineManager.audioManager.pipeline.map(entry => entry.name), []);

    const fallbackPipelineManager = createPipelineManager({ pipeline: [] });
    const fallbackNavCalls = [];
    windowRef.uiManager = {
      layoutMode: { isMobile: true },
      pipelineManager: fallbackPipelineManager,
      mobileNav: {
        closePluginList() {
          fallbackNavCalls.push(['closePluginList']);
        },
        setView(view) {
          fallbackNavCalls.push(['setView', view]);
        }
      }
    };
    let fallbackPrevented = 0;
    let fallbackStopped = 0;
    await item.dispatchEvent('click', {
      preventDefault() { fallbackPrevented += 1; },
      stopPropagation() { fallbackStopped += 1; }
    });
    runFrames();
    assert.deepEqual(fallbackPipelineManager.audioManager.pipeline.map(entry => entry.name), ['Alpha']);
    assert.deepEqual([fallbackPrevented, fallbackStopped], [1, 1]);
    assert.deepEqual(fallbackNavCalls, [
      ['closePluginList'],
      ['setView', 'effects']
    ]);
  });
});

test('list templates release observers while tab changes and item actions create live plugins', async () => {
  await withPluginListGlobals(async ({ dom, windowRef, runFrames }) => {
    const observers = new Set();
    const portListeners = new Set();
    windowRef.workletNode = { port: {
      addEventListener(type, listener) { portListeners.add(listener); },
      removeEventListener(type, listener) { portListeners.delete(listener); },
      postMessage() {}
    } };
    const context = vm.createContext({
      window: windowRef,
      document: dom.documentRef,
      console,
      setTimeout,
      clearTimeout,
      MutationObserver: class {
        observe() { observers.add(this); }
        disconnect() { observers.delete(this); }
      }
    });
    vm.runInContext(
      fs.readFileSync(new URL('../../plugins/plugin-base.js', import.meta.url), 'utf8') + '\n' +
      fs.readFileSync(new URL('../../plugins/basics/volume.js', import.meta.url), 'utf8') +
      '\nglobalThis.Volume = VolumePlugin;', context
    );
    context.Volume.searchAliases = ['Gain'];
    const pluginManager = new PluginManager();
    pluginManager.pluginClasses = { Volume: context.Volume };
    pluginManager.effectCategories = { Basics: { description: 'Basic effects', plugins: ['Volume'] } };
    const manager = new PluginListManager(pluginManager);
    manager.initSystemPresetList = async () => {};
    const pipelineManager = createPipelineManager({ pipeline: [] });
    windowRef.uiManager = { pipelineManager, layoutMode: { isMobile: false } };

    manager.initPluginList();
    for (let run = 0; run < 3; run += 1) {
      assert.deepEqual([observers.size, portListeners.size], [0, 0]);
      manager.switchToTab('systemPresets');
      manager.switchToTab('effects');
    }
    assert.deepEqual([observers.size, portListeners.size], [0, 0]);
    const item = dom.pluginList.querySelector('.plugin-item');
    assert.equal(item.textContent, 'Volume');
    assert.equal(item.dataset.searchAliases, 'Gain');
    assert.equal(dom.pluginList.querySelectorAll('.plugin-item').length, 1);
    await item.dispatchEvent('dragstart', { dataTransfer: {
      setData(type, value) { assert.deepEqual([type, value], ['text/plain', 'Volume']); }
    } });
    await item.dispatchEvent('dblclick', { preventDefault() {}, stopPropagation() {} });
    windowRef.uiManager.layoutMode.isMobile = true;
    await item.dispatchEvent('pointerdown', { pointerId: 1, clientX: 10, clientY: 20 });
    await item.dispatchEvent('pointerup', {
      pointerId: 1, clientX: 10, clientY: 20, preventDefault() {}, stopPropagation() {}
    });
    await item.click();
    runFrames();

    const added = pipelineManager.audioManager.pipeline;
    assert.deepEqual(added.map(plugin => plugin.name), ['Volume', 'Volume']);
    assert.notEqual(added[0], added[1]);
    assert.equal(item.querySelector('.plugin-description').textContent, added[0].description);
    assert.equal(added[0].vl, 0);
    assert.equal(added[1].vl, 0);
    // The worklet already exists, so live plugins register immediately and need no observer.
    assert.deepEqual([observers.size, portListeners.size], [0, 2]);
    for (const plugin of added) plugin.cleanup();
    assert.deepEqual([observers.size, portListeners.size], [0, 0]);
  });
});

test('pending preset tab loads do not append their content after returning to Effects', async () => {
  for (const tab of ['systemPresets', 'userPresets']) {
    await withPluginListGlobals(async ({ dom }) => {
      let resolve;
      const waiting = new Promise(done => { resolve = done; });
      const manager = new PluginListManager(createPluginManager());
      let rendering;
      if (tab === 'systemPresets') {
        manager.presetManager.initPresetManager = async () => {
          await waiting;
          manager.presetManager.presetManager = {
            presetCategories: { Tone: { description: 'Tone presets', presets: ['Preset'] } },
            presetDefinitions: new Map([['Preset', { description: 'Preset description' }]])
          };
        };
        manager.initSystemPresetList = () => {
          rendering = manager.presetManager.initSystemPresetList();
          return rendering;
        };
      } else {
        manager.presetManager.getUserPresetsData = async () => {
          await waiting;
          return [{ name: 'Saved', description: 'User preset' }];
        };
        manager.initUserPresetList = () => {
          rendering = manager.presetManager.initUserPresetList();
          return rendering;
        };
      }
      manager.initPluginList();
      manager.switchToTab(tab);
      manager.switchToTab('effects');
      resolve();
      await rendering;
      assert.equal(manager.searchManager.currentTab, 'effects');
      assert.equal(dom.pluginList.querySelectorAll('.plugin-list-content').length, 1);
      assert.equal(dom.pluginList.querySelectorAll('#effectCount').length, 1);
      assert.deepEqual(dom.pluginList.querySelectorAll('.plugin-item').map(item => item.textContent), ['Alpha', 'Beta']);
    });
  }
});

test('returning to System Presets during its first load publishes one complete list', async () => {
  await withPluginListGlobals(async ({ dom }) => {
    let resolve;
    let started;
    const waiting = new Promise(done => { resolve = done; });
    const fetching = new Promise(done => { started = done; });
    let fetchCount = 0;
    await withGlobals({ fetch: async () => {
      fetchCount += 1;
      started();
      await waiting;
      return { text: async () => '[categories]\nTone: Tone presets\n[presets]\ntone: Preset | Tone | Preset description' };
    } }, async () => {
      const manager = new PluginListManager(createPluginManager());
      const renderings = [];
      const initialize = manager.initSystemPresetList.bind(manager);
      manager.initSystemPresetList = () => {
        const rendering = initialize();
        renderings.push(rendering);
        return rendering;
      };
      manager.switchToTab('systemPresets');
      await fetching;
      manager.switchToTab('effects');
      manager.switchToTab('systemPresets');
      resolve();
      await Promise.all(renderings);
      assert.equal(fetchCount, 1);
      assert.equal(manager.searchManager.currentTab, 'systemPresets');
      assert.equal(dom.pluginList.querySelectorAll('.plugin-list-content').length, 1);
      assert.equal(dom.pluginList.querySelectorAll('#effectCount').length, 1);
      assert.deepEqual(dom.pluginList.querySelectorAll('.plugin-item').map(item => item.textContent), ['Preset']);
    });
  });
});

test('delegating methods forward to child managers', async () => {
  await withPluginListGlobals(async () => {
    const manager = new PluginListManager(createPluginManager());
    const calls = [];
    const dragMessage = {};
    const indicator = {};
    manager.collapseManager = {
      updateCategoryVisibility: category => calls.push(['updateCategoryVisibility', category]),
      updateAllCategoriesVisibility: () => calls.push(['updateAllCategoriesVisibility']),
      updatePositions: () => calls.push(['updatePositions']),
      checkWindowWidthAndAdjust: () => calls.push(['checkWindowWidthAndAdjust'])
    };
    manager.searchManager = {
      switchToTab: tab => calls.push(['switchToTab', tab])
    };
    manager.dragDropManager = {
      getDragMessage: () => dragMessage,
      getInsertionIndicator: () => indicator,
      updateInsertionIndicator: (x, y) => calls.push(['updateInsertionIndicator', x, y]),
      findInsertionIndex: (x, y, pipeline) => {
        calls.push(['findInsertionIndex', x, y, pipeline.length]);
        return 7;
      },
      throttle: (callbackRef, delay) => {
        calls.push(['throttle', delay]);
        callbackRef();
      }
    };
    manager.presetManager = {
      initSystemPresetList: async () => calls.push(['initSystemPresetList']),
      initUserPresetList: async () => calls.push(['initUserPresetList']),
      refreshPresetsIfVisible: async () => calls.push(['refreshPresetsIfVisible']),
      initPresetManager: async () => calls.push(['initPresetManager']),
      addUserPresetToPipeline: async (name, index) => calls.push(['addUserPresetToPipeline', name, index])
    };

    manager.updateCategoryVisibility('Tone');
    manager.updateAllCategoriesVisibility();
    manager.switchToTab('systemPresets');
    await manager.initSystemPresetList();
    await manager.initUserPresetList();
    await manager.refreshPresetsIfVisible();
    assert.equal(manager.getDragMessage(), dragMessage);
    assert.equal(manager.getInsertionIndicator(), indicator);
    manager.updateInsertionIndicator(1, 2);
    assert.equal(manager.findInsertionIndex(3, 4, ['a', 'b']), 7);
    let throttled = false;
    manager.throttle(() => {
      throttled = true;
    }, 25);
    manager.updatePositions();
    manager.checkWindowWidthAndAdjust();
    await manager.initPresetManager();
    await manager.addUserPresetToPipeline('Preset', 2);

    assert.equal(throttled, true);
    assert.deepEqual(calls, [
      ['updateCategoryVisibility', 'Tone'],
      ['updateAllCategoriesVisibility'],
      ['switchToTab', 'systemPresets'],
      ['initSystemPresetList'],
      ['initUserPresetList'],
      ['refreshPresetsIfVisible'],
      ['updateInsertionIndicator', 1, 2],
      ['findInsertionIndex', 3, 4, 2],
      ['throttle', 25],
      ['updatePositions'],
      ['checkWindowWidthAndAdjust'],
      ['initPresetManager'],
      ['addUserPresetToPipeline', 'Preset', 2]
    ]);
  });
});

test('VST 3 catalog changes rebuild the list only on Effects and keep the search filter', async () => {
  await withPluginListGlobals(async () => {
    let catalogChanged;
    const pluginManager = createPluginManager();
    window.HostedPlugin = { hostUnavailableReason: () => null };
    window.electronAPI = {
      pluginHostV1: { onCatalogChanged: callback => { catalogChanged = callback; }, catalog: async () => ({ classes: [] }) }
    };
    const manager = new PluginListManager(pluginManager);
    const calls = [];
    manager.initPluginList = () => calls.push('initPluginList');
    manager.searchManager.applySearchFilter = text => calls.push(['filter', text]);
    await manager.loadPluginHostCatalog();
    assert.deepEqual(calls, ['initPluginList']);

    calls.length = 0;
    manager.searchManager.currentTab = 'userPresets';
    catalogChanged({ classes: [] });
    assert.deepEqual(calls, []);

    manager.searchManager.currentTab = 'effects';
    manager.searchManager.searchInput.value = 'reverb';
    catalogChanged({ classes: [] });
    assert.deepEqual(calls, ['initPluginList', ['filter', 'reverb']]);
  });
});


test('Audio Unit categories expand between Analyzer and Basics without mixing the hosted formats', async () => {
  await withPluginListGlobals(async () => {
    class CatalogPlugin {
      applyCatalogEntry(entry) { this.entry = entry; }
    }
    class AuPlugin extends CatalogPlugin {
      static format = 'au';
      static listCategory({ vendor, kind }) { return kind === 'inst' ? 'Audio Unit Instruments: ' + vendor : 'Audio Unit: ' + vendor; }
    }
    class Vst3Plugin extends CatalogPlugin {
      static format = 'vst3';
      static listCategory() { return 'VST 3: EQ'; }
    }
    window.HostedPlugin = {
      hostUnavailableReason: () => null,
      catalog: { classes: [
        { format: 'vst3', name: 'Equalizer', kind: 'fx' },
        { format: 'au', name: 'Synth', vendor: 'A Corp', kind: 'inst' },
        { format: 'au', name: 'Delay', vendor: 'Z Corp', kind: 'fx' },
        { format: 'au', name: 'Compressor', vendor: 'B Corp', kind: 'fx' }
      ] }
    };
    const pluginManager = {
      pluginClasses: { 'Audio Unit': AuPlugin, 'VST 3': Vst3Plugin },
      effectCategories: Object.fromEntries(['Analyzer', 'Audio Unit', 'Basics', 'VST 3'].map(name => [name, { plugins: [] }]))
    };
    const sections = new PluginListManager(pluginManager).listSections();
    assert.deepEqual(sections.map(([name]) => name), [
      'Analyzer', 'Audio Unit: B Corp', 'Audio Unit: Z Corp', 'Audio Unit Instruments: A Corp', 'Basics', 'VST 3: EQ'
    ]);
    assert.ok(sections.slice(1, 4).every(([, entries]) => entries.every(make => make().entry.format === 'au')));
    assert.equal(sections.at(-1)[1][0]().entry.format, 'vst3');
  });
});
