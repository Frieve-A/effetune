const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
const fileAccess = require('../../electron/file-access.cjs');
const { EventEmitter } = require('node:events');
const {
  LIBRARY_PLAYBACK_CHANNELS,
  registerLibraryServiceIpc
} = require('../../electron/library-service-coordinator.cjs');

const {
  createTempDir,
  loadFreshModule,
  withPatchedPropertyAsync
} = require('../helpers/cjs-module-utils.cjs');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function withModuleLoadStubAsync(stubs, callback) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) {
      return stubs[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return await callback();
  } finally {
    Module._load = originalLoad;
  }
}

function createIpcMain() {
  return {
    handlers: new Map(),
    listeners: new Map(),
    handle(channel, handler) {
      this.handlers.set(channel, handler);
    },
    on(channel, listener) {
      this.listeners.set(channel, listener);
    }
  };
}

function createMainWindow(calls, options = {}) {
  const loadFileResults = [...(options.loadFileResults ?? [])];
  const webContents = {
    id: 7, mainFrame: {},
    sent: [],
    inputEvents: [],
    send(channel, ...args) {
      calls.push(['webContents.send', channel, ...args]);
      this.sent.push([channel, ...args]);
    },
    sendInputEvent(event) {
      calls.push(['webContents.sendInputEvent', event]);
      this.inputEvents.push(event);
    },
    executeJavaScript(script) {
      calls.push(['webContents.executeJavaScript', script]);
      if (options.rejectJavaScript) {
        return Promise.reject(options.rejectJavaScriptValue ?? new Error('script failed'));
      }
      return Promise.resolve(options.scriptResult ?? [
        { deviceId: 'mic1', kind: 'audioinput', label: '' },
        { deviceId: 'speaker1', kind: 'audiooutput', label: 'Speaker' },
        { deviceId: 'camera1', kind: 'videoinput', label: 'Camera' }
      ]);
    },
    session: {
      async clearPermissionOverrides(optionsArg) {
        calls.push(['session.clearPermissionOverrides', optionsArg]);
        if (options.rejectPermissionClear) throw new Error('clear failed');
      }
    }
  };

  return {
    webContents,
    reload() {
      calls.push(['window.reload']);
      if (options.throwReload) throw new Error('reload failed');
    },
    loadFile(file, loadOptions) {
      calls.push(loadOptions === undefined
        ? ['window.loadFile', file]
        : ['window.loadFile', file, loadOptions]);
      if (options.throwLoadFile) throw new Error('load failed');
      const next = loadFileResults.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    setMenuBarVisibility(visible) {
      calls.push(['window.setMenuBarVisibility', visible]);
    },
    isDestroyed() {
      return Boolean(options.destroyed);
    },
    isMinimized() {
      return Boolean(options.minimized);
    },
    isVisible() {
      return options.visible !== false;
    },
    destroy() {
      calls.push(['window.destroy']);
    }
  };
}

function menuFromTemplate(template) {
  const convert = item => ({
    ...item,
    submenu: Array.isArray(item.submenu)
      ? { items: item.submenu.map(convert) }
      : item.submenu
  });
  const menu = {
    template,
    items: template.map(convert)
  };
  menu.getMenuItemById = id => {
    const visit = items => {
      for (const item of items) {
        if (item.id === id) return item;
        const nested = item.submenu?.items ? visit(item.submenu.items) : null;
        if (nested) return nested;
      }
      return null;
    };
    return visit(menu.items);
  };
  return menu;
}

function clickMenu(menu) {
  for (const section of menu.template) {
    for (const item of section.submenu || []) {
      if (typeof item.click === 'function') {
        item.click(item);
      }
    }
  }
}

function createMenuState() {
  return {
    'menu.file': { label: 'File X' },
    'file.save': { label: 'Save X', enabled: false },
    'file.openMusicFile': { label: 'Open X', enabled: true },
    'file.backupRestore': { label: 'Backup X', enabled: true },
    'menu.edit': { label: 'Edit X' },
    'edit.undo': { label: 'Undo X', enabled: false },
    'menu.view': { label: 'View X' },
    'view.visualizer': { label: 'Visualizer X', enabled: false },
    'view.browser': { label: 'Browser X' },
    'view.pipelineAnalyzer': { label: 'Analyzer X', checked: true },
    'view.visualizerFeed': { label: 'Feed X' },
    'menu.settings': { label: 'Settings X' },
    'menu.help': { label: 'Help X' },
    unknown: { label: 'Ignored' }
  };
}

function createHarness(options = {}) {
  const calls = [];
  const ipcMain = createIpcMain();
  const tempDir = fs.realpathSync(createTempDir('effetune-ipc-handlers'));
  let mainWindow = Object.prototype.hasOwnProperty.call(options, 'mainWindow')
    ? options.mainWindow
    : createMainWindow(calls, options.mainWindowOptions);
  ipcMain.fileEvent = () => ({ sender: mainWindow.webContents, senderFrame: mainWindow.webContents.mainFrame });
  let applicationMenu = null;
  let triggerClose = options.triggerClose ?? (() => calls.push(['triggerClose']));
  let updateTrayMenuTemplate = options.updateTrayMenuTemplate ?? (template => calls.push(['updateTrayMenuTemplate', template]));
  const statusQueue = [...(options.microphoneStatuses ?? ['granted'])];
  const shellFailures = [...(options.shellFailures ?? [])];
  const savePipelineResults = [...(options.savePipelineResults ?? [])];

  const electron = {
    app: {
      getPath(name) {
        calls.push(['app.getPath', name]);
        return path.join(tempDir, name);
      },
      setLoginItemSettings(settings) {
        calls.push(['app.setLoginItemSettings', settings]);
        if (options.throwSetLoginItemSettings) {
          throw new Error('login item update failed');
        }
      },
      relaunch(optionsArg) {
        calls.push(['app.relaunch', optionsArg]);
        if (options.throwRelaunch) throw new Error('relaunch failed');
      },
      exit(code) {
        calls.push(['app.exit', code]);
        if (options.throwExit) throw new Error('exit failed');
      },
      quit() {
        calls.push(['app.quit']);
      }
    },
    clipboard: {
      text: 'clipboard text',
      readText() {
        return this.text;
      },
      writeText(text) {
        this.text = text;
      }
    },
    ipcMain,
    screen: {
      getAllDisplays() {
        return [{ id: 1, label: 'Display', scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }];
      }
    },
    shell: {
      async openExternal(url) {
        calls.push(['shell.openExternal', url]);
        const next = shellFailures.shift();
        if (next) throw next;
      }
    },
    systemPreferences: {
      async getMediaAccessStatus(kind) {
        calls.push(['systemPreferences.getMediaAccessStatus', kind]);
        const next = statusQueue.length ? statusQueue.shift() : 'granted';
        if (next instanceof Error) throw next;
        return next;
      },
      async askForMediaAccess(kind) {
        calls.push(['systemPreferences.askForMediaAccess', kind]);
        if (options.askMediaResult instanceof Error) throw options.askMediaResult;
        return options.askMediaResult ?? true;
      }
    },
    Menu: {
      buildFromTemplate(template) {
        calls.push(['Menu.buildFromTemplate', template]);
        if (options.throwBuildMenu) throw new Error('build menu failed');
        return menuFromTemplate(template);
      },
      setApplicationMenu(menu) {
        calls.push(['Menu.setApplicationMenu', menu]);
        if (options.throwSetMenu) throw new Error('set menu failed');
        applicationMenu = menu;
      },
      getApplicationMenu() {
        calls.push(['Menu.getApplicationMenu']);
        if (options.throwGetMenu) throw new Error('get menu failed');
        return applicationMenu;
      }
    }
  };

  const constants = {
    AUTO_RESTART_FLAG: '--auto-restart',
    setMainWindow(window) {
      mainWindow = window;
    },
    getMainWindow() {
      return mainWindow;
    },
    getWindowState() {
      return {};
    },
    getIsFirstLaunch() {
      return options.isFirstLaunch ?? true;
    },
    getCommandLinePresetFile() {
      return Object.hasOwn(options, 'commandLinePresetFile') ? options.commandLinePresetFile : 'startup.effetune_preset';
    },
    setCommandLinePresetFile(value) { options.commandLinePresetFile = value; },
    getCommandLineMusicFiles() { return options.commandLineMusicFiles || []; },
    clearCommandLineMusicFiles() { options.commandLineMusicFiles = []; },
    setAppConfig(config) {
      calls.push(['constants.setAppConfig', config]);
    },
    getAppVersion() {
      return options.appVersion ?? '1.2.3';
    },
    clearCloseTimeout() {
      calls.push(['constants.clearCloseTimeout']);
    },
    getTriggerClose() {
      return triggerClose;
    },
    getUpdateTrayMenuTemplate() {
      return updateTrayMenuTemplate;
    },
    setUpdateTrayMenuTemplate(fn) {
      updateTrayMenuTemplate = fn;
    }
  };

  const config = {
    loadConfig() {
      calls.push(['config.loadConfig']);
      if (options.throwLoadConfig) throw new Error('load config failed');
      return options.config ?? { autoLaunch: false, keep: true };
    },
    saveConfig(configArg) {
      calls.push(['config.saveConfig', configArg]);
      if (options.throwSaveConfig) throw new Error('save config failed');
      return options.saveConfigResult ?? true;
    }
  };

  const fileHandlers = {
    getUserDataPath() {
      calls.push(['fileHandlers.getUserDataPath']);
      return tempDir;
    },
    joinPaths(basePath, ...parts) {
      calls.push(['fileHandlers.joinPaths', basePath, ...parts]);
      return path.join(basePath, ...parts);
    },
    fileExists(filePath) {
      calls.push(['fileHandlers.fileExists', filePath]);
      return fs.existsSync(filePath);
    },
    async showSaveDialog(dialogOptions) {
      calls.push(['fileHandlers.showSaveDialog', dialogOptions]);
      return { canceled: false, filePath: 'save.wav' };
    },
    async showOpenDialog(dialogOptions) {
      calls.push(['fileHandlers.showOpenDialog', dialogOptions]);
      return { canceled: false, filePaths: ['open.wav'] };
    },
    async openPlaybackSelection() {
      calls.push(['fileHandlers.openPlaybackSelection']);
      return { accepted: true, kind: 'normal', descriptors: [] };
    },
    async saveFile(filePath, content) {
      calls.push(['fileHandlers.saveFile', filePath, content]);
      return { success: true };
    },
    async readFile(filePath) {
      calls.push(['fileHandlers.readFile', filePath]);
      return { success: true, content: 'data' };
    },
    async savePipelineStateToFile(pipelineState, saveOptions) {
      calls.push(saveOptions === undefined
        ? ['fileHandlers.savePipelineStateToFile', pipelineState]
        : ['fileHandlers.savePipelineStateToFile', pipelineState, saveOptions]);
      const next = savePipelineResults.length ? savePipelineResults.shift() : { success: true };
      if (next instanceof Error) throw next;
      return next;
    }
  };

  const main = {
    sendPendingUpdateInfo() {
      calls.push(['main.sendPendingUpdateInfo']);
      if (options.throwSendPendingUpdateInfo) throw new Error('pending failed');
    },
    getPendingUpdateInfo() {
      calls.push(['main.getPendingUpdateInfo']);
      if (options.throwGetPendingUpdateInfo) throw new Error('get pending failed');
      return options.pendingUpdateInfo ?? { version: '2.0.0' };
    },
    async checkForUpdates() {
      calls.push(['main.checkForUpdates']);
      if (options.throwCheckForUpdates) throw new Error('check failed');
    },
    async downloadAndInstallUpdate() {
      calls.push(['main.downloadAndInstallUpdate']);
      if (options.throwDownloadUpdate) throw new Error('download failed: internal diagnostic');
    }
  };

  return {
    calls,
    constants,
    electron,
    fileHandlers,
    get applicationMenu() {
      return applicationMenu;
    },
    ipcMain,
    main,
    setMainWindow(window) {
      mainWindow = window;
    },
    setTriggerClose(fn) {
      triggerClose = fn;
    },
    setUpdateTrayMenuTemplate(fn) {
      updateTrayMenuTemplate = fn;
    },
    stubs: {
      electron,
      './constants': constants,
      './config': config,
      './file-handlers': fileHandlers,
      './file-handlers.js': fileHandlers,
      './bounded-file-reader': {
        async readFileBytes(filePath, expectedByteLength) {
          calls.push(['readFileBytes', filePath, expectedByteLength]);
          return new Uint8Array([1, 2, 3]).buffer;
        }
      },
      './main': main,
      ...options.moduleStubs
    },
    tempDir
  };
}

async function withHarness(options, callback) {
  const harness = createHarness(options);
  const timer = (fn, delay) => {
    harness.calls.push(['setTimeout', delay]);
    fn();
    return 1;
  };

  try {
    return await withPatchedPropertyAsync(process, 'windowsStore', options.isMsix ?? false, async () =>
      withPatchedPropertyAsync(process, 'platform', options.platform ?? process.platform, async () =>
        withPatchedPropertyAsync(console, 'error', (...args) => {
          harness.calls.push(['console.error', ...args]);
        }, async () =>
          withPatchedPropertyAsync(global, 'setTimeout', timer, async () =>
            withModuleLoadStubAsync(harness.stubs, async () => {
              loadFreshModule('../../electron/visualizer-feed.js');
              const moduleUnderTest = loadFreshModule('../../electron/ipc-handlers.js');
              return callback({ ...harness, moduleUnderTest });
            })
          )
        )
      )
    );
  } finally {
    fileAccess.clear();
    fs.rmSync(harness.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function invokeAllDelegates(handlers, event) {
  fileAccess.grantWrite('a.txt');
  fileAccess.grantRead('a.bin');
  fileAccess.grantRead('missing');
  assert.deepEqual(await handlers.get('show-save-dialog')(event, { title: 'save' }), { canceled: false, filePath: 'save.wav' });
  assert.deepEqual(await handlers.get('show-open-dialog')(event, { title: 'open' }), { canceled: false, filePaths: ['open.wav'] });
  assert.deepEqual(await handlers.get('open-playback-selection')(event), {
    accepted: true,
    kind: 'normal',
    descriptors: []
  });
  assert.deepEqual(await handlers.get('save-file')(event, 'a.txt', 'content'), { success: true });
  assert.deepEqual(await handlers.get('read-file')(event, 'a.txt'), { success: true, content: 'data' });
  assert.deepEqual(
    [...new Uint8Array(await handlers.get('read-file-bytes')(event, 'a.bin', 3))],
    [1, 2, 3]
  );
  await assert.rejects(
    handlers.get('read-file-bytes')(event, 'a.bin', null),
    error => error?.code === 'ERR_INVALID_EXPECTED_BYTE_LENGTH'
  );
  assert.equal(handlers.get('joinPaths')(event, 'a', 'b', 'c'), path.join('a', 'b', 'c'));
  assert.equal(handlers.get('fileExists')(event, 'missing'), false);
  assert.deepEqual(await handlers.get('save-pipeline-state-to-file')(event, { pipeline: [] }), { success: true });
}

test('background processing status reads Chromium and sender window settings only for the main frame', async () => {
  await withHarness({}, async ({ electron, constants, ipcMain, moduleUnderTest }) => {
    const switchNames = [];
    electron.app.commandLine = { hasSwitch(name) { switchNames.push(name); return true; } };
    moduleUnderTest.registerIpcHandlers();
    const handler = ipcMain.handlers.get('get-background-processing-status');
    const contents = constants.getMainWindow().webContents;
    contents.getBackgroundThrottling = () => false;
    const event = { sender: contents, senderFrame: contents.mainFrame };
    assert.deepEqual(handler(event), {
      rendererBackgroundingDisabled: true, backgroundThrottling: false
    });
    assert.deepEqual(switchNames, ['disable-renderer-backgrounding']);
    assert.throws(() => handler({ sender: contents, senderFrame: {} }), /Only the main window/);
    assert.throws(() => handler({ sender: {}, senderFrame: contents.mainFrame }), /Only the main window/);
    delete contents.getBackgroundThrottling;
    electron.app.commandLine.hasSwitch = () => false;
    assert.deepEqual(handler(event), {
      rendererBackgroundingDisabled: false, backgroundThrottling: null
    });
  });
});

test('background processing status includes desktop power facts for the main frame', async () => {
  await withHarness({}, async ({ electron, ipcMain, moduleUnderTest }) => {
    electron.app.commandLine = { hasSwitch: () => true };
    moduleUnderTest.registerIpcHandlers({ getDesktopPowerStatus: () => ({
      powerSavingOff: true, rendererPid: 77,
      rendererPowerThrottling: { applied: true, pid: 77, controlMask: 1, stateMask: 0 }
    }) });
    const status = ipcMain.handlers.get('get-background-processing-status')(ipcMain.fileEvent());
    assert.deepEqual(status, {
      rendererBackgroundingDisabled: true,
      backgroundThrottling: null,
      powerSavingOff: true,
      rendererPid: 77,
      rendererPowerThrottling: { applied: true, pid: 77, controlMask: 1, stateMask: 0 }
    });
  });
});

test('MSIX config saves preserve preferences without registering login items or downloading NSIS updates', async () => {
  await withHarness({ isMsix: true, platform: 'win32' }, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    assert.deepEqual(await ipcMain.handlers.get('save-config')({}, {
      autoLaunch: true, checkForUpdatesOnStartup: false, startMinimized: true
    }), { success: true });
    assert.deepEqual(await ipcMain.handlers.get('download-update')(), { success: false });
    assert.equal(calls.some(call => call[0] === 'app.setLoginItemSettings'), false);
    assert.equal(calls.some(call => call[0] === 'main.downloadAndInstallUpdate'), false);
    const saved = calls.find(call => call[0] === 'config.saveConfig')[1];
    assert.equal(saved.autoLaunch, true);
    assert.equal(saved.checkForUpdatesOnStartup, false);
    assert.equal(saved.startMinimized, true);
  });
});

test('Windows system links require MSIX, exact URIs and the main renderer frame', async () => {
  for (const options of [
    { isMsix: true, platform: 'win32' },
    { isMsix: false, platform: 'win32' },
    { isMsix: true, platform: 'linux' }
  ]) {
    await withHarness(options, async ({ calls, ipcMain, moduleUnderTest, constants }) => {
      moduleUnderTest.registerIpcHandlers();
      const webContents = constants.getMainWindow().webContents;
      webContents.mainFrame = {};
      const event = { sender: webContents, senderFrame: webContents.mainFrame };
      const open = ipcMain.handlers.get('open-external-url');
      for (const uri of ['ms-settings:startupapps', 'ms-windows-store://downloadsandupdates']) {
        assert.deepEqual(await open(event, uri), { success: options.isMsix && options.platform === 'win32' });
        assert.deepEqual(await open({ ...event, sender: {} }, uri), { success: false });
        assert.deepEqual(await open({ ...event, senderFrame: {} }, uri), { success: false });
        assert.deepEqual(await open({}, uri), { success: false });
        assert.deepEqual(await open(event, `${uri}?extra=1`), { success: false });
      }
      for (const uri of ['ms-settings:privacy', 'ms-windows-store://home', 'MS-SETTINGS:startupapps']) {
        assert.deepEqual(await open(event, uri), { success: false });
      }
      assert.equal(calls.filter(call => call[0] === 'shell.openExternal').length,
        options.isMsix && options.platform === 'win32' ? 2 : 0);
    });
  }
});

test('desktop audio activity accepts only the main frame', async () => {
  await withHarness({}, async ({ ipcMain, moduleUnderTest }) => {
    const activity = [];
    moduleUnderTest.registerIpcHandlers({ onDesktopAudioActivity: active => activity.push(active) });
    const report = ipcMain.listeners.get('desktop-audio-activity');
    const valid = ipcMain.fileEvent();
    report(valid, { processingActive: true, playbackActive: false });
    report(valid, { processingActive: 'true', playbackActive: true });
    report({ sender: valid.sender, senderFrame: {} }, { processingActive: true });
    report({ sender: {}, senderFrame: valid.senderFrame }, { processingActive: true });
    assert.deepEqual(activity, [
      { processingActive: true, playbackActive: false },
      { processingActive: false, playbackActive: true }
    ]);
  });
});

test('prepare-local-playback-source delegates to the main-owned converter', async () => {
  await withHarness({}, async ({ ipcMain, moduleUnderTest }) => {
    const paths = [];
    let result = { success: true, path: 'converted.wav', byteLength: 44, converted: true };
    moduleUnderTest.registerIpcHandlers({
      alacPlaybackSource: { async prepare(filePath) { paths.push(filePath); return result; } }
    });
    const prepare = ipcMain.handlers.get('prepare-local-playback-source');
    fileAccess.grantRead('original.m4a');
    fileAccess.grantRead('another.mp4');
    assert.deepEqual(await prepare(ipcMain.fileEvent(), 'original.m4a'), result);
    result = { success: false, code: 'alacRequiresMacDesktop' };
    assert.deepEqual(await prepare(ipcMain.fileEvent(), 'another.mp4'), result);
    assert.deepEqual(paths, ['original.m4a', 'another.mp4']);
  });
});

test('library M4A playback preparation accepts the resolved file without a file dialog grant', async () => {
  await withHarness({}, async ({ ipcMain, constants, tempDir, moduleUnderTest }) => {
    const playbackPath = path.join(tempDir, 'library.m4a');
    const siblingPath = path.join(tempDir, 'unselected.m4a');
    fs.writeFileSync(playbackPath, 'audio');
    fs.writeFileSync(siblingPath, 'other audio');
    const paths = [];
    const result = { success: true, path: playbackPath, byteLength: 5, converted: false };
    moduleUnderTest.registerIpcHandlers({
      alacPlaybackSource: { async prepare(filePath) { paths.push(filePath); return result; } }
    });
    const coordinator = new EventEmitter();
    coordinator.start = async () => ({ kind: 'inactive' });
    coordinator.resolveSequenceEntrySource = async () => ({ kind: 'electron-file', path: playbackPath });
    const dispose = registerLibraryServiceIpc({
      ipcMain: { ...ipcMain, removeHandler: channel => ipcMain.handlers.delete(channel) },
      coordinator,
      getMainWindow: constants.getMainWindow
    });
    try {
      const event = ipcMain.fileEvent();
      const prepare = ipcMain.handlers.get('prepare-local-playback-source');
      await assert.rejects(prepare(event, playbackPath), /Select this file/);
      assert.deepEqual(paths, []);
      const source = await ipcMain.handlers.get(LIBRARY_PLAYBACK_CHANNELS.resolveSequenceEntrySource)(
        event, { sequenceId: 'sequence-1', entryInstanceId: 'entry-1' }
      );
      assert.deepEqual(await prepare(event, source.path), result);
      assert.deepEqual(paths, [playbackPath]);
      await assert.rejects(prepare(event, siblingPath), /Select this file/);
      assert.throws(() => fileAccess.assertPath(playbackPath, 'write'), /Select this file/);
    } finally {
      dispose();
    }
  });
});

test('startup music admission is awaited, consumed once, and restricted to the main frame', async () => {
  await withHarness({ commandLineMusicFiles: ['first.wav', 'second.flac'] }, async ({
    ipcMain, constants, fileHandlers, moduleUnderTest
  }) => {
    moduleUnderTest.registerIpcHandlers();
    const contents = constants.getMainWindow().webContents;
    contents.mainFrame = {};
    const receive = ipcMain.handlers.get('renderer-ready-for-music-files');
    let resolveAdmission;
    const descriptors = [{ path: 'first.wav', byteLength: 12 }];
    fileHandlers.admitLocalPlaybackPaths = async files => {
      assert.deepEqual(files, ['first.wav', 'second.flac']);
      return new Promise(resolve => { resolveAdmission = resolve; });
    };
    assert.deepEqual(await receive({ sender: {}, senderFrame: contents.mainFrame }), []);
    assert.deepEqual(await receive({ sender: contents, senderFrame: {} }), []);
    const event = { sender: contents, senderFrame: contents.mainFrame };
    let settled = false;
    const pending = receive(event).then(value => { settled = true; return value; });
    await Promise.resolve();
    assert.equal(settled, false);
    assert.deepEqual(await receive(event), []);
    resolveAdmission(descriptors);
    assert.deepEqual(await pending, descriptors);
  });
});

test('registers core handlers and delegates file, config, update, path, and URL work', async () => {
  await withHarness({}, async ({ calls, electron, ipcMain, moduleUnderTest, tempDir }) => {
    const visibleMainWindow = createMainWindow(calls);
    moduleUnderTest.setMainWindow(visibleMainWindow);
    moduleUnderTest.simulateKeyboardShortcut('K', ['control']);
    moduleUnderTest.registerIpcHandlers();

    const { handlers, listeners } = ipcMain;
    for (const channel of [
      'get-file-path',
      'get-file-paths',
      'handle-dropped-files-with-paths',
      'handle-dropped-files',
      'handle-dropped-preset-file',
      'get-application-menu',
      'open-documentation'
    ]) {
      assert.equal(handlers.has(channel), false);
    }
    assert.equal(listeners.has('files-dropped'), false);
    assert.deepEqual(handlers.get('get-window-visibility')(), { hidden: false });
    moduleUnderTest.setMainWindow(createMainWindow(calls, { minimized: true }));
    assert.deepEqual(handlers.get('get-window-visibility')(), { hidden: true });
    moduleUnderTest.setMainWindow(createMainWindow(calls, { visible: false }));
    assert.deepEqual(handlers.get('get-window-visibility')(), { hidden: true });
    moduleUnderTest.setMainWindow(visibleMainWindow);
    assert.equal(handlers.get('get-command-line-preset-file')(), 'startup.effetune_preset');
    assert.equal(handlers.get('get-command-line-preset-file')(), null);
    listeners.get('update-available')({}, { version: '2.0.0' });
    assert.deepEqual(handlers.get('renderer-ready-for-updates')(), { success: true });
    assert.deepEqual(handlers.get('get-update-info')(), { version: '2.0.0' });
    assert.deepEqual(await handlers.get('force-check-for-updates')(), { success: true });
    assert.deepEqual(await handlers.get('download-update')(), { success: true });

    await invokeAllDelegates(handlers, ipcMain.fileEvent());

    assert.equal(await handlers.get('request-microphone-access')(), true);
    assert.deepEqual(await handlers.get('get-audio-devices')(), {
      success: true,
      devices: [
        { deviceId: 'mic1', kind: 'audioinput', label: '' },
        { deviceId: 'speaker1', kind: 'audiooutput', label: 'Speaker' },
        { deviceId: 'camera1', kind: 'videoinput', label: 'Camera' }
      ]
    });

    assert.deepEqual(await handlers.get('save-audio-preferences')({}, { outputDeviceId: 'speaker1' }), { success: true });
    assert.equal(fs.existsSync(path.join(tempDir, 'audio-preferences.json')), true);
    assert.deepEqual(await handlers.get('load-audio-preferences')(), {
      success: true,
      preferences: {
        audioDriver: 'standard',
        inputDeviceId: '__effetune_no_audio_input__',
        midiInputDeviceKey: '',
        midiOutputDeviceKey: '',
        outputDeviceId: 'speaker1',
        inputDeviceLabel: '',
        outputDeviceLabel: '',
        sampleRate: 96000,
        resamplingQuality: 'standard',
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
        outputChannels: 2,
        latencyHint: 'interactive'
      }
    });

    assert.deepEqual(await handlers.get('save-config')({}, { autoLaunch: true }), { success: true });
    assert.deepEqual(await handlers.get('load-config')(), { success: true, config: { autoLaunch: false, keep: true } });
    assert.equal(handlers.get('get-app-version')(), '1.2.3');
    assert.equal(handlers.get('getPath')({}, 'userData'), tempDir);
    assert.equal(handlers.get('getPath')({}, 'documents'), path.join(tempDir, 'documents'));

    assert.deepEqual(await handlers.get('open-external-url')({}, 'docs/intro.md#top'), { success: true });
    assert.deepEqual(await handlers.get('open-external-url')({}, '/docs/'), { success: true });
    assert.deepEqual(await handlers.get('open-external-url')({}, 'https://example.test/page'), { success: true });
    assert.equal(electron.shell.openExternal instanceof Function, true);
    assert.equal(calls.some(call => call[0] === 'app.setLoginItemSettings'), true);
  });
});

test('playlist file adapter publishes atomic writes', async () => {
  await withHarness({}, async ({ ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const targetPath = path.join(tempDir, 'effetune_presets.json');

    const event = ipcMain.fileEvent();
    assert.deepEqual(
      await ipcMain.handlers.get('begin-atomic-file-write')(event, null),
      { success: false, error: 'Invalid atomic file write target.' }
    );
    const begun = await ipcMain.handlers.get('begin-atomic-file-write')(event, targetPath);
    assert.equal(begun.success, true);
    assert.deepEqual(
      await ipcMain.handlers.get('write-atomic-file-chunk')(event, begun.token, '#EXTM3U\n'),
      { success: true }
    );
    assert.equal(fs.existsSync(targetPath), false);
    assert.deepEqual(
      await ipcMain.handlers.get('commit-atomic-file-write')(event, begun.token),
      { success: true }
    );
    assert.equal(fs.readFileSync(targetPath, 'utf8'), '#EXTM3U\n');
  });
});

test('file IPC rejects foreign frames and unselected paths before file operations', async () => {
  await withHarness({}, async ({ ipcMain, moduleUnderTest, calls, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const event = ipcMain.fileEvent();
    const target = path.join(tempDir, 'private.txt');
    fs.writeFileSync(target, 'private');
    for (const channel of ['read-file', 'read-file-bytes', 'read-midi-wrd', 'save-file', 'begin-atomic-file-write', 'fileExists']) {
      const handler = ipcMain.handlers.get(channel);
      for (const denied of [{}, { ...event, sender: {} }, { ...event, senderFrame: {} }]) {
        assert.throws(() => handler(denied, target), /cannot access files/);
      }
      if (channel === 'save-file' || channel === 'begin-atomic-file-write') {
        assert.equal((await handler(event, target)).success, false);
      } else await assert.rejects(async () => handler(event, target), /Select this file/);
    }
    assert.equal(calls.some(call => call[0] === 'fileHandlers.readFile' || call[0] === 'fileHandlers.saveFile'), false);
    const foreignDrop = { ...event, senderFrame: {} };
    const replies = [];
    for (const dropEvent of [foreignDrop, event]) {
      Object.defineProperty(dropEvent, 'returnValue', {
        set(value) { replies.push(value); }
      });
    }
    ipcMain.listeners.get('grant-dropped-file')(foreignDrop, target);
    assert.deepEqual(replies.splice(0), [false]);
    assert.throws(() => fileAccess.assertPath(target, 'read'), /Select this file/);
    ipcMain.listeners.get('grant-dropped-file')(event, target);
    assert.deepEqual(replies.splice(0), [true]);
    ipcMain.listeners.get('grant-dropped-file')(event, 'invalid\0path');
    assert.deepEqual(replies.splice(0), [false]);
    assert.equal((await ipcMain.handlers.get('read-file')(event, target)).success, true);
    assert.equal((await ipcMain.handlers.get('save-file')(event, target, 'changed')).success, false);
  });
});

test('MIDI WRD reads derive the sibling from an authorized MIDI path without granting arbitrary sidecar access', async () => {
  await withHarness({}, async ({ ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const midiPath = path.join(tempDir, 'Song.mid'), wrdPath = path.join(tempDir, 'Song.wrd');
    fs.writeFileSync(midiPath, 'MIDI');
    fs.writeFileSync(wrdPath, 'Lyrics');
    const read = ipcMain.handlers.get('read-midi-wrd'), event = ipcMain.fileEvent();
    await assert.rejects(read(event, midiPath), /Select this file/);
    fileAccess.grantRead(midiPath);
    assert.equal(new TextDecoder().decode(await read(event, midiPath)), 'Lyrics');
    assert.throws(() => fileAccess.assertPath(wrdPath, 'read'), /Select this file/);
  });
});

test('read-track-tags validates the path before artwork and closes both worker pools', async () => {
  const poolCalls = [];
  let artworkError = null;
  class FakeMetadataWorkerPool {
    async parse(request) {
      poolCalls.push(['metadata.parse', request]);
      if (!path.isAbsolute(request.path)) {
        throw Object.assign(new Error('invalid'), { code: 'invalidMetadataRequest' });
      }
      return { title: 'PENIA', artist: 'Frieve-A', album: 'Album', year: 2026, sampleRate: 96000, bitsPerSample: 24, codec: 'FLAC' };
    }
    async close() {
      poolCalls.push(['metadata.close']);
    }
  }
  class FakeArtworkWorkerPool {
    async extract(request) {
      poolCalls.push(['artwork.extract', request.filePath]);
      if (artworkError) throw artworkError;
      return { bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/jpeg', embeddedOffset: null, embeddedLength: 3 };
    }
    async close() {
      poolCalls.push(['artwork.close']);
    }
  }
  await withHarness({
    moduleStubs: {
      './library-metadata-worker-pool.cjs': { MetadataWorkerPool: FakeMetadataWorkerPool },
      './library-artwork-worker-pool.cjs': { ArtworkWorkerPool: FakeArtworkWorkerPool }
    }
  }, async ({ ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const readTrackTags = ipcMain.handlers.get('read-track-tags');
    const filePath = path.join(tempDir, 'penia.flac');
    fileAccess.grantRead(filePath);
    fileAccess.grantRead('relative.flac');

    const tags = await readTrackTags(ipcMain.fileEvent(), filePath);
    assert.deepEqual(tags, {
      title: 'PENIA',
      artist: 'Frieve-A',
      album: 'Album',
      sourceFormat: { sampleRate: 96000, bitsPerSample: 24, codec: 'FLAC' },
      picture: { data: new Uint8Array([1, 2, 3]), format: 'image/jpeg' }
    });
    assert.deepEqual(poolCalls.splice(0), [
      ['metadata.parse', { path: filePath, relativePath: 'penia.flac', skipCovers: true }],
      ['artwork.extract', filePath],
      ['metadata.close'],
      ['artwork.close']
    ]);

    artworkError = new Error('artwork-source-changed');
    assert.equal((await readTrackTags(ipcMain.fileEvent(), filePath)).picture, null);
    poolCalls.length = 0;

    await assert.rejects(readTrackTags(ipcMain.fileEvent(), 'relative.flac'), error => error?.code === 'invalidMetadataRequest');
    assert.deepEqual(poolCalls.map(call => call[0]), ['metadata.parse', 'metadata.close', 'artwork.close']);
  });
});

test('read-replay-gain returns only the ReplayGain values of an authorized file', async () => {
  const replayGain = { trackGainDb: -6.2, trackPeak: 0.98, albumGainDb: null, albumPeak: null };
  const poolCalls = [];
  class FakeMetadataWorkerPool {
    constructor() {
      poolCalls.push(['create']);
    }
    async parse(request) {
      poolCalls.push(['parse', request]);
      return { replayGain };
    }
  }
  await withHarness({
    moduleStubs: { './library-metadata-worker-pool.cjs': { MetadataWorkerPool: FakeMetadataWorkerPool } }
  }, async ({ ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const readReplayGain = ipcMain.handlers.get('read-replay-gain');
    const filePath = path.join(tempDir, 'penia.flac');
    await assert.rejects(readReplayGain(ipcMain.fileEvent(), filePath), /Select this file/);
    assert.deepEqual(poolCalls, []);
    fileAccess.grantRead(filePath);
    assert.deepEqual(await readReplayGain(ipcMain.fileEvent(), filePath), replayGain);
    assert.deepEqual(await readReplayGain(ipcMain.fileEvent(), filePath), replayGain);
    const request = ['parse', { path: filePath, relativePath: 'penia.flac', skipCovers: true, replayGain: true }];
    // One resident pool serves every read.
    assert.deepEqual(poolCalls, [['create'], request, request]);
  });
});

test('save-config preserves Browser settings independently of stale renderer snapshots', async () => {
  const browser = { bookmarks: [{ name: 'Music', url: 'https://example.com/' }], startPage: '' };
  await withHarness({ config: { theme: 'graphite', browser } }, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const result = await ipcMain.handlers.get('save-config')({}, { theme: 'paper', browser: { bookmarks: [] } });
    assert.equal(result.success, true);
    assert.deepEqual(calls.find(call => call[0] === 'config.saveConfig')[1], { theme: 'paper', browser });
  });
});

test('generic configuration saves cannot change network sharing, permissions, or device identities', async () => {
  const networkMusicSharing = { enabled: false, folderIds: ['shared'] };
  await withHarness({ config: { networkMusicDeviceId: 'uuid:stable', networkMusicSharing, upnpAvRemoteControl: false, upnpAvDeviceId: 'uuid:upnp-stable', airPlayReceiver: false, networkOutput: { enabled: false, localTrimMs: 0, targets: [] } } }, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const result = await ipcMain.handlers.get('save-config')({}, {
      language: 'ja', networkMusicDeviceId: 'uuid:changed', networkMusicSharing: { enabled: true, folderIds: ['private'] },
      upnpAvRemoteControl: true, upnpAvDeviceId: 'uuid:changed', airPlayReceiver: true,
      networkOutput: { enabled: true, localTrimMs: 500, targets: [{ id: 'x', type: 'upnp', name: 'x', enabled: true, trimMs: 0 }] }
    });
    assert.equal(result.success, true);
    assert.deepEqual(calls.find(call => call[0] === 'config.saveConfig')[1], {
      language: 'ja', networkMusicDeviceId: 'uuid:stable', networkMusicSharing,
      upnpAvRemoteControl: false, upnpAvDeviceId: 'uuid:upnp-stable', airPlayReceiver: false,
      networkOutput: { enabled: false, localTrimMs: 0, targets: [] }
    });
  });
});

test('save-config keeps a durable config successful when the auto-launch side effect fails', async () => {
  await withHarness({ throwSetLoginItemSettings: true }, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers({
      onConfigSaved: cfg => calls.push(['nativeTheme.apply', cfg])
    });

    const result = await ipcMain.handlers.get('save-config')({}, { autoLaunch: true });

    assert.deepEqual(result, {
      success: true,
      warning: 'Failed to update the auto-launch setting: login item update failed'
    });
    assert.deepEqual(calls.filter(call => call[0] === 'config.saveConfig'), [[
      'config.saveConfig',
      { autoLaunch: true, keep: true }
    ]]);
    assert.deepEqual(calls.filter(call => call[0] === 'constants.setAppConfig'), [[
      'constants.setAppConfig',
      { autoLaunch: true, keep: true }
    ]]);
    assert.equal(calls.some(call =>
      call[0] === 'console.error' &&
      call[1] === 'Config saved, but failed to update the auto-launch setting:'
    ), true);
    assert.deepEqual(calls.find(call => call[0] === 'nativeTheme.apply'), [
      'nativeTheme.apply', { autoLaunch: true, keep: true }
    ]);
    assert.ok(calls.findIndex(call => call[0] === 'nativeTheme.apply') <
      calls.findIndex(call => call[0] === 'app.setLoginItemSettings'));
  });
});

test('save-config applies native chrome only after a successful durable save', async () => {
  for (const options of [{}, { saveConfigResult: false }, { throwSaveConfig: true }]) {
    await withHarness(options, async ({ calls, ipcMain, moduleUnderTest }) => {
      moduleUnderTest.registerIpcHandlers({
        onConfigSaved: cfg => calls.push(['nativeTheme.apply', cfg])
      });
      const result = await ipcMain.handlers.get('save-config')({}, { theme: 'paper' });
      const applied = calls.filter(call => call[0] === 'nativeTheme.apply');
      if (Object.keys(options).length) {
        assert.equal(result.success, false);
        assert.deepEqual(applied, []);
      } else {
        assert.equal(result.success, true);
        assert.deepEqual(applied, [[
          'nativeTheme.apply', { autoLaunch: false, keep: true, theme: 'paper' }
        ]]);
        const position = name => calls.findIndex(call => call[0] === name);
        assert.ok(position('config.saveConfig') < position('constants.setAppConfig'));
        assert.ok(position('constants.setAppConfig') < position('nativeTheme.apply'));
      }
    });
  }
});

test('save-file refuses to write the library folder mirror', async () => {
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const mirrorPath = path.join(tempDir, 'subdir', '..', 'library-folders.json');

    const result = await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), mirrorPath, '{}');

    assert.equal(result.success, false);
    assert.match(result.error, /library-folders\.json/);
    assert.equal(calls.some(call =>
      call[0] === 'fileHandlers.saveFile' &&
      path.resolve(call[1]) === path.resolve(mirrorPath)
    ), false);
  });
});

test('save-file blocks settings-dir writes and Windows alias bypasses of the mirror guard', async () => {
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const saveFileWasCalledFor = filePath => calls.some(call =>
      call[0] === 'fileHandlers.saveFile' &&
      call[1] === filePath
    );
    const deniedPaths = [
      path.join(tempDir, 'library-folders.json'),
      path.join(tempDir, 'library-folders.json') + '::$DATA',
      path.join(tempDir, 'library-folders.json.'),
      path.join(tempDir, 'LIBRAR~1.JSO'),
      path.join(tempDir, 'evil.txt'),
      path.join(tempDir, 'sub', 'library-folders.json')
    ];

    for (const deniedPath of deniedPaths) {
      const result = await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), deniedPath, '{}');
      assert.equal(result.success, false);
      assert.match(result.error, /library-folders\.json/);
      assert.equal(saveFileWasCalledFor(deniedPath), false);
    }

    const presetsPath = path.join(tempDir, 'effetune_presets.json');
    const pluginPresetsPath = path.join(tempDir, 'effetune_plugin_presets.json');
    const playerStatePath = path.join(tempDir, 'player-state.json');
    const outsidePath = path.join(path.dirname(tempDir), `effetune-outside-${path.basename(tempDir)}.txt`);

    assert.deepEqual(await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), presetsPath, '{}'), { success: true });
    assert.deepEqual(await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), pluginPresetsPath, '{}'), { success: true });
    assert.deepEqual(await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), playerStatePath, '{}'), { success: true });
    await assert.rejects(async () => ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), outsidePath, 'outside'), /Select this file/);
    fileAccess.grantWrite(outsidePath);
    assert.deepEqual(await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), outsidePath, 'outside'), { success: true });
    assert.equal(saveFileWasCalledFor(presetsPath), true);
    assert.equal(saveFileWasCalledFor(pluginPresetsPath), true);
    assert.equal(saveFileWasCalledFor(playerStatePath), true);
    assert.equal(saveFileWasCalledFor(outsidePath), true);
  });
});

test('save-file canonicalizes an existing settings ancestor for missing nested targets', async () => {
  await withHarness({ platform: 'linux' }, async ({ calls, ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const resolvedSettingsDir = path.resolve(tempDir);
    const canonicalSettingsDir = path.join(
      path.dirname(resolvedSettingsDir),
      `canonical-${path.basename(resolvedSettingsDir)}`
    );
    const missingPath = path.join(tempDir, 'missing', 'nested', 'library-folders.json');
    const originalRealpathSync = fs.realpathSync;

    await withPatchedPropertyAsync(fs, 'realpathSync', filePath => {
      const resolvedPath = path.resolve(filePath);
      if (resolvedPath === resolvedSettingsDir) return canonicalSettingsDir;
      if (resolvedPath.startsWith(`${resolvedSettingsDir}${path.sep}`)) {
        const error = new Error(`ENOENT: no such file or directory, realpath '${filePath}'`);
        error.code = 'ENOENT';
        throw error;
      }
      return originalRealpathSync(filePath);
    }, async () => {
      const result = await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), missingPath, '{}');
      assert.equal(result.success, false);
      assert.match(result.error, /library-folders\.json/);
      assert.equal(calls.some(call => call[0] === 'fileHandlers.saveFile'), false);
    });
  });
});

test('save-file canonicalizes a missing settings directory from its existing ancestor', async () => {
  await withHarness({ platform: 'linux' }, async ({ calls, ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const resolvedSettingsDir = path.resolve(tempDir);
    const resolvedSettingsParent = path.dirname(resolvedSettingsDir);
    const canonicalSettingsParent = path.join(
      path.dirname(resolvedSettingsParent),
      `canonical-${path.basename(resolvedSettingsParent)}`
    );
    const missingPath = path.join(tempDir, 'missing', 'nested', 'library-folders.json');
    const originalRealpathSync = fs.realpathSync;

    await withPatchedPropertyAsync(fs, 'realpathSync', filePath => {
      const resolvedPath = path.resolve(filePath);
      if (resolvedPath === resolvedSettingsParent) return canonicalSettingsParent;
      if (resolvedPath === resolvedSettingsDir || resolvedPath.startsWith(`${resolvedSettingsDir}${path.sep}`)) {
        const error = new Error(`ENOENT: no such file or directory, realpath '${filePath}'`);
        error.code = 'ENOENT';
        throw error;
      }
      return originalRealpathSync(filePath);
    }, async () => {
      const result = await ipcMain.handlers.get('save-file')(ipcMain.fileEvent(), missingPath, '{}');
      assert.equal(result.success, false);
      assert.match(result.error, /library-folders\.json/);
      assert.equal(calls.some(call => call[0] === 'fileHandlers.saveFile'), false);
    });
  });
});

test('IPC handlers recover from update, permission, config, preference, relaunch, and close failures', async () => {
  await withHarness({
    platform: 'linux',
    throwGetPendingUpdateInfo: true,
    throwCheckForUpdates: true,
    throwDownloadUpdate: true,
    throwLoadConfig: true,
    throwRelaunch: true,
    savePipelineResults: [{ success: false, error: 'save failed' }, new Error('save threw')],
    shellFailures: [new Error('open failed')],
    microphoneStatuses: [new Error('status failed'), 'prompt', 'prompt'],
    askMediaResult: false
  }, async ({ calls, constants, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const { handlers, listeners } = ipcMain;

    assert.equal(handlers.get('get-update-info')(), null);
    assert.deepEqual(await handlers.get('force-check-for-updates')(), { success: false, error: 'check failed' });
    assert.deepEqual(await handlers.get('download-update')(), { success: false });
    assert.deepEqual(await handlers.get('open-external-url')({}, 'bad'), { success: false, error: 'open failed' });
    assert.deepEqual(await handlers.get('load-config')(), { success: false, error: 'load config failed' });
    assert.deepEqual(await handlers.get('request-microphone-access')(), true);

    assert.deepEqual(await handlers.get('clear-microphone-permission')(), { success: false, error: 'status failed' });
    assert.deepEqual(await handlers.get('clear-microphone-permission')(), { success: true });
    constants.setMainWindow(null);
    assert.deepEqual(await handlers.get('clear-microphone-permission')(), { success: false, error: 'Main window not available' });
    assert.deepEqual(await handlers.get('reload-window')(), { success: false, error: 'Main window not available' });
    assert.deepEqual(await handlers.get('navigate-to-main')(), { success: false, error: 'Main window not available' });
    assert.deepEqual(await handlers.get('load-preset-from-tray')({}, 'Preset'), { success: false, error: 'Main window not available' });

    const fallbackWin = createMainWindow(calls);
    constants.setMainWindow(fallbackWin);
    let triggerCount = 0;
    constants.clearCloseTimeout();
    constants.setMainWindow(fallbackWin);
    listeners.get('pipeline-state-for-close')({}, { name: 'first' });
    await Promise.resolve();
    listeners.get('pipeline-state-for-close')({}, { name: 'second' });
    await Promise.resolve();
    constants.setMainWindow(fallbackWin);
    moduleUnderTest.setMainWindow(fallbackWin);
    constants.getTriggerClose = () => {
      triggerCount++;
      throw new Error('trigger failed');
    };
    listeners.get('pipeline-state-for-close')({}, { name: 'third' });
    await Promise.resolve();
    assert.equal(triggerCount > 0, true);
    assert.equal(calls.some(call => call[0] === 'window.destroy'), true);

    assert.throws(() => handlers.get('relaunch-app')(), /relaunch failed/);

    constants.setMainWindow(null);
  });
});

test('IPC handlers manage stable-ID menu state, tray presets, and default menu creation', async () => {
  await withHarness({}, async ({ calls, constants, electron, ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const { handlers } = ipcMain;

    const updateResult = handlers.get('update-application-menu')({}, createMenuState());
    assert.deepEqual(updateResult, { success: true });
    const translatedMenu = electron.Menu.getApplicationMenu();
    assert.equal(translatedMenu.template[2].submenu[6].accelerator, 'CommandOrControl+E');
    assert.equal(translatedMenu.template[2].submenu[7].accelerator, 'CommandOrControl+L');
    assert.equal(translatedMenu.template[2].submenu[8].accelerator, 'CommandOrControl+Shift+V');
    assert.equal(translatedMenu.template[2].submenu[8].enabled, false);
    assert.equal(translatedMenu.getMenuItemById('view.pipelineAnalyzer').type, 'checkbox');
    assert.equal(translatedMenu.getMenuItemById('view.pipelineAnalyzer').checked, true);
    assert.equal(translatedMenu.getMenuItemById('file.save').label, 'Save X');
    assert.equal(translatedMenu.getMenuItemById('file.save').enabled, false);
    assert.equal(translatedMenu.getMenuItemById('file.saveAs').label, 'Save As...');
    assert.equal(translatedMenu.getMenuItemById('file.backupRestore').label, 'Backup X');
    assert.equal(translatedMenu.getMenuItemById('file.doubleBlindTest').enabled, false);
    assert.equal(translatedMenu.getMenuItemById('unknown'), null);
    assert.deepEqual(
      translatedMenu.template.map(section => ({
        id: section.id,
        submenu: section.submenu.map(menuItem => menuItem.type === 'separator'
          ? 'separator'
          : menuItem.id)
      })),
      [
        {
          id: 'menu.file',
          submenu: [
            'file.save', 'file.saveAs', 'separator', 'file.openMusicFile',
            'file.addMusicFolder', 'file.rescanLibrary', 'file.processAudioFiles',
            'separator', 'file.exportPreset', 'file.importPreset', 'file.backupRestore', 'separator',
            'file.doubleBlindTest', 'separator', 'file.quit'
          ]
        },
        {
          id: 'menu.edit',
          submenu: [
            'edit.undo', 'edit.redo', 'separator', 'edit.cut', 'edit.copy',
            'edit.paste', 'separator', 'edit.delete', 'edit.selectAll'
          ]
        },
        {
          id: 'menu.view',
          submenu: [
            'view.reload', 'separator', 'view.resetZoom', 'view.zoomIn',
            'view.zoomOut', 'separator', 'view.effectPipeline',
            'view.musicLibrary', 'view.visualizer', 'view.browser', 'view.pipelineAnalyzer',
            'view.visualizerFeed', 'separator', 'toggle-fullscreen', 'view.miniPlayer'
          ]
        },
        {
          id: 'menu.settings',
          submenu: [
            'settings.config', 'settings.remoteControl', 'settings.audioDevices', 'settings.pluginHost',
            'settings.performanceBenchmark', 'settings.frequencyResponseMeasurement', 'settings.roomTuning'
          ]
        },
        {
          id: 'menu.help',
          submenu: ['help.help', 'help.tour', 'help.discord', 'help.support', 'help.diagnostics', 'separator', 'help.about']
        }
      ]
    );
    assert.equal(translatedMenu.getMenuItemById('file.quit').role, 'quit');
    assert.equal(translatedMenu.getMenuItemById('toggle-fullscreen').role, 'togglefullscreen');
    assert.equal(translatedMenu.getMenuItemById('view.reload').accelerator, 'CommandOrControl+R');
    assert.equal(translatedMenu.getMenuItemById('view.browser').label, 'Browser X');
    assert.equal(translatedMenu.getMenuItemById('view.miniPlayer').accelerator, 'CommandOrControl+Shift+M');
    assert.equal(translatedMenu.getMenuItemById('view.visualizerFeed').label, 'Feed X');
    // A single display cannot host a clean feed.
    assert.equal(translatedMenu.getMenuItemById('view.visualizerFeed').enabled, false);
    const menuIds = [];
    const collectIds = items => {
      for (const item of items) {
        if (item.id) menuIds.push(item.id);
        if (item.submenu?.items) collectIds(item.submenu.items);
      }
    };
    collectIds(translatedMenu.items);
    assert.equal(new Set(menuIds).size, menuIds.length);
    assert.deepEqual(menuIds, [
      'menu.file',
      'file.save', 'file.saveAs', 'file.openMusicFile', 'file.addMusicFolder',
      'file.rescanLibrary', 'file.processAudioFiles', 'file.exportPreset',
      'file.importPreset', 'file.backupRestore', 'file.doubleBlindTest', 'file.quit',
      'menu.edit',
      'edit.undo', 'edit.redo', 'edit.cut', 'edit.copy', 'edit.paste',
      'edit.delete', 'edit.selectAll',
      'menu.view',
      'view.reload', 'view.resetZoom', 'view.zoomIn', 'view.zoomOut',
      'view.effectPipeline', 'view.musicLibrary', 'view.visualizer', 'view.browser', 'view.pipelineAnalyzer',
      'view.visualizerFeed', 'view.visualizerFeedOff', 'view.visualizerFeedShowWhileInactive',
      'toggle-fullscreen', 'view.miniPlayer',
      'menu.settings',
      'settings.config', 'settings.remoteControl', 'settings.audioDevices', 'settings.pluginHost', 'settings.performanceBenchmark',
      'settings.frequencyResponseMeasurement', 'settings.roomTuning',
      'menu.help',
      'help.help', 'help.tour', 'help.discord', 'help.support', 'help.diagnostics', 'help.about'
    ]);
    clickMenu(translatedMenu);
    await Promise.resolve();
    assert.deepEqual(
      calls.filter(call => call[0] === 'webContents.send' && call[1] === 'open-frequency-response-measurement'),
      [
        ['webContents.send', 'open-frequency-response-measurement', 'measurement'],
        ['webContents.send', 'open-frequency-response-measurement', 'room-tuning']
      ]
    );
    assert.deepEqual(
      calls.find(call => call[0] === 'webContents.send' && call[1] === 'set-pipeline-analyzer-open'),
      ['webContents.send', 'set-pipeline-analyzer-open', true]
    );
    assert.deepEqual(
      calls.find(call => call[0] === 'webContents.send' && call[1] === 'backup-restore'),
      ['webContents.send', 'backup-restore']
    );
    assert.deepEqual(
      calls.find(call => call[0] === 'webContents.send' && call[1] === 'show-diagnostics'),
      ['webContents.send', 'show-diagnostics']
    );
    assert.deepEqual(
      calls.find(call => call[0] === 'webContents.send' && call[1] === 'start-onboarding-tour'),
      ['webContents.send', 'start-onboarding-tour']
    );
    assert.deepEqual(
      calls.find(call => call[0] === 'webContents.send' && call[1] === 'open-plugin-host-settings'),
      ['webContents.send', 'open-plugin-host-settings']
    );

    assert.deepEqual(handlers.get('hide-application-menu')(), { success: true });
    assert.deepEqual(handlers.get('restore-default-menu')(), { success: true });
    const restoredMenu = electron.Menu.getApplicationMenu();
    assert.equal(restoredMenu.template[2].submenu[6].accelerator, 'CommandOrControl+E');
    assert.equal(restoredMenu.template[2].submenu[7].accelerator, 'CommandOrControl+L');
    assert.equal(restoredMenu.template[2].submenu[8].accelerator, 'CommandOrControl+Shift+V');
    assert.equal(restoredMenu.getMenuItemById('view.browser').accelerator, 'CommandOrControl+Shift+B');
    assert.equal(restoredMenu.getMenuItemById('view.pipelineAnalyzer').type, 'checkbox');
    assert.equal(restoredMenu.getMenuItemById('view.pipelineAnalyzer').checked, true);
    assert.equal(restoredMenu.getMenuItemById('settings.audioDevices').label, 'Audio Configuration...');
    assert.equal(restoredMenu.getMenuItemById('file.doubleBlindTest').enabled, false);
    clickMenu(restoredMenu);
    await Promise.resolve();
    assert.deepEqual(
      calls.find(call => call[0] === 'webContents.send' && call[1] === 'open-visualizer-view'),
      ['webContents.send', 'open-visualizer-view']
    );

    assert.deepEqual(await handlers.get('navigate-to-main')(), { success: true });
    assert.deepEqual(handlers.get('update-tray-menu')({}, { items: ['A'] }), { success: true });
    constants.setUpdateTrayMenuTemplate(null);
    assert.deepEqual(handlers.get('update-tray-menu')({}, { items: ['B'] }), {
      success: false,
      error: 'updateTrayMenuTemplate function not available'
    });
    constants.setUpdateTrayMenuTemplate(() => {
      throw new Error('tray failed');
    });
    assert.deepEqual(handlers.get('update-tray-menu')({}, { items: ['C'] }), { success: false, error: 'tray failed' });

    assert.deepEqual(await handlers.get('load-preset-from-tray')({}, 'Preset A'), { success: true });
    fs.writeFileSync(path.join(tempDir, 'effetune_presets.json'), JSON.stringify({ Zebra: {}, Alpha: {} }));
    assert.deepEqual(await handlers.get('get-user-presets-for-tray')(), { success: true, presets: ['Alpha', 'Zebra'] });
    fs.rmSync(path.join(tempDir, 'effetune_presets.json'));
    assert.deepEqual(await handlers.get('get-user-presets-for-tray')(), { success: true, presets: [] });
    fs.writeFileSync(path.join(tempDir, 'effetune_presets.json'), '{bad');
    const badPresets = await handlers.get('get-user-presets-for-tray')();
    assert.equal(badPresets.success, false);
    assert.match(badPresets.error, /Expected property name|JSON/);
    assert.deepEqual(badPresets.presets, []);

    assert.equal(
      calls.some(call =>
        call[0] === 'webContents.send' &&
        call[1] === 'reload-with-pipeline-state'
      ),
      true
    );
  });
});

test('Room Tuning accepts its menu identifier, saves before opening, and restores on return', async () => {
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const open = ipcMain.handlers.get('open-frequency-response-measurement');
    const state = { pipelineA: [], pipelineB: [{ name: 'B' }], currentPipeline: 'B' };
    assert.equal((await open({}, state, 'unknown')).success, false);
    assert.equal(calls.some(c => c[0] === 'window.loadFile' || c[0] === 'fileHandlers.savePipelineStateToFile'), false);
    assert.deepEqual(await open({}, state, 'room-tuning'), { success: true });
    assert.deepEqual(await ipcMain.handlers.get('navigate-to-main')(), { success: true });
    assert.deepEqual(calls.filter(c => ['fileHandlers.savePipelineStateToFile', 'window.loadFile'].includes(c[0])), [
      ['fileHandlers.savePipelineStateToFile', state, { allowEmpty: true }],
      ['window.loadFile', 'features/room-tuning/room-tuning.html'],
      ['window.loadFile', 'effetune.html', { query: { restorePipeline: 'transient' } }]
    ]);
  });
});

test('Frequency Response Measurement navigation saves and restores the exact pipeline', async () => {
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const pipelineState = {
      pipelineA: [{ name: 'A' }],
      pipelineB: [{ name: 'B' }],
      currentPipeline: 'B'
    };

    assert.deepEqual(
      await ipcMain.handlers.get('open-frequency-response-measurement')({}, pipelineState),
      { success: true }
    );
    assert.deepEqual(
      calls.find(call => call[0] === 'fileHandlers.savePipelineStateToFile'),
      ['fileHandlers.savePipelineStateToFile', pipelineState, { allowEmpty: true }]
    );
    assert.equal(
      calls.some(call =>
        call[0] === 'window.loadFile' &&
        call[1] === 'features/measurement/measurement.html'
      ),
      true
    );

    assert.deepEqual(await ipcMain.handlers.get('navigate-to-main')(), { success: true });
    assert.equal(
      calls.some(call =>
        call[0] === 'window.loadFile' &&
        call[1] === 'effetune.html' &&
        call[2]?.query?.restorePipeline === 'transient'
      ),
      true
    );
  });
});

test('Measurement open and Back navigation deduplicate in-flight loads and consume restore once', async () => {
  const openLoad = deferred();
  const backLoad = deferred();
  await withHarness({
    mainWindowOptions: {
      loadFileResults: [openLoad.promise, backLoad.promise]
    }
  }, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const open = ipcMain.handlers.get('open-frequency-response-measurement');
    const back = ipcMain.handlers.get('navigate-to-main');
    const pipelineState = {
      pipelineA: [{ name: 'A' }],
      pipelineB: null,
      currentPipeline: 'A'
    };

    const firstOpen = open({}, pipelineState);
    const secondOpen = open({}, pipelineState);
    await Promise.resolve();
    assert.equal(
      calls.filter(call => call[0] === 'fileHandlers.savePipelineStateToFile').length,
      1
    );
    assert.equal(
      calls.filter(call =>
        call[0] === 'window.loadFile' &&
        call[1] === 'features/measurement/measurement.html'
      ).length,
      1
    );
    openLoad.resolve();
    assert.deepEqual(await Promise.all([firstOpen, secondOpen]), [
      { success: true },
      { success: true }
    ]);

    const firstBack = back();
    const secondBack = back();
    assert.equal(
      calls.filter(call =>
        call[0] === 'window.loadFile' &&
        call[1] === 'effetune.html'
      ).length,
      1
    );
    backLoad.resolve();
    assert.deepEqual(await Promise.all([firstBack, secondBack]), [
      { success: true },
      { success: true }
    ]);

    assert.deepEqual(await back(), { success: true });
    const mainLoads = calls.filter(call =>
      call[0] === 'window.loadFile' &&
      call[1] === 'effetune.html'
    );
    assert.equal(mainLoads.length, 2);
    assert.equal(mainLoads[0][2]?.query?.restorePipeline, 'transient');
    assert.equal(mainLoads[1].length, 2);
  });
});

test('A cancelled Measurement Back keeps the menu hidden and the pipeline ready to restore', async () => {
  const cancelledLoad = deferred();
  await withHarness({
    platform: 'win32',
    mainWindowOptions: {
      loadFileResults: [
        undefined,
        new Error('second open failed'),
        cancelledLoad.promise,
        undefined
      ]
    }
  }, async ({ calls, electron, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    moduleUnderTest.createMenu(createMenuState());
    const open = ipcMain.handlers.get('open-frequency-response-measurement');
    const back = ipcMain.handlers.get('navigate-to-main');

    assert.deepEqual(await open({}, { pipelineA: [], pipelineB: null }), {
      success: true
    });
    assert.deepEqual(await open({}, { pipelineA: [], pipelineB: null }), {
      success: false,
      error: 'Acoustic Measurement could not be opened.'
    });
    const renderer = new EventTarget();
    const backButton = new EventTarget();
    const savedReturnButton = new EventTarget();
    const buttons = new Map([
      ['back-button', backButton],
      ['room-tuning-return', savedReturnButton]
    ]);
    const confirmation = deferred();
    let confirmLeave = async () => false;
    let backNavigation;
    renderer.electronAPI = {
      hideApplicationMenu: async () => ipcMain.handlers.get('hide-application-menu')(),
      restoreDefaultMenu: async () => ipcMain.handlers.get('restore-default-menu')(),
      navigateToMain: () => {
        backNavigation = back();
        return backNavigation;
      }
    };
    const html = fs.readFileSync(path.resolve(__dirname, '../../features/measurement/measurement.html'), 'utf8');
    const moduleStart = '<script type="module">';
    const navigationScript = html.slice(html.lastIndexOf(moduleStart) + moduleStart.length, html.lastIndexOf('</script>'));
    const confirmationImport = "import { confirmSpeakerDistortionLeave } from './ui/speaker-distortion-setup.js';";
    const returnImport = "import { returnFromMeasurement } from './app.js';";
    const { returnToEffeTune } = await import('../../features/measurement/return-to-effetune.js');
    assert.ok(navigationScript.includes(confirmationImport));
    assert.ok(navigationScript.includes(returnImport));
    runInNewContext(navigationScript.replace(confirmationImport, '').replace(returnImport, ''), {
      window: renderer,
      document: { getElementById: id => buttons.get(id) },
      confirmSpeakerDistortionLeave: () => confirmLeave(),
      returnFromMeasurement: () => withPatchedPropertyAsync(globalThis, 'window', renderer, returnToEffeTune),
      console
    });
    renderer.dispatchEvent(new Event('load'));
    const menu = electron.Menu.getApplicationMenu();
    const visibility = () => calls.filter(call => call[0] === 'window.setMenuBarVisibility').map(call => call[1]);
    renderer.addEventListener('beforeunload', event => event.preventDefault(), { once: true });
    assert.equal(renderer.dispatchEvent(new Event('beforeunload', { cancelable: true })), false);
    assert.deepEqual(visibility(), [false]);
    assert.equal(electron.Menu.getApplicationMenu(), menu);
    assert.equal(menu.getMenuItemById('file.openMusicFile').enabled, false);

    backButton.dispatchEvent(new Event('click'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(backNavigation, undefined, 'Stay does not start navigation');
    assert.equal(backButton.disabled, false);
    assert.equal(savedReturnButton.disabled, false);

    confirmLeave = () => confirmation.promise;
    backButton.dispatchEvent(new Event('click'));
    assert.equal(backNavigation, undefined, 'Back waits for the confirmation');
    assert.equal(backButton.disabled, true);
    assert.equal(savedReturnButton.disabled, true);
    confirmation.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(backNavigation);
    assert.deepEqual(visibility(), [false]);
    cancelledLoad.reject(new Error('ERR_ABORTED'));
    const cancelledBack = backNavigation;
    assert.deepEqual(await cancelledBack, {
      success: false,
      error: 'ERR_ABORTED'
    });
    moduleUnderTest.refreshMenu();
    assert.deepEqual(visibility(), [false]);
    assert.equal(electron.Menu.getApplicationMenu(), menu);

    await new Promise(resolve => setImmediate(resolve));
    assert.equal(backButton.disabled, false);
    assert.equal(savedReturnButton.disabled, false);
    savedReturnButton.dispatchEvent(new Event('click'));
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(backNavigation, cancelledBack);
    assert.deepEqual(await backNavigation, { success: true });
    assert.deepEqual(visibility(), [false, true]);
    assert.equal(electron.Menu.getApplicationMenu().getMenuItemById('file.openMusicFile').enabled, true);
    const mainLoads = calls.filter(call => call[0] === 'window.loadFile' && call[1] === 'effetune.html');
    assert.deepEqual(mainLoads.map(call => call[2]?.query?.restorePipeline), ['transient', 'transient']);
  });
});

test('Reload preserves the exact pipeline and permits the configured startup view', async () => {
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const pipelineState = {
      pipelineA: [{ name: 'Reload A' }],
      pipelineB: [{ name: 'Reload B' }],
      currentPipeline: 'B'
    };

    assert.deepEqual(
      await ipcMain.handlers.get('reload-window')({}, pipelineState),
      { success: true }
    );
    assert.deepEqual(
      calls.find(call => call[0] === 'fileHandlers.savePipelineStateToFile'),
      ['fileHandlers.savePipelineStateToFile', pipelineState, { allowEmpty: true }]
    );
    assert.equal(
      calls.some(call =>
        call[0] === 'window.loadFile' &&
        call[1] === 'effetune.html' &&
        call[2]?.query?.restorePipeline === 'reload'
      ),
      true
    );
    assert.equal(calls.some(call => call[0] === 'window.reload'), false);
  });
});

test('IPC handlers recover from menu, tray preset, navigation, URL, and audio-device errors', async () => {
  await withHarness({
    throwBuildMenu: true,
    mainWindowOptions: { rejectJavaScript: true, throwLoadFile: true },
    shellFailures: [new Error('doc failed')],
    microphoneStatuses: ['granted']
  }, async ({ constants, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const { handlers } = ipcMain;

    assert.deepEqual(handlers.get('update-application-menu')({}, createMenuState()), {
      success: false,
      error: 'build menu failed'
    });
    assert.deepEqual(handlers.get('hide-application-menu')(), { success: true });
    assert.deepEqual(handlers.get('restore-default-menu')(), { success: false, error: 'build menu failed' });
    assert.deepEqual(await handlers.get('navigate-to-main')(), { success: false, error: 'load failed' });
    assert.deepEqual(await handlers.get('open-external-url')({}, 'https://example.test'), { success: false, error: 'doc failed' });

    constants.setMainWindow({ webContents: null });
    assert.deepEqual(await handlers.get('load-preset-from-tray')({}, 'Preset'), {
      success: false,
      error: 'Main window not available'
    });
  });

  await withHarness({ mainWindowOptions: { rejectJavaScript: true }, microphoneStatuses: ['granted'] }, async ({ ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    assert.deepEqual(await ipcMain.handlers.get('get-audio-devices')(), { success: false, error: 'script failed' });
  });

  await withHarness({ microphoneStatuses: ['prompt'] }, async ({ calls, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    assert.equal((await ipcMain.handlers.get('get-audio-devices')()).success, true);
    assert.equal(calls.some(call => call[0] === 'systemPreferences.askForMediaAccess'), false);
  });
});

test('IPC handlers manage macOS microphone access and audio preference edge cases', async () => {
  await withHarness({ platform: 'darwin', microphoneStatuses: ['granted', 'prompt', new Error('mic failed')] }, async ({ ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const handler = ipcMain.handlers.get('request-microphone-access');
    assert.equal(await handler(), true);
    assert.equal(await handler(), true);
    assert.equal(await handler(), false);
  });

  await withHarness({}, async ({ ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const handlers = ipcMain.handlers;

    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    assert.deepEqual(await handlers.get('save-audio-preferences')({}, { sampleRate: 48000 }), { success: true });
    fs.rmSync(path.join(tempDir, 'audio-preferences.json'), { force: true });
    assert.deepEqual(await handlers.get('load-audio-preferences')(), { success: true, preferences: null });

    fs.writeFileSync(path.join(tempDir, 'audio-preferences.json'), '{bad');
    const loadResult = await handlers.get('load-audio-preferences')();
    assert.equal(loadResult.success, false);
    assert.match(loadResult.error, /Expected property name|JSON/);
  });

  await withHarness({ throwSaveConfig: true }, async ({ ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const handlers = ipcMain.handlers;
    fs.mkdirSync(path.join(tempDir, 'audio-preferences.json'));
    const savePrefs = await handlers.get('save-audio-preferences')({}, { sampleRate: 44100 });
    assert.equal(savePrefs.success, false);
    assert.match(savePrefs.error, /EISDIR|directory|illegal operation/i);
    assert.deepEqual(await handlers.get('save-config')({}, { autoLaunch: false }), { success: false, error: 'save config failed' });
  });

  await withHarness({ saveConfigResult: false }, async ({ ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    assert.deepEqual(await ipcMain.handlers.get('save-config')({}, { autoLaunch: false }), {
      success: false,
      error: 'Failed to write config file'
    });
  });
});

test('named audio and renderer settings use the active settings directory and reject other frames', async () => {
  const profile = require('../../electron/settings-profile.cjs');
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest, tempDir }) => {
    profile.configureSettingsProfile(['--settings-name=Speakers']);
    try {
      moduleUnderTest.registerIpcHandlers();
      const directory = profile.getSettingsPath(tempDir);
      assert.equal(ipcMain.handlers.get('getPath')({}, 'settings'), directory);
      assert.equal(ipcMain.handlers.get('getPath')({}, 'userData'), tempDir);
      assert.equal((await ipcMain.handlers.get('save-config')({}, { autoLaunch: true })).success, true);
      assert.deepEqual(calls.find(call => call[0] === 'app.setLoginItemSettings')[1],
        profile.getLoginItemSettings(true));
      assert.deepEqual(await ipcMain.handlers.get('save-audio-preferences')({}, {
        inputDeviceId: '__effetune_no_audio_input__', sampleRate: 48000
      }), { success: true });
      assert.equal(fs.existsSync(path.join(tempDir, 'audio-preferences.json')), false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'audio-preferences.json'), 'utf8')).sampleRate, 48000);
      assert.equal((await ipcMain.handlers.get('load-audio-preferences')()).preferences.sampleRate, 48000);
      const event = ipcMain.fileEvent();
      const sessionMarker = path.join(directory, 'player-session-marker.json');
      assert.deepEqual(await ipcMain.handlers.get('save-file')(event, sessionMarker, '{"present":true}'), { success: true });
      await ipcMain.handlers.get('read-file')(event, sessionMarker);
      assert.ok(calls.some(call => call[0] === 'fileHandlers.readFile' && call[1] === sessionMarker));
      ipcMain.listeners.get('settings-storage')(event, { operation: 'set', key: 'theme', value: 'paper' });
      assert.equal(event.returnValue.ok, true);
      ipcMain.listeners.get('settings-storage')(event, { operation: 'get', key: 'theme' });
      assert.deepEqual(event.returnValue, { ok: true, value: 'paper' });
      const foreign = { ...event, senderFrame: {} };
      ipcMain.listeners.get('settings-storage')(foreign, { operation: 'set', key: 'theme', value: 'midnight' });
      assert.deepEqual(foreign.returnValue, { ok: false });
    } finally {
      profile.configureSettingsProfile([]);
    }
  });
});

test('audio preference IPC skips reload only for a verified renderer-managed silent-input handoff', async () => {
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const savePreferences = ipcMain.handlers.get('save-audio-preferences');
    const microphonePreferences = {
      inputDeviceId: 'mic-1',
      outputDeviceId: 'default',
      sampleRate: 96000,
      useInputWithPlayer: false,
      useWasmDsp: true,
      outputChannels: 2,
      latencyHint: 'interactive'
    };
    const silentPreferences = {
      ...microphonePreferences,
      inputDeviceId: '__effetune_no_audio_input__'
    };

    assert.deepEqual(await savePreferences({}, microphonePreferences), { success: true });
    calls.length = 0;
    assert.deepEqual(await savePreferences({}, silentPreferences, {
      applyInPlace: 'silent-input'
    }), { success: true });
    assert.deepEqual(calls.filter(call => [
      'webContents.send',
      'setTimeout',
      'window.reload'
    ].includes(call[0])), []);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(tempDir, 'audio-preferences.json'), 'utf8')),
      {
        ...silentPreferences,
        audioDriver: 'standard',
        resamplingQuality: 'standard',
        midiInputDeviceKey: '',
        midiOutputDeviceKey: '',
        inputDeviceLabel: '',
        outputDeviceLabel: '',
        gaplessPlayback: true,
        replayGainMode: 'off',
        replayGainTarget: 'manual',
        replayGainAutoCoverage: 95,
        replayGainPeakCeilingDb: 0,
        replayGainPreampDb: 0,
        replayGainPreventClipping: true,
        replayGainSource: 'library',
        replayGainAnalyzeBeforePlay: false,
        replayGainTagTargetLufs: -18
      }
    );

    calls.length = 0;
    assert.deepEqual(await savePreferences({}, microphonePreferences, {
      applyInPlace: 'silent-input-rollback'
    }), { success: true });
    assert.deepEqual(calls.filter(call => [
      'webContents.send',
      'setTimeout',
      'window.reload'
    ].includes(call[0])), []);

    calls.length = 0;
    assert.deepEqual(await savePreferences({}, {
      ...silentPreferences,
      sampleRate: 48000
    }, {
      applyInPlace: 'silent-input'
    }), { success: true });
    assert.equal(calls.some(call =>
      call[0] === 'webContents.send' && call[1] === 'show-message'
    ), true);
    assert.equal(calls.some(call => call[0] === 'setTimeout' && call[1] === 3000), true);
    assert.ok(calls.some(call => call[0] === 'webContents.send' && call[1] === 'reload-with-pipeline-state'));
    assert.equal(calls.some(call => call[0] === 'window.reload'), false);
  });
});

test('audio preference IPC persists an explicitly selected default output and requests reload', async () => {
  await withHarness({}, async ({ calls, ipcMain, moduleUnderTest, tempDir }) => {
    moduleUnderTest.registerIpcHandlers();
    const savePreferences = ipcMain.handlers.get('save-audio-preferences');
    const explicitOutputPreferences = {
      inputDeviceId: 'mic-1',
      outputDeviceId: 'speaker-1',
      outputDeviceLabel: 'Desk speakers',
      sampleRate: 96000,
      useInputWithPlayer: false,
      useWasmDsp: true,
      outputChannels: 2,
      latencyHint: 'interactive'
    };
    const defaultOutputPreferences = {
      ...explicitOutputPreferences,
      outputDeviceId: 'default',
      outputDeviceLabel: ''
    };
    const preferencesPath = path.join(tempDir, 'audio-preferences.json');

    fs.writeFileSync(preferencesPath, JSON.stringify(explicitOutputPreferences));
    assert.deepEqual(await savePreferences({}, defaultOutputPreferences), { success: true });
    assert.deepEqual(
      JSON.parse(fs.readFileSync(preferencesPath, 'utf8')),
      {
        ...defaultOutputPreferences,
        audioDriver: 'standard',
        resamplingQuality: 'standard',
        midiInputDeviceKey: '',
        midiOutputDeviceKey: '',
        inputDeviceLabel: '',
        gaplessPlayback: true,
        replayGainMode: 'off',
        replayGainTarget: 'manual',
        replayGainAutoCoverage: 95,
        replayGainPeakCeilingDb: 0,
        replayGainPreampDb: 0,
        replayGainPreventClipping: true,
        replayGainSource: 'library',
        replayGainAnalyzeBeforePlay: false,
        replayGainTagTargetLufs: -18
      }
    );

    assert.equal(calls.some(call =>
      call[0] === 'webContents.send' && call[1] === 'show-message'
    ), true);
    assert.equal(calls.some(call => call[0] === 'setTimeout' && call[1] === 3000), true);
    assert.ok(calls.some(call => call[0] === 'webContents.send' && call[1] === 'reload-with-pipeline-state'));
    assert.equal(calls.some(call => call[0] === 'window.reload'), false);
  });
});

test('IPC handlers report menu click rejections and recover from IPC errors', async () => {
  await withHarness({ mainWindowOptions: { rejectJavaScript: true } }, async ({ electron, ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    assert.deepEqual(ipcMain.handlers.get('update-application-menu')({}, createMenuState()), { success: true });
    clickMenu(electron.Menu.getApplicationMenu());
    await Promise.resolve();

    moduleUnderTest.createMenu();
    clickMenu(electron.Menu.getApplicationMenu());
    await Promise.resolve();
  });

  await withHarness({ throwSetMenu: true, platform: 'darwin' }, async ({ ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    assert.deepEqual(ipcMain.handlers.get('hide-application-menu')(), { success: false, error: 'set menu failed' });
  });

  await withHarness({}, async ({ ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const badWin = {
      webContents: {
        send() {
          throw new Error('send failed');
        }
      }
    };
    moduleUnderTest.setMainWindow(badWin);
    assert.deepEqual(await ipcMain.handlers.get('load-preset-from-tray')({}, 'Preset'), { success: false, error: 'send failed' });
  });

  await withHarness({}, async ({ ipcMain, moduleUnderTest }) => {
    moduleUnderTest.registerIpcHandlers();
    const win = createMainWindow([]);
    moduleUnderTest.setMainWindow(win);
    assert.deepEqual(await ipcMain.handlers.get('reload-window')(), { success: true });
    moduleUnderTest.setMainWindow(null);
    moduleUnderTest.simulateKeyboardShortcut('K');
  });

  await withHarness({ mainWindowOptions: { rejectJavaScript: true, rejectJavaScriptValue: 'plain script failure' } }, async ({ electron, moduleUnderTest }) => {
    moduleUnderTest.createMenu();
    clickMenu(electron.Menu.getApplicationMenu());
    await Promise.resolve();
  });
});

for (const platform of ['win32', 'linux', 'darwin']) {
  test(`Measurement keeps its menu hidden across menu refreshes on ${platform}`, async () => {
    await withHarness({ platform }, async ({ calls, electron, ipcMain, moduleUnderTest }) => {
      moduleUnderTest.registerIpcHandlers();
      moduleUnderTest.createMenu();
      const menu = electron.Menu.getApplicationMenu();
      const visibility = () => calls.filter(call => call[0] === 'window.setMenuBarVisibility').map(call => call[1]);
      const hiddenMenu = platform === 'darwin' ? null : menu;
      const displays = electron.screen.getAllDisplays();
      electron.screen.getAllDisplays = () => displays;

      assert.deepEqual(ipcMain.handlers.get('hide-application-menu')(), { success: true });
      // The visualizer feed refreshes the menu when display settings change.
      displays.push({ id: 2, label: 'Second display', scaleFactor: 1, bounds: { width: 1280, height: 720 } });
      moduleUnderTest.refreshMenu();
      assert.deepEqual(ipcMain.handlers.get('update-application-menu')({}, createMenuState()), { success: true });
      assert.equal(electron.Menu.getApplicationMenu(), hiddenMenu);
      if (hiddenMenu) {
        assert.equal(hiddenMenu.getMenuItemById('file.openMusicFile').enabled, false);
        assert.deepEqual(visibility(), [false]);
      }

      assert.deepEqual(ipcMain.handlers.get('restore-default-menu')(), { success: true });
      const restored = electron.Menu.getApplicationMenu();
      assert.notEqual(restored, menu);
      assert.equal(restored.getMenuItemById('file.openMusicFile').enabled, true);
      assert.equal(restored.getMenuItemById('view.visualizerFeed').label, 'Feed X');
      assert.equal(restored.getMenuItemById('view.visualizerFeed').enabled, true);
      assert.deepEqual(visibility(), hiddenMenu ? [false, true] : []);
    });
  });
}
