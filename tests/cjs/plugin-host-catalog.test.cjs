'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { PluginHostCatalog, fileId, standardFolders } = require('../../electron/plugin-host-catalog.cjs');
const { AudioEngineHost, rendererFrameAllowed } = require('../../electron/audio-engine-host.cjs');
const { kinds, encodeFrame, frameReader } = require('../../electron/audio-engine-protocol.cjs');

// The real host and test plug-ins from `npm run build:audio-engine` and `npm run test:audio-engine`.
const outDir = path.resolve(__dirname, '../../out/native/audio-engine', `${process.platform}-${process.arch}`);
const hostPath = path.join(outDir, `effetune-plugin-host${process.platform === 'win32' ? '.exe' : ''}`);

function testPluginsDir() {
  const testsDir = path.join(outDir, 'tests');
  const names = fs.existsSync(testsDir) ? fs.readdirSync(testsDir) : [];
  for (const config of ['Release', 'Debug']) {
    const name = names.find(candidate => candidate.endsWith(`-baseline-${config}-tests`)
      && fs.existsSync(path.join(testsDir, candidate, 'vst3-test-plugins')));
    if (name) return path.join(testsDir, name, 'vst3-test-plugins');
  }
  return null;
}
const plugins = testPluginsDir();

// Matches requireExecutableEnv in tools/audio-engine-session.mjs.
function available(t) {
  if (fs.existsSync(hostPath) && plugins) return true;
  assert.notEqual(process.env.EFFETUNE_AUDIO_ENGINE_REQUIRED, '1', 'Build the native audio engine and its tests first');
  t.skip('Build the native audio engine and its tests first.');
  return false;
}

const CIDS = {
  gain: 'EFFE7E01000000000000000000000001',
  latency: 'EFFE7E02000000000000000000000001',
  instrument: 'EFFE7E03000000000000000000000001',
  fault: 'EFFE7E04000000000000000000000001'
};
const MODULE_INFO_CID = 'ABCDEF0123456789ABCDEF0123456789';

function fixture(t, names) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'effetune-vst3-catalog-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const folder = path.join(root, 'plug-ins');
  for (const name of names) {
    fs.cpSync(path.join(plugins, `effetune-test-${name}.vst3`), path.join(folder, 'Vendor', `effetune-test-${name}.vst3`), { recursive: true });
  }
  return { root, folder, file: path.join(root, 'vst3-catalog.json') };
}

// A bundle described by moduleinfo.json whose binary is not a loadable module: the scan must not
// run its code.
function writeModuleInfoBundle(folder) {
  const bundle = path.join(folder, 'Info.vst3');
  const arch = process.arch === 'arm64' ? (process.platform === 'win32' ? 'arm64' : 'aarch64') : 'x86_64';
  const binary = process.platform === 'win32' ? path.join(bundle, 'Contents', `${arch}-win`, 'Info.vst3')
    : process.platform === 'darwin' ? path.join(bundle, 'Contents', 'MacOS', 'Info')
      : path.join(bundle, 'Contents', `${arch}-linux`, 'Info.so');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, 'not a module');
  fs.mkdirSync(path.join(bundle, 'Contents', 'Resources'), { recursive: true });
  const audioClass = { CID: MODULE_INFO_CID.toLowerCase(), Category: 'Audio Module Class', Name: 'Info "Synth"', Vendor: 'Info Vendor',
    Version: '2.0', SDKVersion: 'VST 3.8', 'Sub Categories': ['Instrument', 'Fx'], 'Class Flags': 0, Cardinality: 2147483647 };
  const controller = { ...audioClass, CID: '00000000000000000000000000000002', Category: 'Component Controller Class', 'Sub Categories': [] };
  fs.writeFileSync(path.join(bundle, 'Contents', 'Resources', 'moduleinfo.json'), JSON.stringify({
    Name: 'Info', Version: '2.0',
    'Factory Info': { Vendor: 'Info Vendor', URL: '', 'E-Mail': '', Flags: { Unicode: true, 'Classes Discardable': false, 'Component Non Discardable': false } },
    Compatibility: [], Classes: [audioClass, controller]
  }));
  return bundle;
}

function createCatalog(t, options) {
  const catalog = new PluginHostCatalog({ hostPath, folders: [], diagnostic: () => {}, ...options });
  t.after(() => catalog.close());
  catalog.scanAudioUnits = async () => {};
  const scanned = [];
  const scanModule = catalog.scanModule.bind(catalog);
  catalog.scanModule = modulePath => {
    scanned.push(path.basename(modulePath));
    return scanModule(modulePath);
  };
  return { catalog, scanned };
}

test('enumerates the test plug-ins and keeps module paths out of the renderer snapshot', async t => {
  if (!available(t)) return;
  const { root, folder, file } = fixture(t, ['gain', 'latency', 'instrument', 'fault']);
  writeModuleInfoBundle(folder);
  const { catalog } = createCatalog(t, { file });
  const changes = [];
  catalog.onChange(snapshot => changes.push(snapshot));

  assert.deepEqual(await catalog.addFolder(folder), { ok: true });
  const snapshot = catalog.snapshot();
  assert.deepEqual(snapshot.failures, []);
  assert.equal(snapshot.scanning, false);
  assert.deepEqual(snapshot.classes.map(({ cid, kind }) => [cid, kind]).sort(), [
    [MODULE_INFO_CID, 'inst'], [CIDS.gain, 'fx'], [CIDS.latency, 'fx'], [CIDS.instrument, 'inst'], [CIDS.fault, 'fx']
  ].sort());
  assert.deepEqual(snapshot.classes.find(item => item.cid === CIDS.gain),
    { cid: CIDS.gain, name: 'EffeTune Test Gain', vendor: 'EffeTune Test', version: '1.0.0', kind: 'fx', subCategories: ['Fx'], format: 'vst3' });
  // Both scan paths pass the subcategories through for the renderer's list categories.
  assert.deepEqual(snapshot.classes.find(item => item.cid === CIDS.instrument).subCategories, ['Instrument', 'Synth']);
  assert.deepEqual(snapshot.classes.find(item => item.cid === MODULE_INFO_CID).subCategories, ['Instrument', 'Fx']);
  assert.equal(snapshot.classes.find(item => item.cid === MODULE_INFO_CID).name, 'Info "Synth"');
  assert.equal(snapshot.folders.added.length, 1);
  assert.ok(changes.some(change => change.scanning) && changes.at(-1).scanning === false);

  const modules = catalog.modules();
  assert.equal(modules.length, 5);
  assert.equal(modules.find(item => item.cid === CIDS.gain).path, path.join(folder, 'Vendor', 'effetune-test-gain.vst3'));
  for (const change of [...changes, snapshot]) {
    const text = JSON.stringify(change.classes) + JSON.stringify(change.failures);
    assert.ok(!text.includes(root) && !text.includes(JSON.stringify(root).slice(1, -1)));
  }

  const reloaded = new PluginHostCatalog({ file, hostPath, folders: [], diagnostic: () => {} });
  t.after(() => reloaded.close());
  assert.deepEqual(reloaded.snapshot(), snapshot);
  assert.deepEqual(reloaded.modules(), modules);

  assert.deepEqual(await catalog.removeFolder(snapshot.folders.added[0].id), { ok: true });
  assert.deepEqual(catalog.snapshot().classes, []);
  assert.deepEqual(catalog.modules(), []);
});

test('catalog registration, retry, and removal persist without running a real plug-in', async t => {
  const { folder, file } = fixture(t, []);
  const modulePath = writeModuleInfoBundle(folder);
  const { catalog } = createCatalog(t, { file, hostPath: process.execPath });
  const scanned = [];
  let result = { reason: 'load' };
  catalog.scanModule = async module => {
    scanned.push(module);
    return result;
  };
  assert.deepEqual(await catalog.addFolder(folder), { ok: true });
  const registered = catalog.snapshot();
  assert.deepEqual(registered.failures.map(({ file, reason }) => [file, reason]), [['Info.vst3', 'load']]);
  assert.deepEqual(await catalog.rescan(), { ok: true });
  assert.deepEqual(scanned, [modulePath], 'A failure is kept until Retry or the file changes');

  const classes = [{ cid: MODULE_INFO_CID, name: 'Synth', vendor: 'Vendor', version: '2.0', kind: 'inst',
    subCategories: ['Instrument', 'Synth'] }];
  result = { classes };
  assert.deepEqual(await catalog.retry(registered.failures[0].fid), { ok: true });
  assert.deepEqual(scanned, [modulePath, modulePath]);
  assert.deepEqual(catalog.snapshot().classes, classes.map(item => ({ ...item, format: 'vst3' })));

  const { catalog: reopened } = createCatalog(t, { file, hostPath: process.execPath });
  assert.deepEqual(reopened.modules(), [{ cid: MODULE_INFO_CID, format: 'vst3', path: modulePath }]);
  assert.deepEqual(await reopened.removeFolder(registered.folders.added[0].id), { ok: true });
  assert.deepEqual(reopened.snapshot().classes, []);
});

test('scans only new and changed modules', async t => {
  if (!available(t)) return;
  const { folder, file } = fixture(t, ['gain', 'latency']);
  const { catalog, scanned } = createCatalog(t, { file, folders: [folder] });
  await catalog.rescan();
  assert.deepEqual(scanned.sort(), ['effetune-test-gain.vst3', 'effetune-test-latency.vst3']);

  scanned.length = 0;
  await catalog.rescan();
  assert.deepEqual(scanned, []);

  const contents = path.join(folder, 'Vendor', 'effetune-test-gain.vst3', 'Contents');
  const binary = process.platform === 'darwin' ? path.join(contents, 'MacOS', 'effetune-test-gain')
    : process.platform === 'win32' ? path.join(contents, 'x86_64-win', 'effetune-test-gain.vst3')
      : path.join(contents, `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-linux`, 'effetune-test-gain.so');
  const later = new Date(fs.statSync(binary).mtimeMs + 5000);
  fs.utimesSync(binary, later, later);
  await catalog.rescan();
  assert.deepEqual(scanned, ['effetune-test-gain.vst3']);

  fs.rmSync(path.join(folder, 'Vendor', 'effetune-test-latency.vst3'), { recursive: true });
  await catalog.rescan();
  assert.deepEqual(catalog.modules().map(item => item.cid), [CIDS.gain]);
});

test('retains a failed scan until an explicit retry', async t => {
  if (!available(t)) return;
  const { folder, file } = fixture(t, ['gain']);
  const { catalog, scanned } = createCatalog(t, { file, folders: [folder], now: () => 1234 });
  t.mock.method(catalog, 'scanModule', async modulePath => {
    scanned.push(path.basename(modulePath));
    return { reason: 'timeout' };
  }, { times: 1 });
  await catalog.rescan();
  const [failure] = catalog.snapshot().failures;
  const modulePath = path.join(folder, 'Vendor', 'effetune-test-gain.vst3');
  assert.deepEqual(failure, { fid: fileId(modulePath), format: 'vst3', file: 'effetune-test-gain.vst3', reason: 'timeout', at: 1234, cids: [] });
  assert.deepEqual(catalog.modules(), []);

  await catalog.rescan();
  assert.equal(scanned.length, 1);
  assert.equal(catalog.snapshot().failures.length, 1);

  assert.deepEqual(await catalog.retry('0'.repeat(24)), { ok: false });
  assert.deepEqual(await catalog.retry(failure.fid), { ok: true });
  assert.equal(scanned.length, 2);
  assert.deepEqual(catalog.snapshot().failures, []);
  assert.deepEqual(catalog.modules().map(item => item.cid), [CIDS.gain]);
});

test('records a host that exits without a valid result as a crash', async t => {
  if (!available(t)) return;
  const { folder, file } = fixture(t, ['gain']);
  // Node rejects --scan as an unknown option and exits with an error.
  const { catalog } = createCatalog(t, { file, folders: [folder], hostPath: process.execPath });
  await catalog.rescan();
  assert.deepEqual(catalog.snapshot().failures.map(item => item.reason), ['crash']);
});

function catalogWithSpawn(t, spawn, options) {
  const childProcess = require('node:child_process');
  const catalogPath = require.resolve('../../electron/plugin-host-catalog.cjs');
  const originalSpawn = childProcess.spawn;
  const cachedCatalog = require.cache[catalogPath];
  childProcess.spawn = spawn;
  let FreshCatalog;
  try {
    delete require.cache[catalogPath];
    ({ PluginHostCatalog: FreshCatalog } = require(catalogPath));
  } finally {
    childProcess.spawn = originalSpawn;
    require.cache[catalogPath] = cachedCatalog;
  }
  const catalog = new FreshCatalog({ platform: 'linux', hostPath: process.execPath, folders: [], diagnostic: () => {}, ...options });
  t.after(() => catalog.close());
  return catalog;
}

test('the standard VST 3 folders match each platform and ignore unavailable Windows variables', () => {
  const home = path.resolve('home');
  const commonFiles = path.resolve('common');
  const localData = path.resolve('local');
  assert.deepEqual(standardFolders({ platform: 'win32', env: { CommonProgramFiles: commonFiles, LOCALAPPDATA: localData } }),
    [path.join(commonFiles, 'VST3'), path.join(localData, 'Programs', 'Common', 'VST3')]);
  assert.deepEqual(standardFolders({ platform: 'win32', env: {} }), []);
  assert.deepEqual(standardFolders({ platform: 'darwin', home }),
    ['/Library/Audio/Plug-Ins/VST3', path.join(home, 'Library/Audio/Plug-Ins/VST3')]);
  assert.deepEqual(standardFolders({ platform: 'linux', home }), [path.join(home, '.vst3'), '/usr/lib/vst3', '/usr/local/lib/vst3']);
});

test('publishes partial scan results and persists usable modules alongside failures', { timeout: 3000 }, async t => {
  const { folder, file } = fixture(t, []);
  fs.mkdirSync(folder);
  const audioClass = { cid: CIDS.gain, name: 'Gain', vendor: 'Vendor', version: '1.0', kind: 'fx', subCategories: ['Fx'] };
  const names = ['A-Gain.vst3', 'B-NoClass.vst3', 'C-Unresponsive.vst3'];
  for (const name of names) fs.writeFileSync(path.join(folder, name), 'scan fixture');
  const launched = [];
  const diagnostics = [];
  const catalog = catalogWithSpawn(t, (executable, [operation, modulePath]) => {
    assert.equal(executable, process.execPath);
    assert.equal(operation, '--scan');
    const name = path.basename(modulePath);
    launched.push(name);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: 1 });
    child.kill = signal => child.emit('close', null, signal);
    if (name === names[2]) return child;
    queueMicrotask(() => {
      const result = name === names[0] ? { ok: true, classes: [audioClass] } : { ok: false, reason: 'noClass' };
      child.stdout.end(JSON.stringify(result));
      if (!result.ok) child.stderr.end('No audio module class\n');
      child.emit('exit', 0);
      child.emit('close', 0);
    });
    return child;
  }, { file, concurrency: 1, scanTimeoutMs: 30, now: () => 42, diagnostic: (...args) => diagnostics.push(args) });

  const updates = [];
  const unsubscribe = catalog.onChange(snapshot => updates.push(snapshot));
  assert.deepEqual(await catalog.addFolder(folder), { ok: true });
  assert.deepEqual(launched, names);
  assert.equal(updates[0].scanning, true);
  assert.deepEqual(updates[0].classes, []);
  assert.equal(updates[1].scanning, true);
  assert.deepEqual(updates[1].classes, [{ ...audioClass, format: 'vst3' }]);
  assert.deepEqual(updates[1].failures, []);
  const snapshot = updates.at(-1);
  assert.equal(snapshot.scanning, false);
  assert.deepEqual(snapshot.failures.map(({ file: module, reason, at }) => [module, reason, at]),
    [[names[1], 'noClass', 42], [names[2], 'timeout', 42]]);
  assert.equal(diagnostics[0][1], 'No audio module class');

  unsubscribe();
  const updateCount = updates.length;
  assert.deepEqual(await catalog.addFolder(folder), { ok: true });
  assert.equal(updates.length, updateCount);
  assert.deepEqual(launched, names, 'unchanged failures are kept until Retry or modification');
  const reopened = new PluginHostCatalog({ file, hostPath: process.execPath, folders: [] });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.snapshot(), snapshot);
  assert.deepEqual(reopened.modules(), [{ cid: audioClass.cid, format: 'vst3', path: path.join(folder, names[0]) }]);
});

test('a scanner that cannot start settles and reports the startup error', { timeout: 1000 }, async t => {
  const { file } = fixture(t, []);
  const diagnostics = [];
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const catalog = catalogWithSpawn(t, () => child, { file, diagnostic: (...args) => diagnostics.push(args) });
  const scan = catalog.scanModule('Gain.vst3');
  child.emit('error', new Error('Permission denied'));
  assert.deepEqual(await scan, { reason: 'crash' });
  assert.equal(catalog.children.size, 0);
  assert.deepEqual(diagnostics, [['[Plug-in host] Scanning Gain.vst3 failed (crash).', 'Error: Permission denied']]);
});

test('a rejected VST 3 scan clears its progress and allows the queued rescan', async t => {
  const { file } = fixture(t, []);
  const { catalog } = createCatalog(t, { file, hostPath: process.execPath });
  const error = new Error('Discovery interrupted');
  t.mock.method(catalog, 'discover', async () => { throw error; }, { times: 1 });
  const scanning = [];
  catalog.onChange(snapshot => scanning.push(snapshot.scanning));

  const failed = catalog.rescan();
  const queued = catalog.rescan();
  await assert.rejects(failed, error);
  assert.deepEqual(await queued, { ok: true });
  assert.deepEqual(scanning, [true, false, true, false]);
});

test('settles a scan when the host exits but a plug-in helper process keeps the pipes open', async t => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: 1 });
  const catalog = catalogWithSpawn(t, () => child);
  const scan = catalog.scanModule('module.vst3');
  child.emit('exit', 1);
  assert.deepEqual(await scan, { reason: 'crash' });
  assert.equal(child.stdout.destroyed, true);
  assert.equal(catalog.children.size, 0);
});

// The fault plug-in crashes or hangs while its module loads when EFFETUNE_TEST_FAULT_LOAD is set.
for (const [mode, reason] of [['crash', 'crash'], ['hang', 'timeout']]) {
  test(`records a fault plug-in that ${mode === 'crash' ? 'crashes' : 'hangs'} while loading and does not read it again`, async t => {
    if (!available(t)) return;
    const { folder, file } = fixture(t, ['fault', 'gain']);
    const { catalog, scanned } = createCatalog(t, {
      file, folders: [folder], scanTimeoutMs: 3000, env: { ...process.env, EFFETUNE_TEST_FAULT_LOAD: mode }
    });
    await catalog.rescan();
    assert.deepEqual(catalog.snapshot().failures.map(item => [item.file, item.reason]), [['effetune-test-fault.vst3', reason]]);
    assert.deepEqual(catalog.modules().map(item => item.cid), [CIDS.gain]);
    scanned.length = 0;
    await catalog.rescan();
    assert.deepEqual(scanned, []);
  });
}

test('main sends the module map after hello, drops renderer frames that carry paths and names the editor owner', async t => {
  const child = Object.assign(new EventEmitter(), { pid: 101, exitCode: null, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.kill = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 1;
    child.stdout.end();
    child.emit('close', 1, null);
  };
  child.stdin.on('finish', () => child.kill());
  const port = () => Object.assign(new EventEmitter(), { start() {}, close() {}, postMessage() {} });
  const control = port(), feed = port();
  const dropped = [];
  const host = new AudioEngineHost({ root: '.', platform: 'linux', arch: 'arm64', testBackend: 'null',
    diagnostic: (...args) => dropped.push(args.at(-1)),
    processFactory() {
      child.stdout.write(encodeFrame(kinds.control, { type: 'hello', version: 1, backends: ['null'] }));
      return child;
    } });
  t.after(() => host.stop());
  const modules = [{ cid: CIDS.gain, format: 'vst3', path: '/plug-ins/effetune-test-gain.vst3' }];
  host.setPluginHostModules(modules);
  const read = frameReader(child.stdin);
  await host.start('miniaudio', control, feed);
  assert.equal((await read()).message.type, 'hello');
  assert.deepEqual((await read()).message, { type: 'pluginHostModules', modules });

  control.emit('message', { data: { type: 'pluginHostModules', modules } });
  control.emit('message', { data: { type: 'configurePipeline', branch: 0, plugins: [{ id: 1, cid: CIDS.gain, path: '/other.vst3' }] } });
  control.emit('message', { data: { type: 'pluginHostRetry', id: 1 } });
  assert.deepEqual((await read()).message, { type: 'pluginHostRetry', id: 1 });
  assert.deepEqual(dropped, ['pluginHostModules', 'configurePipeline']);

  // Main names the window an opening editor stays above; the renderer cannot.
  host.editorOwner = () => {
    const handle = Buffer.alloc(8);
    handle.writeBigUInt64LE(0x12345678n);
    return handle;
  };
  control.emit('message', { data: { type: 'pluginHostEditor', id: 1, open: true, owner: '1' } });
  assert.deepEqual((await read()).message, { type: 'pluginHostEditor', id: 1, open: true, owner: '305419896' });
  control.emit('message', { data: { type: 'pluginHostEditor', id: 1, open: false, owner: '1' } });
  assert.deepEqual((await read()).message, { type: 'pluginHostEditor', id: 1, open: false });

  host.setPluginHostModules([]);
  assert.deepEqual((await read()).message, { type: 'pluginHostModules', modules: [] });
});

test('drops renderer frames that carry module paths or main-only types', () => {
  for (const message of [
    { type: 'pluginHostModules', modules: [] },
    { type: 'pluginHostPresetImport', id: 1, requestId: 1 },
    { type: 'pluginHostPresetExport', id: 1, requestId: 1 },
    { type: 'pluginHostRetry', id: 1, path: 'C:/plug.vst3' },
    { type: 'pluginHostSetState', id: 1, rev: 1, module: 'plug.vst3' },
    { type: 'configurePipeline', branch: 0, plugins: [{ id: 1, cid: CIDS.gain, path: '/plug.vst3' }] },
    { type: 'configurePipeline', branch: 0, module: '/plug.vst3', plugins: [] }
  ]) assert.equal(rendererFrameAllowed(message), false, message.type);

  for (const message of [
    { type: 'pluginHostSetParam', id: 1, pid: 2, value: 0.5, end: true },
    { type: 'configurePipeline', branch: 0, plugins: [{ id: 1, cid: CIDS.gain, kind: 'fx' }] },
    { type: 'feed', path: 'unrelated' }
  ]) assert.equal(rendererFrameAllowed(message), true, message.type);
});


test('the Audio Unit registry is replaced and failures follow the class version', async t => {
  const { file } = fixture(t, []);
  const au = { cid: '617566784574476E45745473', name: 'Unit', vendor: 'Vendor', version: '1', kind: 'fx', subCategories: [] };
  const other = { ...au, cid: '61756D754574496E45745473', name: 'Synth', kind: 'inst' };
  let classes = [au, other];
  const launched = [];
  const spawn = (_host, args) => {
    launched.push(args);
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), pid: 1 });
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({ ok: true, classes }));
      child.emit('close', 0);
    });
    return child;
  };
  const catalog = catalogWithSpawn(t, spawn, { file, platform: 'darwin', now: () => 42 });
  const nonMac = catalogWithSpawn(t, spawn, { file });
  await nonMac.rescan();
  assert.deepEqual(launched, []);
  await catalog.rescan();
  assert.deepEqual(launched, [['--scan-au']]);
  assert.deepEqual(catalog.modules(), [au, other].map(({ cid }) => ({ cid, format: 'au' })));

  assert.deepEqual(await catalog.recordFailure(au.cid, undefined, 'load'), { ok: true });
  const expected = { fid: fileId(au.cid), format: 'au', name: au.name, reason: 'load', at: 42, cids: [au.cid] };
  classes = [au];
  await catalog.rescan();
  assert.deepEqual(catalog.snapshot().failures, [expected]);
  assert.deepEqual(catalog.modules(), []);
  const reloaded = catalogWithSpawn(t, spawn, { file, platform: 'darwin', now: () => 42 });
  assert.deepEqual(reloaded.snapshot().failures, [expected]);
  await catalog.retry(expected.fid);
  assert.deepEqual(catalog.snapshot().failures, []);
  assert.deepEqual(catalog.snapshot().classes, [{ ...au, format: 'au' }]);

  await catalog.recordFailure(au.cid, undefined, 'load');
  classes = [{ ...au, version: '2' }];
  await catalog.rescan();
  assert.deepEqual(catalog.snapshot().failures, []);
  await catalog.recordFailure(au.cid, undefined, 'load');
  classes = [];
  await catalog.rescan();
  assert.deepEqual(catalog.snapshot().failures, []);
  assert.deepEqual(catalog.snapshot().classes, []);
});
