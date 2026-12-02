'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { PluginHostCatalog } = require('../../electron/plugin-host-catalog.cjs');
const { AudioEngineHost } = require('../../electron/audio-engine-host.cjs');
const { registerPluginHostIpc, PLUGIN_HOST_CHANNELS } = require('../../electron/plugin-host-ipc.cjs');
const { createPluginHostOffline } = require('../../electron/plugin-host-offline.cjs');
const { createPluginHostPreset, MAX_PRESET_BYTES } = require('../../electron/plugin-host-preset.cjs');
const { kinds, CHUNK_BYTES, encodeFrame, frameReader, instrumentFrames } = require('../../electron/audio-engine-protocol.cjs');

const CID_A = 'EFFE7E01000000000000000000000001';
const CID_B = 'EFFE7E02000000000000000000000001';

async function startHost(t, { initialModules, offline = false, diagnostic = () => {} } = {}) {
  const child = Object.assign(new EventEmitter(), { pid: 101, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 1;
    child.stdout.end();
    child.emit('close', 1, null);
  };
  child.stdin.on('finish', () => child.kill());
  const port = () => Object.assign(new EventEmitter(), { start() {}, close() {}, postMessage(message) { this.emit('sent', message); } });
  const control = port();
  const host = new AudioEngineHost({ root: '.', platform: 'linux', arch: 'arm64', testBackend: 'null', offline, diagnostic,
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control, { type: 'hello', version: 1, backends: ['null'] }));
      return child;
    } });
  t.after(() => host.stop());
  const read = frameReader(child.stdin);
  if (initialModules !== undefined) host.setPluginHostModules(initialModules);
  await host.start(offline ? 'null' : 'miniaudio', control, port());
  assert.equal((await read()).message.type, 'hello');
  const forwarded = [];
  control.on('sent', message => forwarded.push(message));
  const engineSends = (message, bytes) => child.stdout.write(encodeFrame(kinds.control, message, bytes));
  const engineSendsAttachment = (message, bytes) => {
    for (const frame of instrumentFrames(message, bytes)) child.stdout.write(frame);
  };
  return { host, control, read, forwarded, engineSends, engineSendsAttachment };
}

const settled = () => new Promise(resolve => setTimeout(resolve, 20));

test('VST 3 settings delegate catalog, preset, and render operations to main and release their handlers', async () => {
  const handlers = new Map();
  const ipcMain = {
    handle: (channel, handler) => handlers.set(channel, handler),
    removeHandler: channel => handlers.delete(channel)
  };
  const deliveries = [];
  const logs = [];
  let destroyed = false;
  const mainFrame = {};
  const contents = { mainFrame, isDestroyed: () => destroyed, send: (...message) => deliveries.push(message) };
  const window = { webContents: contents };
  const calls = [];
  const record = action => (...args) => {
    calls.push([action, ...args]);
    return { ok: true };
  };
  const snapshot = { classes: [{ cid: CID_A, name: 'Gain' }] };
  let notify;
  let folderSelection = { canceled: true };
  let rescanError;
  const catalog = {
    snapshot: () => snapshot,
    rescan() {
      if (rescanError) throw rescanError;
      return record('rescan')();
    },
    onChange(listener) {
      notify = listener;
      return () => { notify = null; };
    },
    addFolder: record('addFolder'), removeFolder: record('removeFolder'), retry: record('retry')
  };
  const dispose = registerPluginHostIpc({
    ipcMain, getMainWindow: () => window, catalog,
    showOpenDialog(owner, options) {
      assert.equal(owner, window);
      assert.deepEqual(options, { properties: ['openDirectory'] });
      return folderSelection;
    },
    preset: { importPreset: record('importPreset'), exportPreset: record('exportPreset') },
    offline: { start: record('offlineStart'), stop: record('offlineStop') },
    logger: { error: (...args) => logs.push(args) }
  });
  const invoke = (key, request, frame = mainFrame) =>
    handlers.get(PLUGIN_HOST_CHANNELS[key])({ sender: contents, senderFrame: frame }, request);
  assert.deepEqual(await invoke('catalog', undefined, {}), { ok: false });
  assert.equal(await invoke('catalog'), snapshot);
  notify(snapshot);
  destroyed = true;
  notify(snapshot);
  assert.deepEqual(deliveries, [[PLUGIN_HOST_CHANNELS.catalogChanged, snapshot]]);

  assert.deepEqual(await invoke('addFolder'), { ok: false, cancelled: true });
  const folder = path.resolve('Test Plug-ins');
  folderSelection = { canceled: false, filePaths: [folder] };
  const operations = [
    ['rescan', undefined], ['addFolder', undefined], ['removeFolder', { id: 'folder' }],
    ['retry', { fid: 'failed-plugin' }], ['importPreset', { id: 1, format: 'au' }], ['exportPreset', { id: 'node-2', format: 'vst3' }],
    ['offlineStart', { slot: 'analysis' }], ['offlineStop', { slot: 'analysis' }]
  ];
  for (const [key, request] of operations) assert.deepEqual(await invoke(key, request), { ok: true });
  assert.deepEqual(calls, [['rescan'], ['addFolder', folder], ['removeFolder', 'folder'], ['retry', 'failed-plugin'],
    ['importPreset', 1, 'au'], ['exportPreset', 'node-2', 'vst3'], ['offlineStart', 'analysis'], ['offlineStop', 'analysis']]);
  rescanError = new Error('Scan failed');
  assert.deepEqual(await invoke('rescan'), { ok: false });
  assert.equal(logs[0][1], rescanError);
  dispose();
  assert.equal(notify, null);
  assert.equal(handlers.size, 0);
});

function offlineFixture() {
  const hosts = [];
  const channels = [];
  const deliveries = [];
  const warnings = [];
  const makeWindow = () => {
    const contents = new EventEmitter();
    contents.isDestroyed = () => false;
    contents.postMessage = (...args) => deliveries.push(args);
    return { webContents: contents };
  };
  const initialWindow = makeWindow();
  let window = initialWindow;
  const modules = [{ cid: CID_A, format: 'vst3', path: '/plug-ins/gain.vst3' }];
  const offline = createPluginHostOffline({
    createHost() {
      const host = {
        modules: [], starts: [], stops: 0, error: null,
        async start(...args) {
          this.starts.push(args);
          if (this.error) throw this.error;
          return 'baseline';
        },
        async stop() { this.stops++; },
        setPluginHostModules(value) { this.modules = value; }
      };
      hosts.push(host);
      return host;
    },
    MessageChannelMain: class {
      constructor() {
        this.port1 = {};
        this.port2 = { closed: false, close() { this.closed = true; } };
        channels.push(this);
      }
    },
    getMainWindow: () => window,
    getModules: () => modules,
    logger: { warn: (...args) => warnings.push(args) }
  });
  return { offline, hosts, channels, deliveries, warnings, modules, initialWindow, makeWindow,
    setWindow(value) { window = value; } };
}

test('offline VST 3 jobs own separate hosts and stop at document navigation or shutdown', async () => {
  const { offline, hosts, channels, deliveries, modules, initialWindow, makeWindow, setWindow } = offlineFixture();
  const contents = initialWindow.webContents;
  assert.deepEqual(await offline.start('file'), { ok: true });
  assert.deepEqual(await offline.start('analysis'), { ok: true });
  assert.equal(hosts.length, 2);
  for (const [index, slot] of ['file', 'analysis'].entries()) {
    const ports = channels.slice(index * 3, index * 3 + 3);
    assert.deepEqual(hosts[index].starts, [['null', ...ports.map(channel => channel.port1)]]);
    assert.equal(hosts[index].modules, modules);
    assert.deepEqual(deliveries[index], ['plugin-host-v1:offline-ports', { slot, variant: 'baseline' },
      ports.map(channel => channel.port2)]);
  }
  offline.setModules([]);
  assert.deepEqual(hosts.map(host => host.modules), [[], []]);
  contents.emit('did-start-navigation', {}, 'same', true, true);
  contents.emit('did-start-navigation', {}, 'frame', false, false);
  assert.deepEqual(hosts.map(host => host.stops), [0, 0]);
  assert.deepEqual(await offline.stop('analysis'), { ok: true });
  assert.deepEqual(hosts.map(host => host.stops), [0, 1]);
  contents.emit('did-start-navigation', {}, 'new-document', false, true);
  assert.deepEqual(hosts.map(host => host.stops), [1, 2]);

  const replacement = makeWindow();
  setWindow(replacement);
  assert.deepEqual(await offline.start('file'), { ok: true });
  assert.equal(hosts.length, 2);
  for (const event of ['destroyed', 'render-process-gone', 'did-start-navigation']) {
    assert.equal(contents.listenerCount(event), 0);
    assert.equal(replacement.webContents.listenerCount(event), 1);
  }
  await offline.close();
  assert.equal(replacement.webContents.listenerCount('did-start-navigation'), 0);
  assert.deepEqual(hosts.map(host => host.stops), [2, 3]);
});

test('failed offline startup releases untransferred ports and stops its host', async () => {
  const { offline, hosts, channels, deliveries, warnings, setWindow } = offlineFixture();
  await offline.start('file');
  const error = new Error('The engine did not start');
  hosts[0].error = error;
  assert.deepEqual(await offline.start('file'), { ok: false });
  assert.equal(deliveries.length, 1);
  assert.ok(channels.slice(3).every(channel => channel.port2.closed));
  assert.equal(hosts[0].stops, 1);
  assert.equal(warnings[0][1], error);
  setWindow(null);
  assert.deepEqual(await offline.start('analysis'), { ok: false });
  assert.equal(hosts.length, 1);
  await offline.close();
});

test('an initialized empty VST 3 catalog reaches a new offline engine before its pipeline', async t => {
  const { control, read } = await startHost(t, { initialModules: [], offline: true });
  const pipeline = { type: 'configurePipeline', plugins: [{ id: 1, type: 'Vst3Plugin', cid: CID_A }] };
  control.emit('message', { data: pipeline });
  assert.deepEqual((await read()).message, { type: 'pluginHostModules', modules: [] });
  assert.deepEqual((await read()).message, pipeline);
});

test('a deterministic load failure identifies the launched module without exposing its path to the renderer', async t => {
  const { host, control, read, forwarded, engineSends } = await startHost(t);
  const failures = [];
  host.onPluginHostFailure = (cid, modulePath, reason) => failures.push([cid, modulePath, reason]);
  const au = '617566784574476E45745473';
  const original = { cid: CID_A, modulePath: '/modules/original.vst3' };
  const other = { cid: CID_B, modulePath: '/modules/other.vst3' };
  host.setPluginHostModules([{ cid: CID_A, format: 'vst3', path: '/modules/duplicate.vst3' }]);
  assert.equal((await read()).message.type, 'pluginHostModules');
  control.emit('message', { data: { type: 'configurePipeline', branch: 0, plugins: [{ id: 1, type: 'Vst3Plugin', cid: CID_B }] } });
  assert.equal((await read()).message.plugins[0].cid, CID_B);
  for (const message of [
    { type: 'pluginHostState', id: 1, branch: 1, state: 'failed', reason: 'class', latency: 0, ...other },
    { type: 'pluginHostState', id: 1, branch: 0, state: 'crashed', latency: 0 },
    // A host that did not start, or one that rejected the session's setup, may start later.
    { type: 'pluginHostState', id: 1, branch: 0, state: 'failed', reason: 'start', latency: 0, ...original },
    { type: 'pluginHostState', id: 1, branch: 0, state: 'failed', reason: 'setup', latency: 0, ...original },
    { type: 'pluginHostState', id: 2, branch: 0, state: 'failed', reason: 'load', latency: 0 },
    { type: 'pluginHostState', id: 1, branch: 0, state: 'failed', reason: 'load', latency: 0, ...original },
    { type: 'pluginHostState', id: 3, state: 'failed', reason: 'load', cid: au }
  ]) engineSends(message);
  await settled();
  assert.deepEqual(failures, [[CID_B, other.modulePath, 'noClass'], [CID_A, original.modulePath, 'load'], [au, undefined, 'load']]);
  assert.equal(forwarded.filter(message => message.type === 'pluginHostState').length, 7, 'the renderer still sees every state');
  assert.ok(forwarded.every(message => !Object.hasOwn(message, 'cid') && !Object.hasOwn(message, 'modulePath')));
});

test('main exchanges preset bytes with the engine and keeps the replies to itself', async t => {
  const { host, read, forwarded, engineSends } = await startHost(t);
  const imported = host.pluginHostRequest({ type: 'pluginHostPresetImport', id: 3 }, Uint8Array.of(1, 2, 3));
  const sent = await read();
  assert.equal(sent.message.type, 'pluginHostPresetImport');
  assert.equal(sent.message.id, 3);
  assert.deepEqual([...sent.attachment], [1, 2, 3]);
  engineSends({ type: 'pluginHostPresetResult', id: 3, requestId: sent.message.requestId, ok: false, reason: 'classMismatch' });
  assert.equal((await imported).reason, 'classMismatch');

  const exported = host.pluginHostRequest({ type: 'pluginHostPresetExport', id: 3 });
  const request = (await read()).message;
  engineSends({ type: 'pluginHostPresetData', id: 3, requestId: request.requestId, ok: true }, Uint8Array.of(9));
  assert.deepEqual([...new Uint8Array((await exported).attachment)], [9]);
  assert.deepEqual(forwarded, []);

  const pending = host.pluginHostRequest({ type: 'pluginHostPresetExport', id: 3 });
  await read();
  await host.stop();
  assert.equal(await pending, null, 'a stopped engine answers no request');
  assert.equal(await host.pluginHostRequest({ type: 'pluginHostPresetExport', id: 3 }), null);
});

test('large VST 3 state travels between the renderer and engine with its revision intact', { timeout: 3000 }, async t => {
  const { control, read, engineSendsAttachment } = await startHost(t);
  const bytes = Buffer.alloc(CHUNK_BYTES + 1, 5);
  bytes[CHUNK_BYTES] = 8;
  const header = { type: 'pluginHostSetState', id: 3, rev: 4 };
  control.emit('message', { data: { ...header, attachment: bytes } });
  const loaded = await read();
  assert.deepEqual(loaded.message, header);
  assert.deepEqual(loaded.attachment, bytes);

  const body = { type: 'pluginHostStateBody', id: 3, rev: 5 };
  const reply = once(control, 'sent');
  engineSendsAttachment(body, bytes);
  const [{ attachment, ...message }] = await reply;
  assert.deepEqual(message, body);
  assert.deepEqual(Buffer.from(attachment), bytes);
});

test('an unanswered VST 3 request expires without interrupting another request', { timeout: 3000 }, async t => {
  const { host, read, forwarded, engineSends } = await startHost(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = host.pluginHostRequest({ type: 'pluginHostPresetExport', id: 1 });
  const slowMessage = (await read()).message;
  t.mock.timers.tick(20_000);
  const active = host.pluginHostRequest({ type: 'pluginHostPresetExport', id: 2 });
  const activeMessage = (await read()).message;
  t.mock.timers.tick(10_000);
  assert.equal(await slow, null);
  engineSends({ type: 'pluginHostPresetData', id: 1, requestId: slowMessage.requestId, ok: true }, Uint8Array.of(1));
  engineSends({ type: 'pluginHostPresetData', id: 2, requestId: activeMessage.requestId, ok: true }, Uint8Array.of(2));
  assert.deepEqual([...new Uint8Array((await active).attachment)], [2]);
  assert.deepEqual(forwarded, [], 'late and active preset replies both stay in main');
});

test('a catalog write error leaves the engine available and reports its details in main', { timeout: 3000 }, async t => {
  const diagnostics = new EventEmitter();
  const { host, control, engineSends } = await startHost(t, {
    diagnostic: (...args) => diagnostics.emit('message', ...args)
  });
  const error = new Error('Catalog is read-only');
  host.onPluginHostFailure = async () => { throw error; };
  const logged = once(diagnostics, 'message');
  const forwarded = once(control, 'sent');
  engineSends({ type: 'pluginHostState', id: 3, state: 'failed', reason: 'load', cid: CID_A, modulePath: '/modules/gain.vst3' });
  assert.deepEqual(await forwarded, [{ type: 'pluginHostState', id: 3, state: 'failed', reason: 'load' }]);
  assert.deepEqual(await logged, ['[Plug-in host] The load failure could not be recorded:', error]);
  const ready = once(control, 'sent');
  engineSends({ type: 'pluginHostState', id: 4, state: 'ready' });
  assert.deepEqual(await ready, [{ type: 'pluginHostState', id: 4, state: 'ready' }]);
});

function presetFixture(t, reply) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'effetune-vst3-preset-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const requests = [];
  const dialog = { open: { canceled: true }, save: { canceled: true } };
  const preset = createPluginHostPreset({
    engine: { pluginHostRequest: async (message, bytes) => { requests.push({ message, bytes }); return reply(message); } },
    getMainWindow: () => null,
    showOpenDialog: async () => dialog.open,
    showSaveDialog: async (_owner, options) => { dialog.filters = options.filters; return dialog.save; }
  });
  return { root, requests, dialog, preset };
}

test('Import sends the chosen file and reports why the plug-in refused it', async t => {
  let answer = { ok: true };
  const { root, requests, dialog, preset } = presetFixture(t, () => answer);
  assert.deepEqual(await preset.importPreset(3, 'vst3'), { ok: false, cancelled: true });
  const file = path.join(root, 'a.vstpreset');
  fs.writeFileSync(file, Uint8Array.of(5, 6));
  dialog.open = { canceled: false, filePaths: [file] };
  assert.deepEqual(await preset.importPreset(3, 'vst3'), { ok: true, cancelled: false });
  assert.deepEqual(requests[0].message, { type: 'pluginHostPresetImport', id: 3 });
  assert.deepEqual([...requests[0].bytes], [5, 6]);
  answer = { ok: false, reason: 'classMismatch' };
  assert.deepEqual(await preset.importPreset(3, 'vst3'), { ok: false, cancelled: false, reason: 'classMismatch' });
  answer = null;
  assert.deepEqual(await preset.importPreset(3, 'vst3'), { ok: false, cancelled: false, reason: 'notReady' });
  fs.truncateSync(file, MAX_PRESET_BYTES + 1);
  assert.deepEqual(await preset.importPreset(3, 'vst3'), { ok: false, cancelled: false, reason: 'rejected' });
  assert.equal(requests.length, 3, 'an oversized file is not sent');
});

test('Export writes the bytes read after the dialog closes', async t => {
  let answer = { ok: true, attachment: Uint8Array.of(7, 8).buffer };
  const { root, requests, dialog, preset } = presetFixture(t, () => answer);
  assert.deepEqual(await preset.exportPreset(3, 'au'), { ok: false, cancelled: true });
  assert.equal(requests.length, 0);
  const file = path.join(root, 'b.aupreset');
  dialog.save = { canceled: false, filePath: file };
  assert.deepEqual(await preset.exportPreset(3, 'au'), { ok: true, cancelled: false });
  assert.deepEqual([...fs.readFileSync(file)], [7, 8]);
  assert.deepEqual(dialog.filters, [{ name: 'Audio Unit Preset', extensions: ['aupreset'] }]);
  answer = { ok: false };
  fs.rmSync(file);
  assert.deepEqual(await preset.exportPreset(3, 'au'), { ok: false, cancelled: false, reason: 'rejected' });
  assert.equal(fs.existsSync(file), false);
});

test('repeated load failures quarantine only the module that was launched', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'effetune-vst3-failure-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const catalog = new PluginHostCatalog({ file: path.join(root, 'vst3-catalog.json'), hostPath: path.join(root, 'none'), folders: [], diagnostic() {}, now: () => 42 });
  t.after(() => catalog.close());
  const entry = (name, cid) => [path.join(root, name), { path: path.join(root, name), mtime: 1, size: 1, classes: [{ cid, name, vendor: 'V', version: '1', kind: 'fx' }], failure: null }];
  catalog.entries = new Map([entry('first.vst3', CID_A), entry('second.vst3', CID_A), entry('other.vst3', CID_B)]);
  const snapshots = [];
  catalog.onChange(snapshot => snapshots.push(snapshot));
  const first = path.join(root, 'first.vst3');
  assert.deepEqual(await catalog.recordFailure(CID_A, first, 'load'), { ok: true });
  assert.deepEqual(snapshots.at(-1).failures.map(({ file, reason, at, cids }) => [file, reason, at, cids]), [['first.vst3', 'load', 42, [CID_A]]]);
  assert.equal(JSON.stringify(snapshots.at(-1).failures).includes(root), false, 'failures carry no path');
  assert.deepEqual(catalog.modules().map(({ path: modulePath }) => path.basename(modulePath)), ['second.vst3', 'other.vst3']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'vst3-catalog.json'), 'utf8')).modules[0].failure.reason, 'load');
  assert.deepEqual(await catalog.recordFailure(CID_A, first, 'load'), { ok: true });
  assert.equal(snapshots.length, 1);
  assert.deepEqual(catalog.modules().map(({ path: modulePath }) => path.basename(modulePath)), ['second.vst3', 'other.vst3']);
  assert.deepEqual(await catalog.recordFailure(CID_B, first, 'load'), { ok: false });
});
