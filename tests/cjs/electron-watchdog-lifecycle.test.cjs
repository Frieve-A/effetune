'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { registerAudioEngineIpc } = require('../../electron/audio-engine-ipc.cjs');
const { CHANNELS, PANEL_CHANNELS, registerRemoteControlIpc } = require('../../electron/remote-control-host.cjs');

const mainPath = path.resolve(__dirname, '../../electron/main.js');
const mainSource = fs.readFileSync(mainPath, 'utf8');

function sourceBetween(start, end) {
  const startIndex = mainSource.indexOf(start);
  const endIndex = mainSource.indexOf(end, startIndex);
  assert.ok(startIndex >= 0 && endIndex > startIndex);
  return mainSource.slice(startIndex, endIndex);
}

function createMainHarness() {
  let now = 1_000;
  let nextTimer = 0;
  const timers = new Map();
  const handlers = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (channel, handler) => handlers.set(channel, handler);
  ipcMain.removeHandler = channel => handlers.delete(channel);
  const lifecycle = [];
  const logs = [];
  const diagnostics = [];
  const app = new EventEmitter();
  app.quit = () => lifecycle.push('quit');
  app.relaunch = () => lifecycle.push('relaunch');
  app.exit = () => lifecycle.push('exit');
  const window = new EventEmitter();
  window.destroyed = false;
  window.closeRequests = 0;
  window.isDestroyed = () => window.destroyed;
  window.close = () => { window.closeRequests++; };
  window.webContents = { send() {} };
  const context = vm.createContext({
    app,
    process: { platform: 'win32', exit: () => lifecycle.push('process.exit') },
    macPlaybackPower: null,
    mainDiagnostics: { record(kind, fields) { diagnostics.push([kind, fields.state]); } },
    windowsRendererPower: { dispose() {} },
    windowState: { flushScheduledSave() {} },
    queueAutoRestart: () => lifecycle.push('relaunch'),
    armQuitProtection: () => lifecycle.push('quit-deadline'),
    isAppQuitting: false,
    appServicesShutdownReady: false,
    appServicesClosePromise: null,
    libraryCatalogRecovery: {},
    closeLibraryCatalogRecovery: async () => {},
    openHomeControlHost: null,
    airPlayReceiverHost: null,
    disposeAirPlayIpc: null,
    networkOutputHost: null,
    disposeNetworkOutputIpc: null,
    disposePluginHostIpc: null,
    disposeAudioEngineIpc: null,
    disposeOpenHomeIpc: null,
    networkMusicHost: null,
    disposeNetworkMusicIpc: null,
    disposeIntegratedRemoteClientIpc: null,
    remoteControlHost: null,
    disposeRemoteControlIpc: null,
    alacPlaybackSource: null,
    disposePowerMonitorEvents: null,
    powerMonitor: new EventEmitter(),
    constants: { getMainWindow: () => window },
    ipcMain,
    Date: { now: () => now },
    setInterval(callback) {
      const id = ++nextTimer;
      timers.set(id, callback);
      return id;
    },
    clearInterval: id => timers.delete(id),
    console: Object.fromEntries(['log', 'warn', 'error'].map(level =>
      [level, (...args) => logs.push([level, ...args])]))
  });
  vm.runInContext([
    sourceBetween('async function closeApplicationServices()', '// Keep the main window hidden'),
    sourceBetween('// Renderer watchdog state', 'const disabledFeatures ='),
    sourceBetween("app.on('before-quit'", '// Export functions')
  ].join('\n'), context, { filename: mainPath });
  return {
    context, app, ipcMain, handlers, lifecycle, logs, timers, window, diagnostics,
    advance(milliseconds) {
      now += milliseconds;
      for (const callback of [...timers.values()]) callback();
    },
    invoke(channel, ...args) {
      const handler = handlers.get(channel);
      assert.equal(typeof handler, 'function', `No handler registered for '${channel}'`);
      return handler({ sender: window.webContents }, ...args);
    }
  };
}

test('renderer and main-process scheduling delays never terminate or relaunch the application', () => {
  const harness = createMainHarness();
  const { context, ipcMain, lifecycle, logs, timers } = harness;
  context.startWatchdog();
  ipcMain.emit('renderer-ping');

  // A delayed main-process tick must be as harmless as a delayed renderer ping.
  for (const delay of [16_000, 60_000, 3_600_000, 86_400_000]) {
    harness.advance(delay);
    assert.deepEqual(lifecycle, []);
    assert.equal(timers.size, 1);
  }
  assert.equal(logs.filter(([level]) => level === 'warn').length, 1);

  ipcMain.emit('renderer-ping');
  harness.advance(2_000);
  assert.deepEqual(lifecycle, []);
  assert.equal(logs.filter(([, message]) => message.includes('responsive again')).length, 1);
  harness.advance(16_000);
  assert.equal(logs.filter(([level]) => level === 'warn').length, 2);
  assert.deepEqual(harness.diagnostics, [['watchdog', 'delayed'], ['watchdog', 'responsive'], ['watchdog', 'delayed']]);
  assert.deepEqual(lifecycle, []);
});

test('navigation and system sleep pause diagnostics until the next renderer heartbeat or resume', () => {
  const harness = createMainHarness();
  const { context, ipcMain, lifecycle, logs } = harness;
  context.startWatchdog();
  context.registerWatchdogPowerEvents();
  ipcMain.emit('renderer-ping');
  harness.invoke('renderer-watchdog-disarm', 'navigation');
  harness.advance(60_000);
  assert.equal(logs.filter(([level]) => level === 'warn').length, 0);

  ipcMain.emit('renderer-ping');
  context.powerMonitor.emit('suspend');
  ipcMain.emit('renderer-ping');
  harness.advance(86_400_000);
  context.powerMonitor.emit('resume');
  harness.advance(2_000);
  assert.equal(logs.filter(([level]) => level === 'warn').length, 0);
  harness.advance(16_000);
  assert.equal(logs.filter(([level]) => level === 'warn').length, 1);
  assert.deepEqual(lifecycle, []);
});

test('late renderer pings and arm requests cannot restart monitoring during explicit shutdown', async () => {
  const harness = createMainHarness();
  const { context, app, ipcMain, logs, lifecycle, timers } = harness;
  context.startWatchdog();
  ipcMain.emit('renderer-ping');
  app.emit('before-quit', { preventDefault() {} });
  const logCount = logs.length;
  ipcMain.emit('renderer-ping');
  harness.invoke('renderer-watchdog-arm', 'late-renderer');
  assert.equal(logs.length, logCount);
  assert.equal(timers.size, 0);
  assert.deepEqual(lifecycle, ['quit-deadline']);
  await context.closeApplicationServices();
});

test('service shutdown releases the Network Output IPC and disposes its host once', async () => {
  const harness = createMainHarness();
  const { context } = harness;
  const events = [];
  context.networkOutputHost = { dispose: () => { events.push('dispose'); return Promise.resolve(); } };
  context.disposeNetworkOutputIpc = () => events.push('ipc');
  await Promise.all([context.closeApplicationServices(), context.closeApplicationServices()]);
  assert.deepEqual(events, ['ipc', 'dispose']);
  assert.equal(context.networkOutputHost, null);
  assert.equal(context.disposeNetworkOutputIpc, null);
});

test('service shutdown releases VST 3 IPC, offline engines, and the catalog once', async () => {
  const { context } = createMainHarness();
  const events = [];
  context.disposePluginHostHandlers = () => events.push('ipc');
  context.pluginHostOffline = { close: () => events.push('offline') };
  context.pluginHostCatalog = { close: () => events.push('catalog') };
  vm.runInContext(sourceBetween('  disposePluginHostIpc = () => {', '  void pluginHostCatalog.rescan();'),
    context, { filename: mainPath });
  await Promise.all([context.closeApplicationServices(), context.closeApplicationServices()]);
  assert.deepEqual(events, ['ipc', 'offline', 'catalog']);
  assert.equal(context.disposePluginHostIpc, null);
});

test('application quit keeps the audio engine until the main window closes, then waits for its process', async () => {
  const { context, app, ipcMain, handlers, lifecycle, window } = createMainHarness();
  context.libraryCatalogRecovery = null;
  let finishExit;
  const exited = new Promise(resolve => { finishExit = resolve; });
  let stopRequests = 0;
  context.disposeAudioEngineIpc = registerAudioEngineIpc({
    ipcMain,
    host: { stop() { stopRequests++; return exited; } }
  });
  assert.equal(handlers.has('audio-engine:start'), true);
  let deferredQuits = 0;
  const event = { preventDefault() { deferredQuits++; } };
  try {
    app.emit('before-quit', event);
    assert.equal(deferredQuits, 1);
    assert.equal(window.closeRequests, 1);
    // The renderer still needs the audio engine while the window is closing.
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(handlers.has('audio-engine:start'), true);
    assert.equal(stopRequests, 0);
    // A repeated request neither closes the window again nor stops services.
    app.emit('before-quit', event);
    assert.equal(deferredQuits, 2);
    assert.equal(window.closeRequests, 1);
    window.emit('closed');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(handlers.has('audio-engine:start'), false);
    assert.equal(ipcMain.listenerCount('audio-engine:startup-driver'), 0);
    assert.equal(stopRequests, 1);
    assert.equal(lifecycle.includes('quit'), false);
  } finally {
    finishExit();
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lifecycle.filter(event => event === 'quit'), ['quit']);
  // Once services are closed, the resumed quit proceeds without another deferral.
  app.emit('before-quit', event);
  assert.equal(deferredQuits, 2);
});

test('application quit closes services without waiting when the main window is already destroyed', async () => {
  const { context, app, lifecycle, window } = createMainHarness();
  window.destroyed = true;
  let disposed = 0;
  context.networkOutputHost = { dispose: async () => { disposed++; } };
  app.emit('before-quit', { preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(window.closeRequests, 0);
  assert.equal(disposed, 1);
  assert.deepEqual(lifecycle.filter(event => event === 'quit'), ['quit']);
});

test('service shutdown closes the catalog and waits for every service even when a disposal fails', async () => {
  const harness = createMainHarness();
  const { context } = harness;
  const events = [];
  let finishOutput;
  context.networkMusicHost = { dispose: async () => { throw new TypeError('music'); } };
  context.networkOutputHost = { dispose: () => new Promise(resolve => { finishOutput = () => { events.push('output'); resolve(); }; }) };
  context.closeLibraryCatalogRecovery = async () => { events.push('catalog'); };
  const closing = context.closeApplicationServices();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['catalog']);
  finishOutput();
  await assert.rejects(closing, { name: 'TypeError', message: 'music' });
  assert.deepEqual(events, ['catalog', 'output']);
});

test('remote IPC remains registered through service shutdown and is released only at will-quit', async () => {
  const harness = createMainHarness();
  const { context, app, ipcMain, handlers, window } = harness;
  let finishDispose;
  const disposed = new Promise(resolve => { finishDispose = resolve; });
  context.remoteControlHost = { dispose: () => disposed };
  context.disposeRemoteControlIpc = registerRemoteControlIpc({
    ipcMain,
    getHost: () => context.remoteControlHost,
    getMainWindow: () => window
  });
  app.emit('before-quit', { preventDefault() {} });
  window.emit('closed');
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(harness.invoke(CHANNELS.state, { pipeline: [] }), false);
    assert.equal(harness.invoke(CHANNELS.rendererUnavailable), false);
    assert.equal(harness.invoke(CHANNELS.rendererReady).enabled, false);
    assert.equal(harness.invoke(PANEL_CHANNELS.getStatus).enabled, false);
    assert.equal(await harness.invoke(PANEL_CHANNELS.setEnabled, true), false);
    assert.throws(() => handlers.get(CHANNELS.state)({ sender: {} }), /invalid-sender/);
  } finally {
    finishDispose();
    await context.closeApplicationServices();
  }
  assert.equal(harness.invoke(CHANNELS.rendererUnavailable), false);
  app.emit('will-quit');
  assert.equal(handlers.has(CHANNELS.state), false);
  assert.equal(handlers.has(CHANNELS.rendererUnavailable), false);
  assert.equal(context.disposeRemoteControlIpc, null);
});
