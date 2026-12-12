import assert from 'node:assert/strict';
import test from 'node:test';

import { MobileMenu } from '../../js/ui/mobile-menu.js';
import { MobileNav } from '../../js/ui/mobile-nav.js';
import { BrowserView } from '../../js/browser/browser-view.js';
import { StateManager } from '../../js/ui/state-manager.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

class FakeClassList {
  constructor(element) {
    this.element = element;
    this.classes = new Set();
  }

  sync() {
    this.element.className = [...this.classes].join(' ');
  }

  add(...classNames) {
    this.classes = new Set(this.element.className.split(/\s+/).filter(Boolean));
    classNames.forEach(className => this.classes.add(className));
    this.sync();
  }

  remove(...classNames) {
    classNames.forEach(className => this.classes.delete(className));
    this.sync();
  }

  contains(className) {
    return this.classes.has(className);
  }

  toggle(className, force) {
    const shouldAdd = force === undefined ? !this.classes.has(className) : Boolean(force);
    if (shouldAdd) this.classes.add(className);
    else this.classes.delete(className);
    this.sync();
    return shouldAdd;
  }
}

function matchesSelector(element, selector) {
  if (selector.startsWith('.')) {
    return selector.slice(1).split('.').every(name => element.className.split(/\s+/).includes(name));
  }
  const attributeMatch = selector.match(/^([a-z0-9-]+)?\[([a-z0-9-]+)(?:="([^"]+)")?\]$/i);
  if (attributeMatch) {
    const [, tagName, attributeName, expectedValue] = attributeMatch;
    if (tagName && element.tagName.toLowerCase() !== tagName.toLowerCase()) return false;
    if (!(attributeName in element.attributes) && !(attributeName in element.dataset)) return false;
    if (expectedValue === undefined) return true;
    return element.attributes[attributeName] === expectedValue || element.dataset[attributeName] === expectedValue;
  }
  return element.tagName.toLowerCase() === selector.toLowerCase();
}

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.listeners = new Map();
    this.style = {};
    this.className = '';
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.id = '';
    this.type = '';
    this.title = '';
    this.clicked = false;
    this.classList = new FakeClassList(this);
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...children) {
    children.forEach(child => this.appendChild(child));
  }

  prepend(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.unshift(child);
    return child;
  }

  insertBefore(child, reference) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const index = this.children.indexOf(reference);
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }

  removeChild(child) {
    const index = this.children.indexOf(child);
    if (index !== -1) this.children.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  contains(element) {
    if (element === this) return true;
    return this.children.some(child => child.contains(element));
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(candidate => candidate !== listener));
  }

  click() {
    this.clicked = true;
    for (const listener of this.listeners.get('click') || []) {
      listener({ target: this });
    }
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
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

function createDocument() {
  const listeners = new Map();
  const body = new FakeElement('body');
  const mainContainer = new FakeElement('div');
  mainContainer.classList.add('main-container');
  const titleContainer = new FakeElement('div');
  titleContainer.classList.add('title-container');
  const pluginList = new FakeElement('div');
  pluginList.id = 'pluginList';
  const openMusicButton = new FakeElement('button');
  openMusicButton.id = 'openMusicButton';
  const settingsMenu = new FakeElement('div');
  const webUpdateSettingsButton = new FakeElement('button');
  webUpdateSettingsButton.id = 'webUpdateSettingsButton';
  const installAppElement = new FakeElement('install');
  installAppElement.id = 'installAppElement';
  const installAppButton = new FakeElement('button');
  installAppButton.id = 'installAppButton';
  settingsMenu.appendChild(webUpdateSettingsButton);
  settingsMenu.appendChild(installAppElement);
  settingsMenu.appendChild(installAppButton);
  body.appendChild(titleContainer);
  body.appendChild(mainContainer);

  return {
    body,
    mainContainer,
    titleContainer,
    pluginList,
    openMusicButton,
    settingsMenu,
    createElement(tagName) {
      return new FakeElement(tagName);
    },
    querySelector(selector) {
      if (selector === '.main-container') return mainContainer;
      if (selector === '.title-container') return titleContainer;
      return null;
    },
    getElementById(id) {
      if (id === 'pluginList') return pluginList;
      if (id === 'openMusicButton') return openMusicButton;
      if (id === 'webUpdateSettingsButton') return webUpdateSettingsButton;
      if (id === 'installAppElement') return installAppElement;
      if (id === 'installAppButton') return installAppButton;
      return null;
    },
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) || []).filter(candidate => candidate !== listener));
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    }
  };
}

function createLayoutMode(initialMode = 'mobile') {
  const listeners = [];
  return {
    mode: initialMode,
    get isMobile() {
      return this.mode === 'mobile';
    },
    onChange(listener) {
      listeners.push(listener);
      return () => {};
    },
    setMode(mode) {
      this.mode = mode;
      listeners.forEach(listener => listener(mode));
    }
  };
}

function createStateManager(initialState = { currentTrackName: 'Track', isPlaying: false, playlist: [] }) {
  const listeners = new Map();
  let state = { ...initialState };
  return {
    addListener(key, listener) {
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(listener);
    },
    removeListener(key, listener) {
      listeners.set(key, (listeners.get(key) || []).filter(candidate => candidate !== listener));
    },
    setState(nextState) {
      state = { ...state, ...nextState };
      Object.keys(nextState).forEach(key => {
        (listeners.get(key) || []).forEach(listener => listener());
      });
    },
    getStateSnapshot() {
      return { ...state };
    }
  };
}

test('MobileNav removes generated mobile DOM and remounts the player on desktop mode', async () => {
  const documentRef = createDocument();
  const layoutMode = createLayoutMode('mobile');
  const mountCalls = [];
  const uiManager = {
    layoutMode,
    audioPlayer: {
      ui: {
        container: {},
        mountContainerForLayout(mode) {
          mountCalls.push(mode);
        }
      },
      stateManager: createStateManager()
    },
    audioManager: {
      audioContext: { state: 'running' }
    }
  };

  await withGlobals({
    document: documentRef,
    window: { location: { search: '' } },
    setTimeout
  }, async () => {
    const mobileNav = new MobileNav(uiManager);
    const generatedNodes = [
      mobileNav.playerView,
      mobileNav.miniPlayer,
      mobileNav.nav,
      mobileNav.fab,
      mobileNav.pluginListCloseButton
    ];

    assert.equal(documentRef.body.children.includes(mobileNav.playerView), true);
    assert.equal(documentRef.body.children.includes(mobileNav.miniPlayer), true);
    assert.equal(documentRef.body.children.includes(mobileNav.nav), true);
    assert.equal(documentRef.body.children.includes(mobileNav.fab), true);
    assert.equal(documentRef.pluginList.children[0], mobileNav.pluginListCloseButton);
    assert.equal(mobileNav.nav.innerHTML.includes('mobile-bottom-button'), true);
    assert.equal(mobileNav.nav.innerHTML.includes('mobile-bottom-button-icon'), true);
    assert.equal(mobileNav.miniPlayer.querySelector('.mobile-mini-play').innerHTML.includes('<svg'), true);
    assert.equal(mobileNav.fab.innerHTML.includes('<svg'), true);
    assert.equal(mobileNav.pluginListCloseButton.innerHTML.includes('<svg'), true);
    assert.equal(documentRef.listenerCount('pointerdown'), 1);

    documentRef.pluginList.classList.add('mobile-open');
    layoutMode.setMode('desktop');

    assert.deepEqual(mountCalls, ['mobile', 'desktop']);
    assert.equal(documentRef.body.classList.contains('view-player'), false);
    assert.equal(documentRef.body.classList.contains('view-effects'), false);
    assert.equal(documentRef.pluginList.classList.contains('mobile-open'), false);
    assert.equal(documentRef.listenerCount('pointerdown'), 0);
    assert.equal(mobileNav.playerView, null);
    assert.equal(mobileNav.miniPlayer, null);
    assert.equal(mobileNav.nav, null);
    assert.equal(mobileNav.fab, null);
    assert.equal(mobileNav.pluginListCloseButton, null);
    generatedNodes.forEach(node => assert.equal(node.parentNode, null));
  });
});

test('MobileNav shows Open Music on the mini player when no track is loaded', async () => {
  const documentRef = createDocument();
  const stateManager = createStateManager({
    currentTrack: null,
    currentTrackName: '',
    isPlaying: false,
    playlist: []
  });
  const uiManager = {
    layoutMode: createLayoutMode('mobile'),
    audioPlayer: {
      ui: {
        container: {},
        mountContainerForLayout() {}
      },
      stateManager,
      togglePlayPause() {},
      playNext() {}
    },
    audioManager: {
      audioContext: { state: 'running' }
    }
  };

  await withGlobals({
    document: documentRef,
    window: { location: { search: '' } },
    setTimeout
  }, async () => {
    const mobileNav = new MobileNav(uiManager);
    const track = mobileNav.miniPlayer.querySelector('.mobile-mini-track');
    const openMusic = mobileNav.miniPlayer.querySelector('.mobile-mini-open-music');
    const play = mobileNav.miniPlayer.querySelector('.mobile-mini-play');
    const next = mobileNav.miniPlayer.querySelector('.mobile-mini-next');

    assert.equal(track.textContent, 'No track loaded');
    assert.equal(openMusic.hidden, false);
    assert.equal(play.hidden, true);
    assert.equal(next.hidden, true);

    openMusic.click();
    assert.equal(documentRef.openMusicButton.clicked, true);

    stateManager.setState({ currentTrackName: 'Loaded track', isPlaying: true });
    assert.equal(track.textContent, 'Loaded track');
    assert.equal(openMusic.hidden, true);
    assert.equal(play.hidden, false);
    assert.equal(next.hidden, false);
    assert.equal(play.innerHTML.includes('<rect'), true);
  });
});

test('MobileNav restores plugin-list input when an exit is cancelled or mobile mode ends', async () => {
  const documentRef = createDocument();
  const layoutMode = createLayoutMode('mobile');
  const timers = [];
  const uiManager = {
    layoutMode,
    audioPlayer: {
      ui: { mountContainerForLayout() {} },
      stateManager: createStateManager()
    }
  };

  await withGlobals({
    document: documentRef,
    window: { location: { search: '' } },
    getComputedStyle: () => ({ getPropertyValue: () => '160ms' }),
    setTimeout(callback) {
      timers.push(callback);
      return timers.length;
    },
    clearTimeout() {}
  }, async () => {
    const mobileNav = new MobileNav(uiManager);
    const list = documentRef.pluginList;

    assert.equal(list.inert, true);
    mobileNav.openPluginList();
    assert.equal(list.inert, false);
    mobileNav.closePluginList();
    assert.equal(list.inert, true);

    mobileNav.openPluginList();
    timers[0]();
    assert.equal(list.inert, false);
    assert.equal(list.classList.contains('mobile-open'), true);

    mobileNav.closePluginList();
    layoutMode.setMode('desktop');
    assert.equal(list.inert, false);
    assert.equal(list.classList.contains('mobile-closing'), false);
  });
});

test('MobileMenu engages its keyboard trap and returns focus on Escape', async () => {
  const documentRef = createDocument();
  await withGlobals({ document: documentRef, window: {} }, async () => {
    const menu = new MobileMenu({ layoutMode: createLayoutMode('mobile') });
    for (const item of menu.panel.querySelectorAll('button')) {
      item.checkVisibility = () => !item.hidden;
      item.focus = () => { documentRef.activeElement = item; };
    }
    menu.button.focus = () => { documentRef.activeElement = menu.button; };
    menu.button.focus();
    const [activate] = menu.button.listeners.get('click');
    activate({ detail: 1 });
    assert.equal(documentRef.activeElement, menu.button);
    menu.close();
    activate({ detail: 0 });
    assert.equal(menu.panel.attributes.role, 'menu');
    assert.equal(documentRef.activeElement.textContent, 'Open music file...');
    const [keydown] = menu.panel.listeners.get('keydown');
    let prevented = false;
    keydown({ key: 'Escape', preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(menu.panel.inert, true);
    assert.equal(documentRef.activeElement, menu.button);
  });
});

test('MobileMenu removes overflow controls when leaving mobile mode', async () => {
  const documentRef = createDocument();
  const layoutMode = createLayoutMode('mobile');
  const calls = [];
  const uiManager = { layoutMode };
  const installAppElement = documentRef.getElementById('installAppElement');
  const installAppButton = documentRef.getElementById('installAppButton');
  const installCalls = [];
  installAppElement.addEventListener('click', () => installCalls.push('element'));
  installAppButton.addEventListener('click', () => installCalls.push('button'));

  await withGlobals({
    document: documentRef,
    window: {
      location: { search: '' },
      electronIntegration: {
        isElectron: true,
        processAudioFiles() {
          calls.push('processAudioFiles');
        }
      }
    }
  }, async () => {
    const menu = new MobileMenu(uiManager);
    const button = menu.button;
    const panel = menu.panel;
    const backdrop = menu.backdrop;

    assert.equal(documentRef.titleContainer.children.includes(button), true);
    assert.equal(documentRef.body.children.includes(panel), true);
    assert.equal(documentRef.body.children.includes(backdrop), true);
    assert.equal(panel.children.includes(documentRef.getElementById('installAppElement')), true);
    assert.equal(panel.children.includes(documentRef.getElementById('installAppButton')), true);
    assert.equal(button.innerHTML.includes('<svg'), true);
    assert.equal(panel.children.some(item => item.textContent === 'Process Audio Files with Effects...'), true);
    assert.equal(panel.inert, true);

    menu.open();
    assert.equal(panel.inert, false);
    installAppElement.click();
    assert.equal(panel.classList.contains('mobile-open'), false);
    menu.open();
    installAppButton.click();
    assert.equal(panel.classList.contains('mobile-open'), false);
    assert.deepEqual(installCalls, ['element', 'button']);

    menu.open();
    assert.equal(panel.classList.contains('mobile-open'), true);
    const processAudioFiles = panel.children.find(item => item.textContent === 'Process Audio Files with Effects...');
    documentRef.activeElement = processAudioFiles;
    button.focus = () => { documentRef.activeElement = button; };
    processAudioFiles.click();
    assert.deepEqual(calls, ['processAudioFiles']);
    assert.equal(panel.classList.contains('mobile-open'), false);
    assert.equal(panel.inert, true);
    assert.equal(documentRef.activeElement, button);

    menu.open();
    layoutMode.setMode('desktop');

    assert.equal(menu.button, null);
    assert.equal(menu.panel, null);
    assert.equal(menu.backdrop, null);
    assert.equal(button.parentNode, null);
    assert.equal(panel.parentNode, null);
    assert.equal(backdrop.parentNode, null);
    assert.equal(documentRef.getElementById('installAppElement').parentNode, documentRef.settingsMenu);
    assert.equal(documentRef.getElementById('installAppButton').parentNode, documentRef.settingsMenu);
    assert.equal(documentRef.getElementById('installAppElement').classList.contains('mobile-overflow-menu-item'), false);

    layoutMode.setMode('mobile');
    const recreatedPanel = menu.panel;
    assert.equal((installAppElement.listeners.get('click') || []).length, 2);
    assert.equal((installAppButton.listeners.get('click') || []).length, 2);
    menu.open();
    installAppElement.click();
    assert.equal(recreatedPanel.classList.contains('mobile-open'), false);
    menu.dispose();
    assert.equal((installAppElement.listeners.get('click') || []).length, 1);
    assert.equal((installAppButton.listeners.get('click') || []).length, 1);
  });
});

test('MobileMenu offers both bulk expansion actions in a populated Effects view', async () => {
  const calls = [];
  let view = 'effects';
  const audioManager = { pipeline: [{}] };
  const uiManager = {
    layoutMode: createLayoutMode('mobile'),
    mobileNav: { getCurrentView: () => view },
    pipelineManager: {
      audioManager,
      core: { itemBuilder: { setAllPluginsExpanded: expand => calls.push(expand) } }
    }
  };
  await withGlobals({
    document: createDocument(),
    window: { location: { search: '' } }
  }, async () => {
    const menu = new MobileMenu(uiManager);
    menu.open();
    const collapse = menu.panel.children.find(item => item.textContent === 'Collapse all');
    const expand = menu.panel.children.find(item => item.textContent === 'Expand all');
    assert.equal(collapse.hidden, false);
    assert.equal(expand.hidden, false);
    collapse.click();
    assert.equal(menu.panel.inert, true);
    menu.open();
    expand.click();
    assert.deepEqual(calls, [false, true]);

    view = 'player';
    menu.open();
    assert.equal(collapse.hidden, true);
    assert.equal(expand.hidden, true);
    view = 'effects';
    audioManager.pipeline.length = 0;
    menu.open();
    assert.equal(collapse.hidden, true);
    assert.equal(expand.hidden, true);
  });
});

test('opening the mobile overflow menu hides the native Browser surface and preserves its input', async () => {
  const document = createDocument();
  document.querySelectorAll = selectors => selectors.split(', ').flatMap(selector => document.body.querySelectorAll(selector));
  document.titleContainer.getBoundingClientRect = () => ({ bottom: 32 });
  document.body.classList.add('view-browser');
  const navigation = Promise.withResolvers(), navigating = Promise.withResolvers();
  const presentations = [], subscriptions = new Set();
  const subscribe = fn => { subscriptions.add(fn); return () => subscriptions.delete(fn); };
  let focusAddress;
  const api = {
    prepareCapture() { assert.fail('Opening a menu must not request another capture'); },
    getState: async () => ({ settings: {} }),
    navigate() { navigating.resolve(); return navigation.promise; },
    setPresentation: async state => { presentations.push(state.visible); },
    onState: subscribe, onCommand: subscribe, onMidi: subscribe, onMedia: subscribe,
    onFocusAddress(fn) { focusAddress = fn; return subscribe(fn); }
  };
  const window = Object.assign(new EventTarget(), { electronAPI: { browser: api }, location: { search: '' } });
  const observers = new Map();
  class Observer {
    constructor(callback) { this.callback = callback; }
    observe(node) { observers.set(node, this.callback); }
    disconnect() { for (const [node, fn] of observers) if (fn === this.callback) observers.delete(node); }
  }
  await withGlobals({ document, window, ResizeObserver: Observer, MutationObserver: Observer,
    getComputedStyle: () => ({ zoom: '1', visibility: 'visible' }) }, async () => {
    const ui = { t: key => key, audioManager: { ioManager: {} }, layoutMode: createLayoutMode('mobile') };
    const view = new BrowserView(ui);
    view.content.getBoundingClientRect = () => ({ x: 0, y: 32, width: 600, height: 400 });
    view.address.focus = () => { document.activeElement = view.address; };
    view.address.select = () => { view.address.selectedText = true; };
    const menu = new MobileMenu(ui);
    menu.panel.getClientRects = () => [menu.panel];
    // The browser is already the selected playback source when its page opens.
    ui.audioManager.ioManager.browserInput.selected = true;
    const showing = view.show();
    await navigating.promise;
    focusAddress();
    assert.equal(document.activeElement, view.address);
    assert.equal(view.address.selectedText, true);
    menu.button.click();
    await observers.get(document.body)();
    menu.backdrop.click();
    await observers.get(document.body)();
    assert.equal(view.input.selected, true);
    assert.deepEqual(presentations, [true, false, true]);
    view.hide();
    window.dispatchEvent(new Event('pagehide'));
    navigation.resolve({ url: 'https://example.com/music', settings: {} });
    await showing;
    assert.deepEqual(presentations, [true, false, true, false]);
    assert.equal(view.root.hidden, true);
    assert.equal(observers.size, 0);
    assert.equal(subscriptions.size, 0);
    assert.equal(document.listenerCount('pointerdown'), 0);
    assert.equal(document.listenerCount('visibilitychange'), 0);
    menu.dispose();
  });
});

test('MobileMenu shares the web update action with the desktop settings menu', async () => {
  const documentRef = createDocument();
  const layoutMode = createLayoutMode('mobile');
  const calls = [];
  const updates = {
    registration: null,
    check(manual) { calls.push(['check', manual]); },
    apply() { calls.push(['apply']); }
  };
  await withGlobals({
    document: documentRef,
    window: { app: { initialized: true }, webUpdateManager: updates }
  }, async () => {
    const stateManager = new StateManager({});
    const menu = new MobileMenu({ layoutMode, stateManager });
    const button = stateManager.webUpdateSettingsButton;
    assert.equal(button.parentNode, menu.panel);
    assert.equal(button.hidden, true);

    updates.registration = {};
    stateManager.updateWebUpdateAvailability();
    menu.open();
    assert.equal(button.hidden, false);
    assert.equal(button.textContent, 'Check for updates');
    button.click();
    assert.equal(menu.panel.inert, true);

    menu.open();
    updates.waitingBuild = 'new';
    stateManager.updateWebUpdateAvailability();
    assert.equal(button.textContent, 'Update now');
    button.click();
    assert.equal(menu.panel.inert, true);

    layoutMode.setMode('desktop');
    assert.equal(documentRef.settingsMenu.children[0], button);
    assert.equal(button.listeners.get('click').length, 1);
    assert.deepEqual(calls, [['check', true], ['apply']]);
  });
});

test('MobileMenu uses web file selection when Electron bridge is present but inactive', async () => {
  const documentRef = createDocument();
  const layoutMode = createLayoutMode('mobile');
  const calls = [];
  const dropArea = new FakeElement('div');
  const selectFiles = new FakeElement('span');
  selectFiles.className = 'select-files';
  dropArea.appendChild(selectFiles);
  const uiManager = {
    layoutMode,
    mobileNav: { setView: view => calls.push(view) },
    pipelineManager: {
      fileProcessor: { dropArea }
    }
  };

  await withGlobals({
    document: documentRef,
    window: {
      location: { search: '' },
      electronIntegration: {
        isElectron: false,
        isElectronEnvironment: () => false,
        processAudioFiles() {
          calls.push('electronProcessAudioFiles');
        }
      }
    }
  }, async () => {
    const menu = new MobileMenu(uiManager);
    const processItem = menu.panel.children.find(item => item.textContent === 'Process Audio Files with Effects...');
    processItem.click();

    assert.deepEqual(calls, ['effects']);
    assert.equal(selectFiles.clicked, true);

    window.location.origin = 'https://appassets.androidplatform.net';
    window.effetuneAndroid = { postMessage() {} };
    dropArea.scrollIntoView = () => calls.push('scroll');
    selectFiles.closest = () => dropArea;
    selectFiles.addEventListener('click', () => calls.push('choose'));
    processItem.click();
    assert.deepEqual(calls, ['effects', 'effects', 'choose']);
  });
});

test('MobileMenu applies translated labels to settings actions', async () => {
  const documentRef = createDocument();
  const layoutMode = createLayoutMode('mobile');
  const labels = {
    'menu.settings': 'Translated Settings',
    'menu.file.openMusicFile': 'Translated Open',
    'menu.file.processAudioFiles': 'Translated Process',
    'dialog.config.title': 'Translated Config',
    'dialog.audioConfig.title': 'Translated Audio',
    'menu.settings.performanceBenchmark': 'Translated Benchmark',
    'menu.settings.frequencyResponseMeasurement': 'Translated Measurement',
    'ui.resetButton': 'Translated Reset',
    'ui.shareButton': 'Translated Share',
    'ui.whatsThisApp': 'Translated Whats',
    'tour.menu': 'Translated Tour'
  };
  const uiManager = {
    layoutMode,
    t(key) {
      return labels[key] ?? key;
    },
    startOnboardingTour() {
      uiManager.tourStarts = (uiManager.tourStarts || 0) + 1;
    }
  };

  await withGlobals({
    document: documentRef,
    window: { location: { search: '' } }
  }, async () => {
    const menu = new MobileMenu(uiManager);
    assert.equal(menu.button.title, 'Translated Settings');
    assert.equal(menu.button.attributes['aria-label'], 'Translated Settings');
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Open'), true);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Process'), true);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Config'), true);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Audio'), true);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Benchmark'), true);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Share'), true);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Whats'), true);
    const tourItem = menu.panel.children.find(item => item.textContent === 'Translated Tour');
    assert.ok(tourItem);
    menu.open();
    tourItem.click();
    assert.equal(uiManager.tourStarts, 1);
    assert.equal(menu.panel.classList.contains('mobile-open'), false);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Measurement'), true);
    assert.equal(menu.panel.children.some(item => item.textContent === 'Translated Reset'), true);

    labels['dialog.config.title'] = 'Updated Config';
    menu.updateLabels();
    assert.equal(menu.panel.children.some(item => item.textContent === 'Updated Config'), true);
  });
});
