const { app, ipcMain, MessageChannelMain, shell, systemPreferences, Menu, clipboard, screen } = require('electron');
const { openRemoteControlPanel } = require('./remote-control-host.cjs');
const path = require('path');
const { getSettingsPath, getLoginItemSettings } = require('./settings-profile.cjs');
const { accessRendererSettings } = require('./renderer-settings.cjs');
const fs = require('fs');
const crypto = require('crypto');
const constants = require('./constants');
const config = require('./config');
const windowState = require('./window-state');
const visualizerFeed = require('./visualizer-feed');
const { registerClipboardIpcHandlers } = require('./clipboard-ipc');
const { registerIrLibraryIpc } = require('./ir-library-ipc');
const { registerSfzLibraryIpc } = require('./sfz-library-ipc');
const { registerMeasurementBackupIpc } = require('./measurement-backup-ipc.cjs');
const { readFileBytes } = require('./bounded-file-reader');
const { readMidiWrdSidecar, readScoreCover } = require('./local-playback-ingress.cjs');
const { MetadataWorkerPool } = require('./library-metadata-worker-pool.cjs');
const { ArtworkWorkerPool } = require('./library-artwork-worker-pool.cjs');
const { queueAutoRestart } = require('./relaunch');
const {
  PLAYER_PREFERENCE_KEYS,
  canPersistAudioPreferencesWithoutReload,
  mergeAudioPreferences,
  normalizeAudioPreferences
} = require('./audio-preferences-policy.cjs');

// Import file handlers
const fileHandlers = require('./file-handlers');
const fileAccess = require('./file-access.cjs');
const { registerPlaybackRangeReader } = require('./playback-range-reader.cjs');

const SETTINGS_DIR_SAVE_FILE_ALLOWLIST = fileAccess.SETTINGS_FILES;
const SETTINGS_DIR_SAVE_FILE_DENIAL = 'Writing to the EffeTune settings folder is not allowed: library-folders.json and other settings files are managed by the application';
const ATOMIC_FILE_WRITE_MAX_CHARS = 64 * 1024;
const NO_AUDIO_INPUT_DEVICE_ID = '__effetune_no_audio_input__';
const FULL_SCREEN_EXIT_TIMEOUT_MS = 3000;
const atomicFileWrites = new Map();
let isMiniMode = false;
let wasMaximizedBeforeMiniMode = false;
let applicationMenuHidden = false;
let pendingMeasurementPipelineRestore = null;
let openMeasurementNavigation = null;
let mainPageNavigation = null;

function setFullscreenMenuEnabled(enabled) {
  const menuItem = Menu.getApplicationMenu?.()?.getMenuItemById?.('toggle-fullscreen');
  if (menuItem) menuItem.enabled = enabled === true;
}

function setMainMenuBarVisible(mainWin, visible) {
  if (process.platform !== 'darwin') mainWin.setMenuBarVisibility(visible && !applicationMenuHidden);
}

function miniPlayerPlacementForWindow(mainWin, visualizerAspect = null) {
  const saved = windowState.getMiniPlayerState();
  const normalBounds = mainWin.getNormalBounds();
  const width = windowState.MINI_DEFAULT_SIZE.width;
  const height = windowState.MINI_DEFAULT_SIZE.height;
  const bounds = { x: saved?.bounds?.x ?? normalBounds.x + normalBounds.width - width,
    y: saved?.bounds?.y ?? normalBounds.y, width, height };
  const ratios = {
    '16:9': [16, 9], '21:9': [21, 9], '4:3': [4, 3],
    '1:1': [1, 1], '9:16': [9, 16]
  };
  const ratio = Object.hasOwn(ratios, visualizerAspect) ? ratios[visualizerAspect] : null;
  if (ratio) {
    const workArea = screen.getDisplayMatching(bounds).workArea;
    bounds.height += Math.min(Math.round(width * ratio[1] / ratio[0]),
      Math.max(0, workArea.height - height));
  }
  return windowState.resolveMiniPlayerBounds(bounds);
}

async function applyMiniPlayerPlacement(mainWin, placement) {
  // The saved position is an outer-window coordinate, while the requested
  // size is the web content area. Native title and menu bars must not consume
  // the 420x120 layout space reserved for the player controls.
  if (process.platform === 'win32') await new Promise(resolve => setImmediate(resolve));
  mainWin.setContentSize(placement.width, placement.height);
  mainWin.setPosition(placement.x, placement.y);
  if (process.platform === 'win32') {
    // Moving between DPI scales and changing native frame styles schedules
    // layout updates. Finish positioning before sizing, and let those updates
    // run before measuring: an immediate read can still return the old size.
    await new Promise(resolve => setImmediate(resolve));
  }

  const outerBounds = mainWin.getBounds();
  const workArea = screen.getDisplayMatching(outerBounds).workArea;
  const frameHeight = outerBounds.height - mainWin.getContentSize()[1];
  const targetHeight = Math.min(placement.height,
    Math.max(windowState.MINI_MIN_SIZE.height, workArea.height - frameHeight));
  if (targetHeight < placement.height) {
    mainWin.setContentSize(placement.width, targetHeight);
    if (process.platform === 'win32') await new Promise(resolve => setImmediate(resolve));
  }

  if (process.platform === 'win32') {
    // Electron's native-frame conversion can undersize content at non-default
    // DPI. A second correction can be needed after fractional-DPI rounding.
    // Keep the requested size separate from the measured native content size.
    let width = placement.width;
    let height = targetHeight;
    for (let attempt = 0; attempt < 3; attempt++) {
      mainWin.setContentSize(width, height);
      await new Promise(resolve => setImmediate(resolve));
      const [contentWidth, contentHeight] = mainWin.getContentSize();
      if (contentWidth === placement.width && contentHeight === targetHeight) break;
      width += placement.width - contentWidth;
      height += targetHeight - contentHeight;
    }
  }

  const finalBounds = mainWin.getBounds();
  const visibleBounds = windowState.resolveMiniPlayerBounds(finalBounds);
  if (visibleBounds.x !== finalBounds.x || visibleBounds.y !== finalBounds.y) {
    mainWin.setPosition(visibleBounds.x, visibleBounds.y);
  }
}

function leaveFullScreen(mainWin) {
  if (!mainWin.isFullScreen()) return Promise.resolve();

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      mainWin.removeListener?.('leave-full-screen', onLeaveFullScreen);
      if (error) reject(error);
      else resolve();
    };
    const onLeaveFullScreen = () => finish();
    const timeoutId = setTimeout(() => {
      finish(new Error('Timed out while leaving full screen'));
    }, FULL_SCREEN_EXIT_TIMEOUT_MS);

    mainWin.once('leave-full-screen', onLeaveFullScreen);
    try {
      mainWin.setFullScreen(false);
    } catch (error) {
      finish(error);
    }
  });
}

function restoreNormalWindowShape() {
  const mainWin = constants.getMainWindow();
  if (!mainWin || mainWin.isDestroyed() || (!isMiniMode && !windowState.isMiniMode())) return false;

  windowState.exitMiniMode();
  windowState.suspendSave();
  try {
    if (mainWin.isMaximized()) mainWin.unmaximize();
    mainWin.setAlwaysOnTop(false);
    setMainMenuBarVisible(mainWin, true);
    mainWin.setResizable(true);
    mainWin.setMaximizable(true);
    mainWin.setFullScreenable(true);
    mainWin.setMinimumSize(windowState.MIN_SIZE.width, windowState.MIN_SIZE.height);
    const normalBounds = windowState.resolveWindowBoundsForRestore();
    mainWin.setBounds(normalBounds);
    if (process.platform === 'win32') mainWin.setBounds(normalBounds);
    const restoreMaximized = wasMaximizedBeforeMiniMode;
    isMiniMode = false;
    wasMaximizedBeforeMiniMode = false;
    setFullscreenMenuEnabled(true);
    if (restoreMaximized) mainWin.maximize();
  } finally {
    windowState.resumeSave();
  }
  windowState.saveWindowState();
  return true;
}

async function enterMiniPlayerMode(alwaysOnTop, visualizerAspect = null) {
  const mainWin = constants.getMainWindow();
  if (!mainWin || mainWin.isDestroyed()) throw new Error('Main window is not available');
  await leaveFullScreen(mainWin);
  if (mainWin.isDestroyed()) throw new Error('Main window is not available');
  if (isMiniMode) {
    const pinned = alwaysOnTop === true;
    mainWin.setAlwaysOnTop(pinned);
    windowState.setMiniPlayerAlwaysOnTop(pinned);
    setMainMenuBarVisible(mainWin, false);
    setFullscreenMenuEnabled(false);
    return;
  }

  const miniPlacement = miniPlayerPlacementForWindow(mainWin, visualizerAspect);
  wasMaximizedBeforeMiniMode = mainWin.isMaximized();
  windowState.enterMiniMode();
  windowState.suspendSave();
  try {
    if (wasMaximizedBeforeMiniMode) mainWin.unmaximize();
    setMainMenuBarVisible(mainWin, false);
    mainWin.setMinimumSize(windowState.MINI_MIN_SIZE.width, windowState.MINI_MIN_SIZE.height);
    mainWin.setResizable(false);
    mainWin.setMaximizable(true);
    mainWin.setFullScreenable(false);
    await applyMiniPlayerPlacement(mainWin, miniPlacement);
    const pinned = alwaysOnTop === true;
    mainWin.setAlwaysOnTop(pinned);
    windowState.setMiniPlayerAlwaysOnTop(pinned);
    isMiniMode = true;
    setFullscreenMenuEnabled(false);
  } catch (error) {
    windowState.exitMiniMode();
    mainWin.setAlwaysOnTop(false);
    setMainMenuBarVisible(mainWin, true);
    mainWin.setResizable(true);
    mainWin.setMaximizable(true);
    mainWin.setFullScreenable(true);
    mainWin.setMinimumSize(windowState.MIN_SIZE.width, windowState.MIN_SIZE.height);
    mainWin.setBounds(windowState.resolveWindowBoundsForRestore());
    if (wasMaximizedBeforeMiniMode) mainWin.maximize();
    wasMaximizedBeforeMiniMode = false;
    throw error;
  } finally {
    windowState.resumeSave();
  }
  windowState.saveWindowState();
}

function normalizePathForComparison(filePath) {
  const resolvedPath = path.resolve(filePath);
  return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
}

function getCanonicalWriteTarget(resolvedPath) {
  try {
    return fs.realpathSync(resolvedPath);
  } catch {
    let basename = path.basename(resolvedPath);
    if (process.platform === 'win32') {
      basename = basename.replace(/[. ]+$/, '');
    }
    const unresolvedParts = [basename];
    let ancestorPath = path.dirname(resolvedPath);

    while (true) {
      try {
        return path.join(fs.realpathSync(ancestorPath), ...unresolvedParts);
      } catch {
        const parentPath = path.dirname(ancestorPath);
        if (parentPath === ancestorPath) {
          return path.join(ancestorPath, ...unresolvedParts);
        }
        unresolvedParts.unshift(path.basename(ancestorPath));
        ancestorPath = parentPath;
      }
    }
  }
}

function getCanonicalSettingsDir() {
  return getCanonicalWriteTarget(path.resolve(fileHandlers.getUserDataPath()));
}

function getSaveFileBasenameForComparison(filePath) {
  let basename = path.basename(filePath);
  if (process.platform === 'win32') {
    basename = basename.replace(/[. ]+$/, '').toLowerCase();
  }
  return basename;
}

function getSaveFileDenialReason(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return null;
  const resolvedPath = path.resolve(filePath);
  if (process.platform === 'win32' && resolvedPath.replace(/^[a-zA-Z]:/, '').includes(':')) {
    return SETTINGS_DIR_SAVE_FILE_DENIAL;
  }

  const canonicalTarget = getCanonicalWriteTarget(resolvedPath);
  const canonicalSettingsDir = getCanonicalSettingsDir();
  const targetPath = normalizePathForComparison(canonicalTarget);
  const settingsPath = normalizePathForComparison(canonicalSettingsDir);
  const relativePath = path.relative(settingsPath, targetPath);
  const isInsideSettingsDir = relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath));
  if (!isInsideSettingsDir) return null;

  const targetParent = normalizePathForComparison(path.dirname(canonicalTarget));
  const activeSettingsPath = normalizePathForComparison(getCanonicalWriteTarget(
    getSettingsPath(fileHandlers.getUserDataPath())
  ));
  if (targetParent === activeSettingsPath &&
      ['player-state.json', 'player-session-marker.json'].includes(getSaveFileBasenameForComparison(canonicalTarget))) return null;
  if (targetParent !== settingsPath) return SETTINGS_DIR_SAVE_FILE_DENIAL;

  if (SETTINGS_DIR_SAVE_FILE_ALLOWLIST.has(getSaveFileBasenameForComparison(canonicalTarget))) {
    return null;
  }
  return SETTINGS_DIR_SAVE_FILE_DENIAL;
}

// Set the main window reference
function setMainWindow(window) {
  isMiniMode = false;
  wasMaximizedBeforeMiniMode = false;
  applicationMenuHidden = false;
  setFullscreenMenuEnabled(true);
  constants.setMainWindow(window);
}

// Helper function to simulate keyboard shortcuts
function simulateKeyboardShortcut(keyCode, modifiers = []) {
  const mainWin = constants.getMainWindow();
  if (!mainWin) return;
  
  // Send key down event
  mainWin.webContents.sendInputEvent({
    type: 'keyDown',
    keyCode: keyCode,
    modifiers: modifiers
  });
  
  // Send key up event
  mainWin.webContents.sendInputEvent({
    type: 'keyUp',
    keyCode: keyCode,
    modifiers: modifiers
  });
}

function applyMenuItemState(id, defaults, menuState) {
  const item = { id, ...defaults };
  const state = menuState && typeof menuState === 'object' ? menuState[id] : null;
  if (!state || typeof state !== 'object') return item;
  if (typeof state.label === 'string') item.label = state.label;
  if (typeof state.enabled === 'boolean') item.enabled = state.enabled;
  if (item.type === 'checkbox' && typeof state.checked === 'boolean') {
    item.checked = state.checked;
  }
  return item;
}

function createApplicationMenuTemplate(menuState = {}) {
  const item = (id, defaults) => applyMenuItemState(id, defaults, menuState);
  const sendToRenderer = (channel, ...args) => {
    const mainWin = constants.getMainWindow();
    if (mainWin) mainWin.webContents.send(channel, ...args);
  };

  return [
    item('menu.file', {
      label: 'File',
      submenu: [
        item('file.save', {
          label: 'Save',
          accelerator: 'CommandOrControl+S',
          click: () => simulateKeyboardShortcut('S', ['control'])
        }),
        item('file.saveAs', {
          label: 'Save As...',
          accelerator: 'CommandOrControl+Shift+S',
          click: () => simulateKeyboardShortcut('S', ['control', 'shift'])
        }),
        { type: 'separator' },
        item('file.openMusicFile', {
          label: 'Open music file...',
          accelerator: 'CommandOrControl+O',
          click: () => sendToRenderer('open-music-file')
        }),
        item('file.addMusicFolder', {
          label: 'Add Music Folder...',
          click: () => sendToRenderer('add-music-folder')
        }),
        item('file.rescanLibrary', {
          label: 'Rescan Music Library',
          click: () => sendToRenderer('rescan-library')
        }),
        item('file.processAudioFiles', {
          label: 'Process Audio Files with Effects...',
          click: () => sendToRenderer('process-audio-files')
        }),
        { type: 'separator' },
        item('file.exportPreset', {
          label: 'Export Preset...',
          click: () => sendToRenderer('export-preset')
        }),
        item('file.importPreset', {
          label: 'Import Preset...',
          click: () => sendToRenderer('import-preset')
        }),
        item('file.backupRestore', {
          label: 'Backup / Restore',
          click: () => sendToRenderer('backup-restore')
        }),
        { type: 'separator' },
        item('file.doubleBlindTest', {
          label: 'Double Blind Test',
          enabled: false,
          click: () => sendToRenderer('start-double-blind-test')
        }),
        { type: 'separator' },
        item('file.quit', { role: 'quit' })
      ]
    }),
    item('menu.edit', {
      label: 'Edit',
      submenu: [
        item('edit.undo', {
          label: 'Undo',
          accelerator: 'CommandOrControl+Z',
          click: () => simulateKeyboardShortcut('Z', ['control'])
        }),
        item('edit.redo', {
          label: 'Redo',
          accelerator: 'CommandOrControl+Y',
          click: () => simulateKeyboardShortcut('Y', ['control'])
        }),
        { type: 'separator' },
        item('edit.cut', {
          label: 'Cut',
          accelerator: 'CommandOrControl+X',
          click: () => simulateKeyboardShortcut('X', ['control'])
        }),
        item('edit.copy', {
          label: 'Copy',
          accelerator: 'CommandOrControl+C',
          click: () => simulateKeyboardShortcut('C', ['control'])
        }),
        item('edit.paste', {
          label: 'Paste',
          accelerator: 'CommandOrControl+V',
          click: () => simulateKeyboardShortcut('V', ['control'])
        }),
        { type: 'separator' },
        item('edit.delete', {
          label: 'Delete',
          accelerator: 'Delete',
          click: () => simulateKeyboardShortcut('Delete')
        }),
        item('edit.selectAll', {
          label: 'Select All',
          accelerator: 'CommandOrControl+A',
          click: () => simulateKeyboardShortcut('A', ['control'])
        })
      ]
    }),
    item('menu.view', {
      label: 'View',
      submenu: [
        item('view.reload', {
          label: 'Reload',
          accelerator: 'CommandOrControl+R',
          click: () => {
            const mainWin = constants.getMainWindow();
            if (!mainWin) return;
            mainWin.webContents.executeJavaScript(`
              // Reset zoom before reload
              document.body.style.zoom = 1.0;
            `).catch(err => {
              console.error('Error resetting zoom before reload:', err.message || String(err));
            }).finally(() => {
              mainWin.webContents.send('reload-with-pipeline-state');
            });
          }
        }),
        { type: 'separator' },
        item('view.resetZoom', {
          label: 'Reset Zoom',
          accelerator: 'CommandOrControl+0',
          click: () => {
            const mainWin = constants.getMainWindow();
            if (!mainWin) return;
            mainWin.webContents.executeJavaScript(`
              (function() {
                document.body.style.zoom = 1.0;
              })();
            `).catch(err => {
              console.error('Error executing zoom reset script:', err.message || String(err));
            });
          }
        }),
        item('view.zoomIn', {
          label: 'Zoom In',
          accelerator: 'CommandOrControl+=',
          click: () => {
            const mainWin = constants.getMainWindow();
            if (!mainWin) return;
            mainWin.webContents.executeJavaScript(`
              (function() {
                const zoom = parseFloat(document.body.style.zoom || '1');
                const newZoom = Math.min(zoom + 0.1, 3.0);
                document.body.style.zoom = newZoom;
              })();
            `).catch(err => {
              console.error('Error executing zoom in script:', err.message || String(err));
            });
          }
        }),
        item('view.zoomOut', {
          label: 'Zoom Out',
          accelerator: 'CommandOrControl+-',
          click: () => {
            const mainWin = constants.getMainWindow();
            if (!mainWin) return;
            mainWin.webContents.executeJavaScript(`
              (function() {
                const zoom = parseFloat(document.body.style.zoom || '1');
                const newZoom = Math.max(zoom - 0.1, 0.3);
                document.body.style.zoom = newZoom;
              })();
            `).catch(err => {
              console.error('Error executing zoom out script:', err.message || String(err));
            });
          }
        }),
        { type: 'separator' },
        item('view.effectPipeline', {
          label: 'Effect Pipeline',
          accelerator: 'CommandOrControl+E',
          click: () => sendToRenderer('open-effect-pipeline-view')
        }),
        item('view.musicLibrary', {
          label: 'Music Library',
          accelerator: 'CommandOrControl+L',
          click: () => sendToRenderer('open-library-view')
        }),
        item('view.visualizer', {
          label: 'Visualizer',
          accelerator: 'CommandOrControl+Shift+V',
          click: () => sendToRenderer('open-visualizer-view')
        }),
        item('view.browser', {
          label: 'Browser',
          accelerator: 'CommandOrControl+Shift+B',
          click: () => {
            const mainWin = constants.getMainWindow();
            if (!mainWin) return;
            // Browser audio capture requires a user gesture in the renderer.
            return mainWin.webContents.executeJavaScript('window.uiManager?.showBrowserView()', true)
              .catch(error => console.error('Error opening Browser view:', error));
          }
        }),
        item('view.pipelineAnalyzer', {
          label: 'Pipeline Analyzer',
          type: 'checkbox',
          checked: false,
          click: menuItem => sendToRenderer('set-pipeline-analyzer-open', menuItem.checked === true)
        }),
        visualizerFeed.createMenuItem(item),
        { type: 'separator' },
        item('toggle-fullscreen', {
          role: 'togglefullscreen',
          enabled: !isMiniMode
        }),
        item('view.miniPlayer', {
          label: 'Mini Player',
          accelerator: 'CommandOrControl+Shift+M',
          click: () => sendToRenderer('toggle-mini-player')
        })
      ]
    }),
    item('menu.settings', {
      label: 'Settings',
      submenu: [
        item('settings.config', {
          label: 'Config...',
          click: () => sendToRenderer('config-app')
        }),
        item('settings.remoteControl', {
          label: 'Remote Control...',
          click: () => openRemoteControlPanel()
        }),
        item('settings.audioDevices', {
          label: 'Audio Configuration...',
          click: () => sendToRenderer('config-audio')
        }),
        item('settings.pluginHost', {
          label: 'VST 3 Plug-ins...',
          click: () => sendToRenderer('open-plugin-host-settings')
        }),
        item('settings.performanceBenchmark', {
          label: 'Performance Benchmark',
          click: () => {
            const mainWin = constants.getMainWindow();
            if (!mainWin) return;
            restoreNormalWindowShape();
            mainWin.loadFile('features/effetune_bench.html');
          }
        }),
        ...[
          ['settings.frequencyResponseMeasurement', 'Acoustic Measurement', 'measurement'],
          ['settings.roomTuning', 'Room Tuning', 'room-tuning']
        ].map(([key, label, page]) => item(key, {
          label,
          click: () => constants.getMainWindow()?.webContents.send('open-frequency-response-measurement', page)
        }))
      ]
    }),
    item('menu.help', {
      label: 'Help',
      submenu: [
        item('help.help', {
          label: 'Help',
          accelerator: 'F1',
          click: () => {
            const mainWin = constants.getMainWindow();
            if (!mainWin?.webContents) return;
            mainWin.webContents.executeJavaScript(`
              const whatsThisLink = document.querySelector('.whats-this');
              if (whatsThisLink) {
                whatsThisLink.click();
              }
            `).catch(error => {
              console.error('Error executing Help menu action:', error);
            });
          }
        }),
        item('help.tour', {
          label: 'Take the tour',
          click: () => sendToRenderer('start-onboarding-tour')
        }),
        item('help.discord', {
          label: 'Discord',
          click: () => shell.openExternal('https://discord.gg/gf95v3Gza2')
        }),
        item('help.support', {
          label: 'Support the Project',
          click: () => shell.openExternal('https://ko-fi.com/frievea')
        }),
        item('help.diagnostics', {
          label: 'Diagnostic Information…',
          click: () => sendToRenderer('show-diagnostics')
        }),
        { type: 'separator' },
        item('help.about', {
          label: 'About',
          click: () => sendToRenderer('show-about-dialog', {
            version: constants.getAppVersion(),
            icon: path.join(__dirname, '../images/favicon.ico')
          })
        })
      ]
    })
  ];
}

let currentMenuState = {};

function createMenu(menuState = {}) {
  currentMenuState = menuState;
  refreshMenu();
}

// Rebuild with the current labels, e.g. after the display list changes.
function refreshMenu() {
  if (!applicationMenuHidden) installApplicationMenu();
}

function installApplicationMenu() {
  const menu = Menu.buildFromTemplate(createApplicationMenuTemplate(currentMenuState));
  Menu.setApplicationMenu(menu);
}

function disableMenuItems(menu) {
  for (const item of menu?.items ?? []) {
    item.enabled = false;
    disableMenuItems(item.submenu);
  }
}

// On Windows and Linux, removing the application menu destroys the native menu
// bar, and Electron then crashes on the next Alt press once that bar has held
// keyboard focus. Keep the menu instead: hide its bar and disable its items so
// their shortcuts stay inactive.
function hideApplicationMenu() {
  if (applicationMenuHidden) return;
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(null);
  } else {
    disableMenuItems(Menu.getApplicationMenu());
    const mainWin = constants.getMainWindow();
    if (mainWin) setMainMenuBarVisible(mainWin, false);
  }
  applicationMenuHidden = true;
}

function restoreApplicationMenu() {
  installApplicationMenu();
  applicationMenuHidden = false;
  const mainWin = constants.getMainWindow();
  if (mainWin) setMainMenuBarVisible(mainWin, !isMiniMode);
}

// Register all IPC handlers
function registerIpcHandlers({ onConfigSaved, onAudioReloadScheduled, onAudioInputChanged, onDesktopAudioActivity, getDesktopPowerStatus,
  alacPlaybackSource } = {}) {
  const fileIpc = {
    handle(channel, action) {
      ipcMain.handle(channel, (event, ...args) => {
        fileAccess.assertSender(event, constants.getMainWindow());
        return action(event, ...args);
      });
    }
  };
  const assertFile = (filePath, mode = 'read') => fileAccess.assertPath(
    filePath, mode, fileHandlers.getUserDataPath(), getSettingsPath(fileHandlers.getUserDataPath())
  );
  registerPlaybackRangeReader({ fileIpc, assertFile });
  ipcMain.on('grant-dropped-file', (event, filePath) => {
    try {
      fileAccess.assertSender(event, constants.getMainWindow());
      fileAccess.grantRead(filePath);
      event.returnValue = true;
    } catch (error) {
      console.error('Dropped file access failed:', error);
      event.returnValue = false;
    }
  });
  registerIrLibraryIpc({ ipcMain, getUserDataPath: fileHandlers.getUserDataPath });
  registerSfzLibraryIpc({ ipcMain, MessageChannelMain, getMainWindow: () => constants.getMainWindow(),
    getUserDataPath: fileHandlers.getUserDataPath,
    showOpenDialog: fileHandlers.showOpenDialog });
  registerMeasurementBackupIpc({ ipcMain, getUserDataPath: fileHandlers.getUserDataPath });
  ipcMain.handle('set-mini-player-mode', async (event, options = {}) => {
    if (options?.enabled === true) {
      await enterMiniPlayerMode(options.alwaysOnTop === true, options.visualizerAspect);
    } else {
      restoreNormalWindowShape();
    }
    return { success: true, enabled: isMiniMode };
  });

  ipcMain.handle('set-visualizer-feed-allowed', (event, allowed) => (
    visualizerFeed.setRendererAllowed(allowed === true)
  ));

  ipcMain.handle('set-always-on-top', (event, flag) => {
    const mainWin = constants.getMainWindow();
    if (!isMiniMode || !mainWin || mainWin.isDestroyed()) {
      throw new Error('Always on top is only available in mini player mode');
    }
    const enabled = flag === true;
    mainWin.setAlwaysOnTop(enabled);
    windowState.setMiniPlayerAlwaysOnTop(enabled);
    return { success: true, enabled };
  });

  ipcMain.handle('get-window-visibility', () => {
    const mainWin = constants.getMainWindow();
    if (!mainWin || mainWin.isDestroyed()) return { hidden: true };
    return {
      hidden: mainWin.isMinimized?.() === true || mainWin.isVisible?.() === false
    };
  });

  ipcMain.handle('get-background-processing-status', event => {
    const mainWin = constants.getMainWindow();
    if (!mainWin?.webContents || mainWin.isDestroyed?.() ||
        event.sender !== mainWin.webContents || event.senderFrame !== mainWin.webContents.mainFrame) {
      throw new Error('Only the main window can read background processing status.');
    }
    const backgroundThrottling = event.sender.getBackgroundThrottling?.();
    return {
      rendererBackgroundingDisabled: app.commandLine.hasSwitch('disable-renderer-backgrounding'),
      backgroundThrottling: typeof backgroundThrottling === 'boolean' ? backgroundThrottling : null,
      ...getDesktopPowerStatus?.()
    };
  });

  ipcMain.on('desktop-audio-activity', (event, activity) => {
    const mainWin = constants.getMainWindow();
    if (!mainWin?.webContents || mainWin.isDestroyed?.() ||
        event.sender !== mainWin.webContents || event.senderFrame !== mainWin.webContents.mainFrame) return;
    onDesktopAudioActivity?.({
      processingActive: activity?.processingActive === true,
      playbackActive: activity?.playbackActive === true
    });
  });

  // Get command line preset file
  ipcMain.handle('get-command-line-preset-file', () => {
    const preset = constants.getCommandLinePresetFile();
    constants.setCommandLinePresetFile(null);
    return preset;
  });

  ipcMain.handle('renderer-ready-for-music-files', async (event) => {
    const window = constants.getMainWindow();
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) return [];
    const files = [...constants.getCommandLineMusicFiles()];
    constants.clearCommandLineMusicFiles();
    if (!files.length) return [];
    try {
      return await fileHandlers.admitLocalPlaybackPaths(files);
    } catch (error) {
      console.error('Initial music file admission diagnostic:', error?.code || error?.name || 'unknown');
      return [];
    }
  });

  // Handle update notifications
  ipcMain.on('update-available', (event, updateInfo) => {
    const mainWin = constants.getMainWindow();
    if (mainWin && mainWin.webContents) {
      mainWin.webContents.send('update-available', updateInfo);
    }
  });

  // Handle renderer ready for update notifications
  ipcMain.handle('renderer-ready-for-updates', () => {
    // Import the sendPendingUpdateInfo function
    const { sendPendingUpdateInfo } = require('./main');
    sendPendingUpdateInfo();
    return { success: true };
  });

  // Handle get update info request
  ipcMain.handle('get-update-info', () => {
    try {
      // Import the getPendingUpdateInfo function from main
      const { getPendingUpdateInfo } = require('./main');
      return getPendingUpdateInfo();
    } catch (error) {
      console.error('IPC handler: Error in get-update-info:', error);
      return null;
    }
  });

  // Download and install a desktop update through the normal quit path.
  ipcMain.handle('download-update', async () => {
    if (process.windowsStore === true) return { success: false };
    try {
      const { downloadAndInstallUpdate } = require('./main');
      await downloadAndInstallUpdate();
      return { success: true };
    } catch (error) {
      console.error('IPC handler: Error in download-update:', error);
      return { success: false };
    }
  });

  // Handle force check for updates request
  ipcMain.handle('force-check-for-updates', async () => {
    try {
      // Import the checkForUpdates function from main
      const { checkForUpdates } = require('./main');
      await checkForUpdates();
      return { success: true };
    } catch (error) {
      console.error('IPC handler: Error in force-check-for-updates:', error);
      return { success: false, error: error.message };
    }
  });



  // File dialog operations
  fileIpc.handle('show-save-dialog', async (event, options) => {
    return await fileHandlers.showSaveDialog(options);
  });

  fileIpc.handle('show-open-dialog', async (event, options) => {
    return await fileHandlers.showOpenDialog(options);
  });

  fileIpc.handle('open-playback-selection', async () => {
    return await fileHandlers.openPlaybackSelection();
  });

  fileIpc.handle('prepare-local-playback-source', async (event, filePath) => {
    assertFile(filePath);
    const result = await alacPlaybackSource.prepare(filePath);
    if (result?.success && result.path) fileAccess.grantRead(result.path);
    return result;
  });

  fileIpc.handle('prepare-loudness-source', async (event, filePath, requestId, signature) => {
    assertFile(filePath);
    const result = await alacPlaybackSource.prepareAnalysis(filePath, requestId, signature);
    if (result?.converted) fileAccess.grantRead(result.path);
    return result;
  });
  fileIpc.handle('cancel-loudness-source', (_event, requestId) => alacPlaybackSource.cancelAnalysis(requestId));
  fileIpc.handle('release-loudness-source', (_event, filePath) => alacPlaybackSource.releaseAnalysis(filePath));

  // File operations
  fileIpc.handle('save-file', async (event, filePath, content) => {
    const denialReason = getSaveFileDenialReason(filePath);
    if (denialReason) {
      return {
        success: false,
        error: denialReason
      };
    }
    assertFile(filePath, 'write');
    return await fileHandlers.saveFile(filePath, content);
  });

  fileIpc.handle('begin-atomic-file-write', async (event, filePath) => {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      return { success: false, error: 'Invalid atomic file write target.' };
    }
    const denialReason = getSaveFileDenialReason(filePath);
    if (denialReason) return { success: false, error: denialReason };
    assertFile(filePath, 'write');
    const token = crypto.randomUUID();
    const tempPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${token}.tmp`);
    try {
      const handle = await fs.promises.open(tempPath, 'wx');
      atomicFileWrites.set(token, {
        senderId: event?.sender?.id ?? 0,
        filePath,
        tempPath,
        handle
      });
      return { success: true, token };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  fileIpc.handle('write-atomic-file-chunk', async (event, token, chunk) => {
    const session = atomicFileWrites.get(token);
    if (!session || session.senderId !== (event?.sender?.id ?? 0) || typeof chunk !== 'string' ||
        chunk.length > ATOMIC_FILE_WRITE_MAX_CHARS) {
      return { success: false, error: 'Invalid atomic file write chunk.' };
    }
    try {
      await session.handle.writeFile(chunk, 'utf8');
      return { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  fileIpc.handle('commit-atomic-file-write', async (event, token) => {
    const session = atomicFileWrites.get(token);
    if (!session || session.senderId !== (event?.sender?.id ?? 0)) {
      return { success: false, error: 'Invalid atomic file write session.' };
    }
    atomicFileWrites.delete(token);
    try {
      assertFile(session.filePath, 'write');
      await session.handle.sync();
      await session.handle.close();
      await fs.promises.rename(session.tempPath, session.filePath);
      return { success: true };
    } catch (error) {
      await session.handle.close().catch(() => {});
      await fs.promises.unlink(session.tempPath).catch(() => {});
      return { success: false, error: error.message };
    }
  });

  fileIpc.handle('abort-atomic-file-write', async (event, token) => {
    const session = atomicFileWrites.get(token);
    if (!session || session.senderId !== (event?.sender?.id ?? 0)) return { success: true };
    atomicFileWrites.delete(token);
    await session.handle.close().catch(() => {});
    await fs.promises.unlink(session.tempPath).catch(() => {});
    return { success: true };
  });

  fileIpc.handle('read-file', async (event, filePath) => {
    assertFile(filePath);
    return await fileHandlers.readFile(filePath);
  });

  registerClipboardIpcHandlers(ipcMain, clipboard);
  fileIpc.handle('read-midi-wrd', async (event, filePath) => {
    assertFile(filePath);
    return readMidiWrdSidecar(filePath);
  });
  fileIpc.handle('read-track-lyrics', async (event, request) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new TypeError('Track lyrics request is invalid');
    }
    assertFile(request.path);
    const pool = new MetadataWorkerPool({ workerCount: 2 });
    try {
      const result = await pool.parse({
        path: request.path,
        relativePath: typeof request.path === 'string' ? path.basename(request.path) : '',
        skipCovers: true,
        lyrics: { names: request.names, region: request.region }
      });
      return result.lyrics ?? null;
    } finally {
      await pool.close();
    }
  });
  fileIpc.handle('read-track-tags', async (event, filePath) => {
    assertFile(filePath);
    const metadataPool = new MetadataWorkerPool({ workerCount: 2 });
    const artworkPool = new ArtworkWorkerPool({ workerCount: 1 });
    try {
      // The metadata parse validates the path before the artwork worker opens the file.
      const metadata = await metadataPool.parse({
        path: filePath,
        relativePath: typeof filePath === 'string' ? path.basename(filePath) : '',
        skipCovers: true
      });
      const artwork = await artworkPool.extract({ filePath }).catch(() => null);
      return {
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        sourceFormat: { sampleRate: metadata.sampleRate, bitsPerSample: metadata.bitsPerSample, codec: metadata.codec },
        picture: artwork ? { data: artwork.bytes, format: artwork.mimeType } : await readScoreCover(filePath)
      };
    } finally {
      await Promise.all([metadataPool.close(), artworkPool.close()]);
    }
  });
  // Playback start waits for this read, so the pool stays alive to skip worker startup on later tracks.
  let replayGainPool = null;
  fileIpc.handle('read-replay-gain', async (event, filePath) => {
    assertFile(filePath);
    replayGainPool ??= new MetadataWorkerPool({ workerCount: 2 });
    const result = await replayGainPool.parse({
      path: filePath,
      relativePath: typeof filePath === 'string' ? path.basename(filePath) : '',
      skipCovers: true,
      replayGain: true
    });
    return result.replayGain ?? null;
  });
  fileIpc.handle('read-file-bytes', async (event, filePath, expectedByteLength) => {
    if (expectedByteLength !== undefined &&
        (!Number.isSafeInteger(expectedByteLength) || expectedByteLength < 0)) {
      const error = new TypeError('Expected file size must be a nonnegative safe integer');
      error.code = 'ERR_INVALID_EXPECTED_BYTE_LENGTH';
      throw error;
    }
    assertFile(filePath);
    return await readFileBytes(filePath, expectedByteLength);
  });

  // Request macOS microphone TCC permission from the main process.
  // Must be called before getUserMedia() in the renderer; otherwise macOS never
  // shows the privacy dialog and CoreAudio silently denies access.
  ipcMain.handle('request-microphone-access', async () => {
    if (process.platform !== 'darwin') return true;
    try {
      const status = await systemPreferences.getMediaAccessStatus('microphone');
      if (status === 'granted') return true;
      return await systemPreferences.askForMediaAccess('microphone');
    } catch (error) {
      console.error('Error requesting microphone access:', error);
      return false;
    }
  });

  // Get audio devices
  ipcMain.handle('get-audio-devices', async () => {
    try {
      // Enumerate devices without prompting for microphone access. Actual input
      // permission is requested only when the selected input is opened.
      const mainWin = constants.getMainWindow();
      const devices = await mainWin.webContents.executeJavaScript(`
        navigator.mediaDevices.enumerateDevices()
          .then(async devices => {
            // Get additional device information including sample rates
            const deviceList = devices
              .filter(device => device.kind === 'audioinput' || device.kind === 'audiooutput')
              .map(device => ({
                deviceId: device.deviceId,
                kind: device.kind,
                groupId: device.groupId,
                label: device.label || (device.kind === 'audioinput' ? 'Microphone ' : 'Speaker ') + device.deviceId.substring(0, 5)
              }));
            
            // We don't need to try to determine sample rates here
            // The actual sample rate will be determined when the device is opened
            // and the AudioContext is created
            
            return deviceList;
          })
          .catch(err => {
            console.error('Error enumerating devices:', err.message || String(err));
            return [];
          });
      `);
      
      return { success: true, devices };
    } catch (error) {
      console.error('Error getting audio devices:', error);
      return { success: false, error: error.message };
    }
  });

  // Save audio device preferences
  ipcMain.handle('save-audio-preferences', async (event, preferences, options = {}) => {
    try {
      const userDataPath = fileHandlers.getUserDataPath();
      const prefsPath = path.join(getSettingsPath(userDataPath), 'audio-preferences.json');
      let previousPreferences = {};
      if (fs.existsSync(prefsPath)) {
        try {
          previousPreferences = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
        } catch (error) {
          console.warn('Replacing unreadable audio preferences:', error);
        }
      }
      let nextPreferences = mergeAudioPreferences(previousPreferences, preferences);
      const persistWithoutReload = canPersistAudioPreferencesWithoutReload(
        previousPreferences,
        nextPreferences,
        options,
        NO_AUDIO_INPUT_DEVICE_ID
      );
      if (options?.applyInPlace === 'app-audio' && (!persistWithoutReload ||
          Object.keys(preferences).some(key => key !== 'inputDeviceId' && key !== 'inputDeviceLabel'))) {
        return { success:false, error:'App Audio input must be saved separately' };
      }
      if (options?.applyInPlace === 'player-preferences') {
        // A Player-only change is applied in place by the renderer and must
        // never schedule a reload. When the request would change anything
        // else, leave the stored preferences untouched and report the failure;
        // otherwise store only the player fields so refreshed device labels
        // or session-only renderer state never reach the file.
        if (!persistWithoutReload) {
          return {
            success: false,
            error: 'Player settings must be saved without other audio preference changes'
          };
        }
        nextPreferences = mergeAudioPreferences(previousPreferences, Object.fromEntries(
          PLAYER_PREFERENCE_KEYS.map(key => [key, nextPreferences[key]])
        ));
      }
      if (options?.applyInPlace === 'midi-devices') {
        if (!persistWithoutReload) {
          return { success: false, error: 'MIDI devices must be saved without other audio preference changes' };
        }
        nextPreferences = mergeAudioPreferences(previousPreferences, {
          midiInputDeviceKey: nextPreferences.midiInputDeviceKey,
          midiOutputDeviceKey: nextPreferences.midiOutputDeviceKey
        });
      }

      // Ensure the directory exists
      if (!fs.existsSync(path.dirname(prefsPath))) {
        fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
      }
      
      fs.writeFileSync(prefsPath, JSON.stringify(nextPreferences, null, 2));
      if (previousPreferences.inputDeviceId === 'app-audio' &&
          (nextPreferences.inputDeviceId !== 'app-audio' || nextPreferences.audioDriver !== 'miniaudio'))
        onAudioInputChanged?.();
      
      // Show message that audio settings are saved and the application will reload shortly
      const mainWin = constants.getMainWindow();
      if (mainWin && !persistWithoutReload) {
        onAudioReloadScheduled?.();
        mainWin.webContents.send('show-message', 'Audio settings saved. The application will reload shortly.');
        
        // Wait for a few seconds before reloading
        setTimeout(() => {
          const mainWin = constants.getMainWindow();
          if (mainWin) {
            mainWin.webContents.send('reload-with-pipeline-state');
          }
        }, 3000); // 3 seconds delay
      }
      return { success: true };
    } catch (error) {
      console.error('Error saving preferences:', error);
      return { success: false, error: error.message };
    }
  });

  // Load audio device preferences
  ipcMain.handle('load-audio-preferences', async () => {
    try {
      const userDataPath = fileHandlers.getUserDataPath();
      const prefsPath = path.join(getSettingsPath(userDataPath), 'audio-preferences.json');
      
      if (fs.existsSync(prefsPath)) {
        const content = fs.readFileSync(prefsPath, 'utf8');
        const preferences = normalizeAudioPreferences(JSON.parse(content));
        return { success: true, preferences };
      }
      
      return { success: true, preferences: null };
    } catch (error) {
      console.error('Error loading preferences:', error);
      return { success: false, error: error.message };
    }
  });

  // Save configuration
  ipcMain.handle('save-config', async (event, cfg) => {
    try {
      const stored = config.loadConfig();
      const current = { ...stored, ...cfg };
      // The Browser controller owns this independently saved settings area.
      if (Object.hasOwn(stored, 'browser')) current.browser = stored.browser;
      else delete current.browser;
      // Network hosts own their independently saved permissions and identities.
      for (const key of ['networkMusicDeviceId', 'networkMusicSharing', 'networkMusicSources', 'networkMusicGateway', 'networkMusicManualDevices', 'upnpAvRemoteControl', 'upnpAvDeviceId', 'airPlayReceiver', 'remoteControlConnection', 'networkOutput']) {
        if (Object.hasOwn(stored, key)) current[key] = stored[key];
        else delete current[key];
      }
      const saved = config.saveConfig(current);
      if (saved !== true) {
        return { success: false, error: 'Failed to write config file' };
      }
      constants.setAppConfig(current);
      onConfigSaved?.(current);
      try {
        if (process.windowsStore !== true) {
          app.setLoginItemSettings(getLoginItemSettings(current.autoLaunch));
        }
      } catch (error) {
        console.error('Config saved, but failed to update the auto-launch setting:', error);
        return {
          success: true,
          warning: `Failed to update the auto-launch setting: ${error.message}`
        };
      }
      return { success: true };
    } catch (error) {
      console.error('Error saving config:', error);
      return { success: false, error: error.message };
    }
  });

  // Load configuration
  ipcMain.handle('load-config', async () => {
    try {
      const cfg = config.loadConfig();
      const { remoteControlConnection: _connection, networkMusicSources: _sources, ...publicConfig } = cfg;
      return { success: true, config: publicConfig };
    } catch (error) {
      console.error('Error loading config:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle opening external URLs in default browser
  ipcMain.handle('open-external-url', async (event, url) => {
    try {
      if (typeof url !== 'string') return { success: false };
      if (/^ms-(?:windows-store|settings):/i.test(url)) {
        const mainWindow = constants.getMainWindow();
        const allowed = url === 'ms-windows-store://downloadsandupdates' || url === 'ms-settings:startupapps';
        if (!allowed || process.platform !== 'win32' || process.windowsStore !== true ||
            !mainWindow?.webContents || event.sender !== mainWindow.webContents ||
            !event.senderFrame || event.senderFrame !== mainWindow.webContents.mainFrame) {
          return { success: false };
        }
        await shell.openExternal(url);
        return { success: true };
      }
      // Make sure the URL is properly formatted
      if (!url.startsWith('http://') && !url.startsWith('https://')) {
        // Extract anchor if present
        let anchor = '';
        if (url.includes('#')) {
          const parts = url.split('#');
          url = parts[0];
          anchor = '#' + parts[1];
        }
        
        const isDirectoryPath = url === '/' || url.endsWith('/');
        if (!isDirectoryPath) {
          // Remove any existing extension and add .html
          url = url.replace(/\.[^/.]+$/, '') + '.html';
        }
        
        // Add anchor back if it was present
        url = url + anchor;
        
        // Add base URL
        url = 'https://effetune.frieve.com' + (url.startsWith('/') ? url : '/' + url);
      }
      await shell.openExternal(url);
      return { success: true };
    } catch (error) {
      console.error('Error opening external URL:', error);
      return {
        success: false,
        error: error.message
      };
    }
  });

  // Handle get app version request
  ipcMain.handle('get-app-version', () => {
    return constants.getAppVersion();
  });

  // Handle get path request
  ipcMain.handle('getPath', (event, name) => {
    if (name === 'settings') return getSettingsPath(fileHandlers.getUserDataPath());
    // If userData path is requested, use our custom function to support portable mode
    if (name === 'userData') {
      return fileHandlers.getUserDataPath();
    }
    return require('electron').app.getPath(name);
  });

  // Named settings must not depend on Chromium's process-exclusive storage.
  ipcMain.on('settings-storage', (event, request) => {
    try {
      fileAccess.assertSender(event, constants.getMainWindow());
      event.returnValue = { ok: true, value: accessRendererSettings(fileHandlers.getUserDataPath(), request) };
    } catch (error) {
      console.error('Named settings storage diagnostic:', error);
      event.returnValue = { ok: false };
    }
  });

  // Handle join paths request
  ipcMain.handle('joinPaths', (event, basePath, ...paths) => {
    return fileHandlers.joinPaths(basePath, ...paths);
  });

  // Handle file exists request
  fileIpc.handle('fileExists', (event, filePath) => {
    assertFile(filePath);
    return fileHandlers.fileExists(filePath);
  });

  // Handle save pipeline state to file request
  ipcMain.handle('save-pipeline-state-to-file', async (event, pipelineState) => {
    return await fileHandlers.savePipelineStateToFile(pipelineState);
  });

  ipcMain.handle('open-frequency-response-measurement', (event, pipelineState, page = 'measurement') => {
    const featureFile = page === 'measurement' ? 'features/measurement/measurement.html' :
      page === 'room-tuning' ? 'features/room-tuning/room-tuning.html' : null;
    if (!featureFile) return { success: false, error: 'This feature is unavailable.' };
    if (openMeasurementNavigation) return openMeasurementNavigation;

    openMeasurementNavigation = (async () => {
      const mainWin = constants.getMainWindow();
      if (!mainWin) {
        return { success: false, error: 'Main window not available' };
      }

      try {
        const saveResult = await fileHandlers.savePipelineStateToFile(pipelineState, {
          allowEmpty: true
        });
        if (!saveResult?.success) {
          console.error('Failed to save pipeline state before feature navigation:', saveResult?.error);
          return { success: false, error: 'The effect pipeline could not be saved.' };
        }

        restoreNormalWindowShape();
        await mainWin.loadFile(featureFile);
        pendingMeasurementPipelineRestore = {};
        return { success: true };
      } catch (error) {
        console.error('Failed to open feature page:', error);
        return { success: false, error: page === 'measurement'
          ? 'Acoustic Measurement could not be opened.' : 'Room Tuning could not be opened.' };
      }
    })().finally(() => {
      openMeasurementNavigation = null;
    });
    return openMeasurementNavigation;
  });

  // Handle pipeline state response for window close
  ipcMain.on('pipeline-state-for-close', async (event, pipelineState) => {
    // Clear the close timeout
    constants.clearCloseTimeout();

    // Save the pipeline state
    if (pipelineState) {
      try {
        const result = await fileHandlers.savePipelineStateToFile(pipelineState);
        if (result && !result.success) {
          console.error('Failed to save pipeline state on close:', result.error);
        }
      } catch (error) {
        console.error('Failed to save pipeline state on close:', error);
      }
    }

    // Trigger the actual window close
    try {
      const triggerClose = constants.getTriggerClose();
      if (triggerClose) {
        triggerClose();
      }
    } catch (error) {
      console.error('Failed to trigger window close:', error);
      const mainWin = constants.getMainWindow();
      if (mainWin && !mainWin.isDestroyed()) {
        // destroy() emits no 'close', so persist any debounced bounds first.
        windowState.flushScheduledSave();
        mainWin.destroy();
      }
      app.quit();
    }
  });

  // Handle window reload request
  ipcMain.handle('reload-window', async (event, pipelineState) => {
    const mainWin = constants.getMainWindow();
    if (!mainWin) {
      return { success: false, error: 'Main window not available' };
    }

    if (pipelineState === undefined) {
      mainWin.reload();
      return { success: true };
    }

    try {
      const saveResult = await fileHandlers.savePipelineStateToFile(pipelineState, {
        allowEmpty: true
      });
      if (!saveResult?.success) {
        console.error('Failed to save pipeline state before reload:', saveResult?.error);
        return { success: false, error: 'The effect pipeline could not be saved.' };
      }

      await mainWin.loadFile('effetune.html', {
        query: { restorePipeline: 'reload' }
      });
      return { success: true };
    } catch (error) {
      console.error('Failed to reload the application:', error);
      return { success: false, error: 'The application could not be reloaded.' };
    }
  });

  // Handle full app relaunch (used for HDMI reconnect recovery on macOS,
  // where renderer-process restart is required to recover audio output).
  // Re-throw on failure so the renderer can fall back to window.location.reload().
  ipcMain.handle('relaunch-app', () => {
    try {
      queueAutoRestart(app);
      app.quit();
    } catch (error) {
      console.error('[relaunch-app] Failed to relaunch app:', error);
      throw error;
    }
  });

  // Handle clear microphone permission request
  ipcMain.handle('clear-microphone-permission', async () => {
    try {
      const mainWin = constants.getMainWindow();
      if (mainWin) {
        // Clear permission overrides for microphone
        await mainWin.webContents.session.clearPermissionOverrides({
          origin: 'file://',
          permission: 'media'
        });
        
        // Request microphone access again
        const status = await systemPreferences.getMediaAccessStatus('microphone');
        if (status !== 'granted') {
          await systemPreferences.askForMediaAccess('microphone');
        }
        
        return { success: true };
      }
      return { success: false, error: 'Main window not available' };
    } catch (error) {
      console.error('Error clearing microphone permission:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle application menu update request
  ipcMain.handle('update-application-menu', (event, menuState) => {
    try {
      createMenu(menuState);
      return { success: true };
    } catch (error) {
      console.error('Error updating application menu:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle tray menu update request
  ipcMain.handle('update-tray-menu', (event, trayMenuTemplate) => {
    try {
      // Get the updateTrayMenuTemplate function from constants
      const updateTrayMenuTemplate = constants.getUpdateTrayMenuTemplate();
      if (updateTrayMenuTemplate) {
        updateTrayMenuTemplate(trayMenuTemplate);
        return { success: true };
      } else {
        return { success: false, error: 'updateTrayMenuTemplate function not available' };
      }
    } catch (error) {
      console.error('Error updating tray menu:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle tray preset load request
  ipcMain.handle('load-preset-from-tray', async (event, presetName) => {
    try {
      const mainWin = constants.getMainWindow();
      if (mainWin && mainWin.webContents) {
        // Send preset load command to renderer process
        mainWin.webContents.send('load-preset-from-tray', presetName);
        return { success: true };
      } else {
        return { success: false, error: 'Main window not available' };
      }
    } catch (error) {
      console.error('Error loading preset from tray:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle get user presets request for tray menu
  ipcMain.handle('get-user-presets-for-tray', async () => {
    try {
      const fileHandlers = require('./file-handlers.js');
      const userDataPath = fileHandlers.getUserDataPath();
      const presetsFilePath = path.join(userDataPath, 'effetune_presets.json');
      
      // Check if presets file exists
      if (!fs.existsSync(presetsFilePath)) {
        return { success: true, presets: [] };
      }
      
      // Read presets file
      const presetsContent = fs.readFileSync(presetsFilePath, 'utf8');
      const presets = JSON.parse(presetsContent);
      
      // Return sorted preset names
      const presetNames = Object.keys(presets).sort();
      return { success: true, presets: presetNames };
    } catch (error) {
      console.error('Error getting user presets for tray:', error);
      return { success: false, error: error.message, presets: [] };
    }
  });

  // Handle hide application menu request
  ipcMain.handle('hide-application-menu', () => {
    try {
      hideApplicationMenu();
      return { success: true };
    } catch (error) {
      console.error('Error hiding application menu:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle restore default application menu request
  ipcMain.handle('restore-default-menu', () => {
    try {
      restoreApplicationMenu();
      return { success: true };
    } catch (error) {
      console.error('Error restoring default menu:', error);
      return { success: false, error: error.message };
    }
  });

  // Handle navigate back to main page request
  ipcMain.handle('navigate-to-main', () => {
    if (mainPageNavigation) return mainPageNavigation;

    mainPageNavigation = (async () => {
      try {
        const mainWin = constants.getMainWindow();
        if (mainWin) {
          const restorePipeline = pendingMeasurementPipelineRestore;
          if (restorePipeline) {
            await mainWin.loadFile('effetune.html', {
              query: { restorePipeline: 'transient' }
            });
            if (pendingMeasurementPipelineRestore === restorePipeline) {
              pendingMeasurementPipelineRestore = null;
            }
          } else {
            await mainWin.loadFile('effetune.html');
          }
          // A cancelled beforeunload rejects the load and leaves Measurement active.
          restoreApplicationMenu();
          return { success: true };
        }
        return { success: false, error: 'Main window not available' };
      } catch (error) {
        console.error('Error navigating to main page:', error);
        return { success: false, error: error.message };
      }
    })().finally(() => {
      mainPageNavigation = null;
    });
    return mainPageNavigation;
  });

}

// Export functions
module.exports = {
  setMainWindow,
  registerIpcHandlers,
  createMenu,
  refreshMenu,
  simulateKeyboardShortcut,
  restoreNormalWindowShape
};
