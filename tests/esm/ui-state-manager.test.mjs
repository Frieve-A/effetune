import assert from 'node:assert/strict';
import test from 'node:test';

import { StateManager } from '../../js/ui/state-manager.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

function createElement(id, calls, documentRef) {
  return {
    id,
    textContent: '',
    hidden: false,
    title: '',
    attributes: new Map(),
    listeners: new Map(),
    classList: {
      classes: new Set(),
      toggles: [],
      toggle(className, enabled) {
        calls.push(['toggleClass', id, className, enabled]);
        this.toggles.push([className, enabled]);
        if (enabled === undefined) {
          if (this.classes.has(className)) {
            this.classes.delete(className);
          } else {
            this.classes.add(className);
          }
          return;
        }
        if (enabled) {
          this.classes.add(className);
        } else {
          this.classes.delete(className);
        }
      },
      add(className) {
        calls.push(['addClass', id, className]);
        this.classes.add(className);
      },
      remove(className) {
        calls.push(['removeClass', id, className]);
        this.classes.delete(className);
      },
      contains(className) {
        return this.classes.has(className);
      }
    },
    addEventListener(type, listener) {
      calls.push(['addEventListener', id, type]);
      this.listeners.set(type, listener);
    },
    setAttribute(name, value) {
      calls.push(['setAttribute', id, name, value]);
      this.attributes.set(name, value);
    },
    getAttribute(name) {
      return this.attributes.get(name);
    },
    contains(node) {
      for (let current = node; current; current = current.parentNode) {
        if (current === this) return true;
      }
      return false;
    },
    focus() {
      documentRef.activeElement = this;
    },
    checkVisibility() {
      return !this.hidden;
    },
    click(detail = 1) {
      return this.listeners.get('click')?.({ target: this, detail });
    }
  };
}

function createDocument(calls) {
  const elements = new Map();
  const menuItemIds = [
    'configSettingsButton',
    'tourSettingsButton',
    'audioConfigSettingsButton',
    'benchmarkSettingsButton',
    'measurementSettingsButton',
    'backupRestoreSettingsButton',
    'resetAudioSettingsButton',
    'webUpdateSettingsButton',
    'installAppButton',
    'privacyPolicySettingsButton'
  ];
  const documentRef = {
    elements,
    activeElement: null,
    getElementById(id) {
      calls.push(['getElementById', id]);
      return elements.get(id) ?? null;
    },
    addEventListener(type, listener) {
      calls.push(['document.addEventListener', type, typeof listener]);
    }
  };
  for (const id of [
    'errorDisplay', 'resetButton', 'shareButton', 'sampleRate',
    'settingsMenuButton', 'settingsMenu', 'installAppElement', ...menuItemIds
  ]) {
    elements.set(id, createElement(id, calls, documentRef));
  }
  const menu = elements.get('settingsMenu');
  const menuItems = menuItemIds.map(id => elements.get(id));
  for (const item of [elements.get('installAppElement'), ...menuItems]) item.parentNode = menu;
  menu.querySelectorAll = () => menuItems.filter(item => !item.disabled);
  return documentRef;
}

async function withStateGlobals(options, callback) {
  const calls = [];
  const documentRef = createDocument(calls);
  const windowListeners = new Map();
  const windowRef = {
    electronAPI: options.electronAPI,
    electronIntegration: options.electronIntegration,
    app: options.app,
    uiManager: options.uiManager,
    HTMLInstallElement: options.HTMLInstallElement,
    matchMedia: options.matchMedia,
    location: {
      reload() {
        calls.push(['reload']);
      }
    },
    addEventListener(type, listener) {
      calls.push(['window.addEventListener', type, typeof listener]);
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(listener);
    },
    dispatchEvent(event) {
      const type = typeof event === 'string' ? event : event.type;
      for (const listener of windowListeners.get(type) || []) {
        listener(event);
      }
    }
  };
  if (!('HTMLInstallElement' in options)) {
    delete windowRef.HTMLInstallElement;
  }
  if (!options.matchMedia) {
    delete windowRef.matchMedia;
  }
  await withGlobals({
    document: documentRef,
    window: windowRef,
    navigator: { userAgent: options.userAgent ?? 'Mozilla/5.0' },
    console: {
      ...console,
      error(...args) {
        calls.push(['console.error', ...args]);
      }
    }
  }, async () => callback({ calls, documentRef, windowRef }));
}

test('the web update menu reflects readiness and runs the matching update action', async () => {
  await withStateGlobals({ app: { initialized: true } }, async ({ windowRef }) => {
    const manager = new StateManager({});
    const button = manager.webUpdateSettingsButton;
    assert.equal(button.hidden, true);
    const actions = [];
    windowRef.webUpdateManager = {
      registration: {}, busy: false, waitingBuild: null,
      check(manual) { actions.push(['check', manual]); },
      apply() { actions.push(['apply']); }
    };
    manager.updateWebUpdateAvailability();
    assert.equal(button.hidden, false);
    assert.equal(button.disabled, false);
    assert.equal(button.textContent, 'Check for updates');
    await button.click();
    windowRef.webUpdateManager.waitingBuild = 'new';
    manager.updateLabels();
    assert.equal(button.textContent, 'Update now');
    await button.click();
    assert.deepEqual(actions, [['check', true], ['apply']]);
    windowRef.webUpdateManager.busy = true;
    manager.updateWebUpdateAvailability();
    assert.equal(button.disabled, true);
    windowRef.electronAPI = {};
    manager.updateWebUpdateAvailability();
    assert.equal(button.hidden, true);
  });
});

test('the privacy policy menu item is shown only on the Android host and opens the policy page', async () => {
  await withStateGlobals({ app: { initialized: true } }, async ({ windowRef }) => {
    const manager = new StateManager({});
    const button = manager.privacyPolicySettingsButton;
    assert.equal(button.hidden, true);
    const opened = [];
    windowRef.open = (...args) => opened.push(args);
    windowRef.location.origin = 'https://appassets.androidplatform.net';
    windowRef.effetuneAndroid = { postMessage() {} };
    manager.updateLabels();
    assert.equal(button.hidden, false);
    assert.equal(button.textContent, 'Privacy Policy');
    await button.click();
    assert.deepEqual(opened, [['https://effetune.frieve.com/docs/android-privacy.html', '_blank']]);
  });
});

test('constructor labels the settings gear as Settings in Electron environments detected by preload API', async () => {
  await withStateGlobals({ electronAPI: {} }, async ({ calls, documentRef }) => {
    const manager = new StateManager({ audioContext: { sampleRate: 48000 } });

    assert.equal(manager.resetButton.hidden, true);
    assert.equal(manager.settingsMenuButton.title, 'Settings');
    assert.equal(manager.settingsMenuButton.getAttribute('aria-label'), 'Settings');
    assert.equal(manager.settingsMenu.hidden, false);
    assert.equal(manager.benchmarkSettingsButton.hidden, true);
    assert.equal(manager.measurementSettingsButton.hidden, true);
    assert.equal(manager.backupRestoreSettingsButton.textContent, 'Backup / Restore');
    assert.equal(documentRef.elements.get('settingsMenuButton').listeners.has('click'), true);
    assert.ok(calls.some(call => call[0] === 'addEventListener' && call[1] === 'settingsMenuButton'));
  });
});

test('constructor recognizes Electron integration and user agent detection paths', async () => {
  await withStateGlobals({
    electronIntegration: { isElectronEnvironment: () => true }
  }, async ({ documentRef }) => {
    new StateManager({});
    assert.equal(documentRef.elements.get('settingsMenuButton').title, 'Settings');
    assert.equal(documentRef.elements.get('settingsMenu').hidden, false);
    assert.equal(documentRef.elements.get('benchmarkSettingsButton').hidden, true);
    assert.equal(documentRef.elements.get('measurementSettingsButton').hidden, true);
  });

  await withStateGlobals({
    userAgent: 'Mozilla/5.0 electron/30.0'
  }, async ({ documentRef }) => {
    new StateManager({});
    assert.equal(documentRef.elements.get('settingsMenuButton').title, 'Settings');
    assert.equal(documentRef.elements.get('settingsMenu').hidden, false);
    assert.equal(documentRef.elements.get('benchmarkSettingsButton').hidden, true);
    assert.equal(documentRef.elements.get('measurementSettingsButton').hidden, true);
  });
});

test('Android shows the benchmark and measurement and opens the bundled benchmark page', async () => {
  await withStateGlobals({}, async ({ windowRef }) => {
    windowRef.location.origin = 'https://appassets.androidplatform.net';
    windowRef.location.href = '';
    windowRef.effetuneAndroid = { postMessage() {} };
    const manager = new StateManager({});
    assert.equal(manager.benchmarkSettingsButton.hidden, false);
    assert.equal(manager.measurementSettingsButton.hidden, false);
    manager.benchmarkSettingsButton.click();
    assert.equal(windowRef.location.href, 'features/effetune_bench.html');
  });
});

test('settings gear toggles the Electron menu and audio item opens the dialog without changing status text', async () => {
  await withStateGlobals({
    electronIntegration: {
      isElectronEnvironment: () => true,
      showAudioConfigDialog() {}
    }
  }, async ({ calls, documentRef, windowRef }) => {
    windowRef.electronIntegration.showAudioConfigDialog = () => calls.push(['showAudioConfigDialog']);
    const manager = new StateManager({});
    manager.settingsMenuButton.click();

    assert.equal(manager.settingsMenu.classList.contains('show'), true);
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), []);

    manager.audioConfigSettingsButton.click();
    assert.equal(manager.settingsMenu.classList.contains('show'), false);
    assert.equal(documentRef.elements.get('errorDisplay').textContent, '');
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), [['showAudioConfigDialog']]);
  });

  await withStateGlobals({
    electronAPI: {},
    electronIntegration: {
      showAudioConfigDialog() {}
    },
    uiManager: {
      t(key) {
        return key;
      }
    }
  }, async ({ calls, documentRef, windowRef }) => {
    windowRef.electronIntegration.showAudioConfigDialog = () => calls.push(['showAudioConfigDialog']);
    const manager = new StateManager({});
    manager.settingsMenuButton.click();

    assert.equal(manager.settingsMenu.classList.contains('show'), true);
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), []);

    manager.audioConfigSettingsButton.click();
    assert.equal(manager.settingsMenu.classList.contains('show'), false);
    assert.equal(documentRef.elements.get('errorDisplay').textContent, '');
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), [['showAudioConfigDialog']]);
  });

  await withStateGlobals({
    electronAPI: {},
    electronIntegration: {
      showAudioConfigDialog() {}
    }
  }, async ({ documentRef, windowRef, calls }) => {
    windowRef.electronIntegration.showAudioConfigDialog = () => calls.push(['showAudioConfigDialog']);
    const manager = new StateManager({});
    manager.settingsMenuButton.click();

    assert.equal(manager.settingsMenu.classList.contains('show'), true);
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), []);

    manager.audioConfigSettingsButton.click();
    assert.equal(manager.settingsMenu.classList.contains('show'), false);
    assert.equal(documentRef.elements.get('errorDisplay').textContent, '');
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), [['showAudioConfigDialog']]);
  });
});

test('settings gear always toggles the menu in Electron and hides web-only items', async () => {
  await withStateGlobals({
    electronAPI: {},
    electronIntegration: {
      showAudioConfigDialog() {}
    }
  }, async ({ calls, documentRef, windowRef }) => {
    windowRef.electronIntegration.showAudioConfigDialog = () => calls.push(['showAudioConfigDialog']);
    const manager = new StateManager({});
    windowRef.deferredInstallPrompt = { prompt() {}, userChoice: Promise.resolve({}) };
    manager.updateInstallAvailability();

    manager.settingsMenuButton.click();
    assert.equal(manager.settingsMenu.classList.contains('show'), true);
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), []);
    assert.equal(manager.installAppElement.hidden, true);
    assert.equal(manager.installAppButton.hidden, true);
    assert.equal(manager.benchmarkSettingsButton.hidden, true);
    assert.equal(manager.measurementSettingsButton.hidden, true);

    manager.settingsMenuButton.click();
    assert.equal(manager.settingsMenu.classList.contains('show'), false);

    manager.updateLabels();
    assert.equal(documentRef.elements.get('settingsMenu').hidden, false);
  });
});

test('the settings menu focuses an available item from the keyboard and restores focus on close', async () => {
  await withStateGlobals({}, async ({ documentRef }) => {
    const manager = new StateManager({});
    const { settingsMenuButton: trigger, configSettingsButton, tourSettingsButton, audioConfigSettingsButton } = manager;
    configSettingsButton.hidden = true;
    tourSettingsButton.disabled = true;
    trigger.focus();

    trigger.click();
    assert.equal(documentRef.activeElement, trigger);
    manager.closeSettingsMenu();
    trigger.click(0);
    assert.equal(documentRef.activeElement, audioConfigSettingsButton);

    manager.closeSettingsMenu();
    assert.equal(documentRef.activeElement, trigger);
  });
});

test('settings menu reset item reloads the web page with translated and fallback status text', async () => {
  await withStateGlobals({
    uiManager: {
      t(key) {
        return key === 'status.reloading' ? 'Translated reload' : key;
      }
    }
  }, async ({ calls, documentRef }) => {
    const manager = new StateManager({});
    await manager.resetAudioSettingsButton.click();

    assert.equal(documentRef.elements.get('errorDisplay').textContent, 'Translated reload');
    assert.deepEqual(calls.filter(call => call[0] === 'reload'), [['reload']]);
  });

  await withStateGlobals({}, async ({ calls, documentRef }) => {
    const manager = new StateManager({});
    await manager.resetAudioSettingsButton.click();

    assert.equal(documentRef.elements.get('errorDisplay').textContent, 'Reloading...');
    assert.deepEqual(calls.filter(call => call[0] === 'reload'), [['reload']]);
  });
});

test('settings menu reset item reports audioManager reset outcomes without exposing diagnostics', async () => {
  await withStateGlobals({
    uiManager: {
      t(key) {
        return key === 'status.resettingAudio' ? 'Translated reset' : key;
      }
    }
  }, async ({ calls, documentRef }) => {
    const manager = new StateManager({
      reset: async value => {
        calls.push(['audio.reset', value]);
        return '';
      }
    });
    await manager.resetAudioSettingsButton.click();

    assert.deepEqual(calls.filter(call => call[0] === 'audio.reset'), [['audio.reset', null]]);
    assert.equal(documentRef.elements.get('errorDisplay').textContent, '');
    assert.deepEqual(calls.filter(call => call[0] === 'reload'), []);
  });

  await withStateGlobals({
    uiManager: {
      t(key) {
        return key === 'error.audioResetFailed' ? 'Check audio devices and try again' : key;
      }
    }
  }, async ({ calls, documentRef }) => {
    const manager = new StateManager({
      reset: async () => 'Audio Error: reset failed'
    });
    await manager.resetAudioSettingsButton.click();

    assert.equal(documentRef.elements.get('errorDisplay').textContent, 'Check audio devices and try again');
    assert.ok(calls.some(call => call[0] === 'console.error' &&
      call[1] === 'Audio reset failed:' && call[2] === 'Audio Error: reset failed'));
    assert.deepEqual(calls.filter(call => call[0] === 'reload'), []);
  });
});

test('settings menu opens Web audio config when integration is available', async () => {
  await withStateGlobals({
    electronIntegration: {
      isElectronEnvironment: () => false,
      showAudioConfigDialog() {}
    },
    uiManager: {
      t(key) {
        return key;
      }
    }
  }, async ({ calls, documentRef, windowRef }) => {
    windowRef.electronIntegration.showAudioConfigDialog = () => calls.push(['showAudioConfigDialog']);
    const manager = new StateManager({});
    manager.settingsMenuButton.click();
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), []);
    manager.audioConfigSettingsButton.click();

    assert.equal(documentRef.elements.get('errorDisplay').textContent, '');
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), [['showAudioConfigDialog']]);
    assert.deepEqual(calls.filter(call => call[0] === 'reload'), []);
  });
});

test('settings menu dispatches config, tour, audio, feature links, and explicit audio reset', async () => {
  await withStateGlobals({
    electronIntegration: {
      isElectronEnvironment: () => false,
      showAudioConfigDialog() {},
      showConfigDialog() {}
    },
    uiManager: {
      t(key) {
        return key;
      }
    }
  }, async ({ calls, documentRef, windowRef }) => {
    windowRef.electronIntegration.showAudioConfigDialog = () => calls.push(['showAudioConfigDialog']);
    windowRef.electronIntegration.showConfigDialog = () => calls.push(['showConfigDialog']);
    windowRef.uiManager.startOnboardingTour = () => calls.push(['startOnboardingTour']);
    windowRef.location.href = '';
    const audioManager = {
      reset: async value => calls.push(['audio.reset', value])
    };
    const manager = new StateManager(audioManager);

    assert.equal(manager.benchmarkSettingsButton.hidden, false);
    assert.equal(manager.measurementSettingsButton.hidden, false);
    manager.settingsMenuButton.click();
    assert.equal(documentRef.elements.get('settingsMenu').classList.contains('show'), true);

    manager.configSettingsButton.click();
    manager.tourSettingsButton.click();
    manager.audioConfigSettingsButton.click();
    manager.benchmarkSettingsButton.click();
    assert.equal(windowRef.location.href, 'features/effetune_bench.html');
    manager.measurementSettingsButton.click();
    assert.equal(windowRef.location.href, 'features/measurement/measurement.html');
    await manager.resetAudioSettingsButton.click();

    assert.deepEqual(calls.filter(call => call[0] === 'showConfigDialog'), [['showConfigDialog']]);
    assert.deepEqual(calls.filter(call => call[0] === 'startOnboardingTour'), [['startOnboardingTour']]);
    assert.equal(documentRef.elements.get('settingsMenu').classList.contains('show'), false);
    assert.deepEqual(calls.filter(call => call[0] === 'showAudioConfigDialog'), [['showAudioConfigDialog']]);
    assert.deepEqual(calls.filter(call => call[0] === 'audio.reset'), [['audio.reset', null]]);
  });
});

test('feature links delegate navigation so the pipeline can be saved first', async () => {
  const navigations = [];
  await withStateGlobals({
    app: {
      async openFeaturePage(path) {
        navigations.push(path);
      }
    }
  }, async ({ documentRef }) => {
    const manager = new StateManager({});
    await manager.measurementSettingsButton.click();

    assert.deepEqual(navigations, ['features/measurement/measurement.html']);
    assert.equal(documentRef.elements.get('measurementSettingsButton').hidden, false);
  });
});

test('settings labels update from localization keys with fallbacks', async () => {
  await withStateGlobals({
    uiManager: {
      t(key) {
        return ({
          'ui.configAudioButton': 'Translated Config Audio',
          'menu.settings': 'Translated Settings',
          'dialog.config.title': 'Translated Config',
          'tour.menu': 'Translated Tour',
          'dialog.audioConfig.title': 'Translated Audio',
          'menu.settings.performanceBenchmark': 'Translated Benchmark',
          'menu.settings.frequencyResponseMeasurement': 'Translated Measurement',
          'ui.resetButton': 'Translated Reset'
        })[key] ?? key;
      }
    }
  }, async ({ documentRef }) => {
    const manager = new StateManager({});
    assert.equal(manager.resetButton.hidden, true);
    assert.equal(manager.settingsMenuButton.title, 'Translated Settings');
    assert.equal(manager.settingsMenuButton.getAttribute('aria-label'), 'Translated Settings');
    assert.equal(manager.configSettingsButton.textContent, 'Translated Config');
    assert.equal(manager.tourSettingsButton.textContent, 'Translated Tour');
    assert.equal(manager.audioConfigSettingsButton.textContent, 'Translated Audio');
    assert.equal(manager.benchmarkSettingsButton.textContent, 'Translated Benchmark');
    assert.equal(manager.measurementSettingsButton.textContent, 'Translated Measurement');
    assert.equal(manager.resetAudioSettingsButton.textContent, 'Translated Reset');

    window.uiManager.t = key => key;
    manager.updateLabels();
    assert.equal(documentRef.elements.get('settingsMenuButton').title, 'Settings');
    assert.equal(documentRef.elements.get('resetAudioSettingsButton').textContent, 'Reset Audio');
    assert.equal(documentRef.elements.get('tourSettingsButton').textContent, 'Take the tour');
  });

  await withStateGlobals({
    electronAPI: {},
    uiManager: {
      t(key) {
        return key === 'menu.settings' ? 'Translated Settings' : key;
      }
    }
  }, async ({ documentRef }) => {
    const manager = new StateManager({});
    assert.equal(manager.settingsMenuButton.title, 'Translated Settings');
    assert.equal(manager.settingsMenuButton.getAttribute('aria-label'), 'Translated Settings');
    assert.equal(manager.benchmarkSettingsButton.hidden, true);
    assert.equal(manager.measurementSettingsButton.hidden, true);
  });
});

test('install menu item reflects deferred prompt availability and triggers installation', async () => {
  await withStateGlobals({}, async ({ documentRef, windowRef }) => {
    const manager = new StateManager({});
    // No captured prompt yet -> item stays hidden.
    assert.equal(documentRef.elements.get('installAppElement').hidden, true);

    const promptCalls = [];
    windowRef.deferredInstallPrompt = {
      prompt() {
        promptCalls.push('prompt');
      },
      userChoice: Promise.resolve({ outcome: 'accepted' })
    };
    manager.updateInstallAvailability();
    assert.equal(documentRef.elements.get('installAppElement').hidden, true);
    assert.equal(documentRef.elements.get('installAppButton').hidden, false);
    assert.equal(documentRef.elements.get('installAppButton').textContent, 'Install App');

    await manager.installAppButton.click();
    assert.deepEqual(promptCalls, ['prompt']);
    assert.equal(windowRef.deferredInstallPrompt, null);
    assert.equal(documentRef.elements.get('installAppButton').hidden, true);
  });
});

test('install menu item prefers native install element support until installation completes', async () => {
  await withStateGlobals({
    HTMLInstallElement: function HTMLInstallElement() {}
  }, async ({ documentRef, windowRef }) => {
    new StateManager({});

    assert.equal(documentRef.elements.get('installAppElement').hidden, false);
    assert.equal(documentRef.elements.get('installAppButton').hidden, true);

    windowRef.dispatchEvent({ type: 'pwa-install-completed' });
    assert.equal(documentRef.elements.get('installAppElement').hidden, true);
  });
});

test('install menu item falls back to deferred prompt when native install validation fails', async () => {
  await withStateGlobals({
    HTMLInstallElement: function HTMLInstallElement() {}
  }, async ({ documentRef, windowRef }) => {
    const manager = new StateManager({});
    const promptCalls = [];
    windowRef.deferredInstallPrompt = {
      prompt() {
        promptCalls.push('prompt');
      },
      userChoice: Promise.resolve({ outcome: 'accepted' })
    };
    manager.installAppElement.listeners.get('validationstatuschanged')({
      target: { invalidReason: 'install_data_invalid' }
    });

    assert.equal(documentRef.elements.get('installAppElement').hidden, true);
    assert.equal(documentRef.elements.get('installAppButton').hidden, false);

    await manager.installAppButton.click();
    assert.deepEqual(promptCalls, ['prompt']);
  });
});

test('install menu item stays hidden in Electron environments', async () => {
  await withStateGlobals({ electronAPI: {} }, async ({ documentRef, windowRef }) => {
    const manager = new StateManager({});
    windowRef.deferredInstallPrompt = { prompt() {}, userChoice: Promise.resolve({}) };
    manager.updateInstallAvailability();
    assert.equal(documentRef.elements.get('installAppElement').hidden, true);
  });
});

test('setError and clearError update visible UI state', async () => {
  await withStateGlobals({}, async ({ calls, documentRef }) => {
    const manager = new StateManager({});

    manager.setError('Failure', true);
    assert.equal(documentRef.elements.get('errorDisplay').textContent, 'Failure');
    assert.deepEqual(calls.filter(call => call[0] === 'toggleClass').at(-1), [
      'toggleClass',
      'errorDisplay',
      'error-message',
      true
    ]);

    manager.setError('Info', false);
    assert.equal(documentRef.elements.get('errorDisplay').textContent, 'Info');
    assert.deepEqual(calls.filter(call => call[0] === 'toggleClass').at(-1), [
      'toggleClass',
      'errorDisplay',
      'error-message',
      false
    ]);

    manager.clearError();
    assert.equal(documentRef.elements.get('errorDisplay').textContent, '');
    assert.equal(documentRef.elements.get('errorDisplay').classList.contains('error-message'), false);
  });
});

test('restored measurements refresh open consumers without redesigning the pipeline', async () => {
  await withStateGlobals({}, async () => {
    const refreshes = [];
    const pipelineUpdates = [];
    const manager = new StateManager({
      pipeline: [
        { name: 'Room EQ', _refreshMeasurements: schedule => refreshes.push(['Room EQ', schedule]) },
        { name: 'Crosstalk Cancellation', _refreshMeasurements: schedule => refreshes.push(['Crosstalk Cancellation', schedule]) },
        { name: 'Volume', _refreshMeasurements: schedule => refreshes.push(['Volume', schedule]) }
      ],
      updatePipeline: () => pipelineUpdates.push('update')
    });

    await manager.refreshMeasurementConsumers();

    assert.deepEqual(refreshes, [['Room EQ', false], ['Crosstalk Cancellation', false]]);
    assert.deepEqual(pipelineUpdates, []);
  });
});
