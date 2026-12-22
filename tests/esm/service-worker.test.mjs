import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const {
  buildPrecacheSource,
  collectPrecacheUrls,
  collectStartupModules,
  generatePrecache
} = require('../../scripts/generate-sw-precache.js');
const backupRuntimeDependencies = [
  'features/measurement/dataStorage.js',
  'features/measurement/measurement-model.js',
  'features/measurement/audio-utils/channel-selection.js',
  'features/measurement/audio-utils/output-routing.js'
];
// Loaded on demand by Tonal Balance EQ's Copy as PEQ.
const peqCopyRuntimeDependencies = [
  'features/measurement/peq-calculator/design-utils.js',
  'features/measurement/peq-calculator/filter-response.js',
  'features/measurement/peq-calculator/optimization.js',
  'features/measurement/peq-calculator/peak-detection.js',
  'features/measurement/peq-calculator/peq-calculator.js',
  'features/measurement/peq-calculator/smoothing.js',
  'features/measurement/ui/peq-clipboard.js'
];
const multichannelHrirUrl = './js/speaker-virtualizer/hrir-multichannel-data.generated.js';
const stereoHrirUrl = './js/speaker-virtualizer/hrir-data.generated.js';

function createResponse(name, ok = true) {
  return {
    name,
    ok,
    clone() {
      return createResponse(`${name}:clone`, ok);
    }
  };
}

class StubRequest {
  constructor(url, init = {}) {
    this.url = url;
    this.cache = init.cache;
    this.integrity = init.integrity;
  }
}

function loadServiceWorker(options = {}) {
  const source = fs.readFileSync(new URL('../../sw.js', import.meta.url), 'utf8');
  const listeners = new Map();
  const putCalls = [];
  const matchCalls = [];
  const fetchCalls = [];
  const lifecycleCalls = [];
  const deletedCaches = [];
  // Earlier release caches: { name: { url: Response } }.
  const previousCaches = options.previousCaches ?? {};
  const currentEntries = new Map();
  const cacheKey = request => new URL(typeof request === 'string' ? request : request.url, 'https://example.test/sw.js').href;

  const cache = {
    async match(request) {
      matchCalls.push(request);
      return options.matchResponse ?? currentEntries.get(cacheKey(request))?.clone() ?? null;
    },
    async put(request, response) {
      putCalls.push([request, response]);
      currentEntries.set(cacheKey(request), response);
    }
  };
  const caches = {
    async open(name) {
      if (!(name in previousCaches)) return cache;
      return { async match(url) { return previousCaches[name][url] ?? null; } };
    },
    async keys() {
      return ['test-cache', 'unrelated-cache', ...Object.keys(previousCaches)];
    },
    async delete(name) {
      deletedCaches.push(name);
      return true;
    },
    async match(request) {
      throw new Error('A service worker must only read its current cache generation.');
    }
  };
  const selfRef = {
    location: {
      href: 'https://example.test/sw.js',
      origin: 'https://example.test'
    },
    EFFECTUNE_CACHE_VERSION: 'test-cache',
    EFFECTUNE_PRECACHE_URLS: options.precacheUrls ?? ['./effetune.html', './remote.html'],
    EFFECTUNE_PRECACHE_INTEGRITY: options.integrity ?? Object.fromEntries(
      (options.precacheUrls ?? []).map(url => [url, 'sha256-fixture'])
    ),
    EFFECTUNE_SIMD_PROBE_BYTES: [0, 97, 115, 109],
    WebAssembly: options.webAssembly,
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    skipWaiting() { lifecycleCalls.push('skipWaiting'); },
    clients: {
      claim() { lifecycleCalls.push('claim'); }
    }
  };
  const context = {
    self: selfRef,
    caches,
    URL,
    Request: StubRequest,
    Uint8Array,
    btoa,
    crypto: globalThis.crypto,
    importScripts() {},
    fetch: async request => {
      fetchCalls.push(request);
      if (options.fetchReject) throw new Error('network failed');
      const response = options.fetchResponse ?? createResponse(request.url);
      if (options.enforceIntegrity && request.integrity &&
          sriOf(new Uint8Array(await response.clone().arrayBuffer())) !== request.integrity) {
        throw new TypeError('integrity mismatch');
      }
      return response;
    }
  };
  vm.runInNewContext(source, context);
  return { deletedCaches, fetchCalls, lifecycleCalls, listeners, matchCalls, putCalls };
}

async function install(worker) {
  let installing;
  worker.listeners.get('install')({ waitUntil(promise) { installing = promise; } });
  await installing;
}

function sriOf(bytes) {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

function loadPrecacheUrls() {
  const source = fs.readFileSync(new URL('../../sw-precache.js', import.meta.url), 'utf8');
  const selfRef = {};
  vm.runInNewContext(source, { self: selfRef });
  return new Set(selfRef.EFFECTUNE_PRECACHE_URLS);
}

const preloadStartMarker = '<!-- Module preloads generated by npm run assets:web from the static import graph of js/app.js. -->';
const preloadEndMarker = '<!-- End of generated module preloads. -->';

function writeFixtureFile(root, relativePath, contents = `${relativePath}\n`) {
  const filePath = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function createPrecacheFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'effetune-precache-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const directory of ['js', 'plugins', 'images', 'presets']) {
    fs.mkdirSync(path.join(root, directory), { recursive: true });
  }

  for (const relativePath of [
    'css/effetune.css',
    'css/effetune-theme.css',
    'css/effetune-mobile.css',
    'css/effetune-library.css',
    'css/effetune-remote.css',
    'remote.html',
    'css/pipeline-analyzer.css',
    'css/user-data-backup.css',
    'manifest.json',
    'LICENSE',
    'js/vendor/sqlite/LICENSE.md',
    'js/audio/dsd/dsd-kernels.c',
    'js/audio/dsd/dst-decoder.c',
    'scripts/build-dsd-wasm.mjs',
    'sw.js'
  ]) {
    writeFixtureFile(root, relativePath);
  }
  writeFixtureFile(root, 'package.json', JSON.stringify({ version: '9.9.9' }));
  writeFixtureFile(root, 'features/effetune-benchmark.js', 'export const benchmark = true;\n');
  writeFixtureFile(root, 'features/benchmark-underrun-risk.js', 'export const risk = true;\n');
  writeFixtureFile(root, 'features/effetune-benchmark-score.js', 'export const score = true;\n');
  writeFixtureFile(root, 'features/benchmark-score-reference.js', 'export const reference = true;\n');
  for (const relativePath of collectPrecacheUrls(root)) {
    if (!relativePath.startsWith('features/') || fs.existsSync(path.join(root, relativePath))) continue;
    writeFixtureFile(root, relativePath, 'export {};\n');
  }
  writeFixtureFile(root, 'effetune.html', [
    '<head>',
    `    ${preloadStartMarker}`,
    `    ${preloadEndMarker}`,
    '    <script type="module" src="js/startup.js"></script>',
    '</head>',
    ''
  ].join('\n'));
  writeFixtureFile(root, 'js/app.js', 'console.log("first");\n');
  writeFixtureFile(root, 'js/audio/dsp-wasm-loader.js', 'export const SIMD_PROBE_BYTES = new Uint8Array([0, 97, 115, 109]);\n');
  writeFixtureFile(root, 'plugins/plugins.txt', 'plugins/test.js\n');
  writeFixtureFile(root, 'plugins/test.js', 'class TestPlugin {}\n');
  writeFixtureFile(root, 'plugins/dsp/effetune-dsp.wasm', Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  writeFixtureFile(root, 'plugins/dsp/effetune-dsp.debug.wasm', Buffer.from([0, 97, 115, 109]));
  writeFixtureFile(root, 'images/icon_192x192.png', Buffer.from([0, 1, 2, 3]));
  writeFixtureFile(root, 'presets/test.effetune_preset', 'preset=first\n');

  return root;
}

function collectPresetUrls(directoryUrl = new URL('../../presets/', import.meta.url), prefix = 'presets') {
  const urls = [];
  for (const entry of fs.readdirSync(directoryUrl, { withFileTypes: true })) {
    const relativePath = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      urls.push(...collectPresetUrls(new URL(`${entry.name}/`, directoryUrl), relativePath));
    } else if (entry.name === 'presets.txt' || entry.name.endsWith('.effetune_preset')) {
      urls.push(`./${relativePath}`);
    }
  }
  return urls.sort();
}

function runPrecacheCheck(root, fixtureScript) {
  return spawnSync(process.execPath, [fixtureScript, '--check'], {
    windowsHide: true,
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, NODE_PATH: fileURLToPath(new URL('../../node_modules', import.meta.url)) }
  });
}

function copyGenerator(root) {
  const fixtureScript = path.join(root, 'scripts', 'generate-sw-precache.js');
  fs.mkdirSync(path.dirname(fixtureScript), { recursive: true });
  fs.copyFileSync(new URL('../../scripts/generate-sw-precache.js', import.meta.url), fixtureScript);
  return fixtureScript;
}

function createNavigateRequest(url) {
  return {
    method: 'GET',
    mode: 'navigate',
    url
  };
}

async function dispatchFetch(listener, request) {
  let responsePromise = null;
  listener({
    request,
    respondWith(promise) {
      responsePromise = Promise.resolve(promise);
    }
  });
  return responsePromise;
}

test('precache contains system preset metadata and preset files', () => {
  const precacheUrls = loadPrecacheUrls();
  const presetUrls = collectPresetUrls();

  assert.ok(presetUrls.some(url => url.endsWith('.effetune_preset')));
  for (const presetUrl of presetUrls) {
    assert.ok(precacheUrls.has(presetUrl), `${presetUrl} should be precached`);
  }
});

test('precache retains application and third-party notices for offline use', () => {
  const precacheUrls = loadPrecacheUrls();
  for (const relativePath of [
    'LICENSE',
    'plugins/dsp/NOTICE.txt',
    'js/vendor/jszip-3.10.2.NOTICE.txt',
    'js/vendor/jsmediatags-3.9.7.NOTICE.txt',
    'js/vendor/music-metadata-browser.NOTICE.txt',
    'js/vendor/offline-audio-encoders.NOTICE.txt',
    'js/vendor/rolling-pcm-decoder-worker.NOTICE.txt',
    'js/vendor/sqlite/LICENSE.md'
  ]) {
    assert.ok(precacheUrls.has(`./${relativePath}`), `${relativePath} should be precached`);
  }
});

test('committed precache source matches the current precached assets', () => {
  const committedSource = fs.readFileSync(
    new URL('../../sw-precache.js', import.meta.url),
    'utf8'
  );

  assert.equal(committedSource, buildPrecacheSource().body);
  const urls = loadPrecacheUrls();
  for (const file of ['css/effetune-theme.css', 'js/theme-boot.js', 'js/theme-registry.mjs', 'plugins/theme-palette.js']) {
    assert.ok(urls.has('./' + file), file);
  }
});

test('precache contains committed baseline and SIMD DSP modules', () => {
  const precacheUrls = loadPrecacheUrls();

  assert.ok(precacheUrls.has('./plugins/dsp/effetune-dsp.wasm'));
  assert.ok(precacheUrls.has('./plugins/dsp/effetune-dsp.simd.wasm'));
  assert.ok(precacheUrls.has('./plugins/dsp/effetune-dsp.meta.json'));
});

test('precache manifest retains exact integrity for the on-demand multichannel HRIR', () => {
  const manifest = {};
  vm.runInNewContext(fs.readFileSync(new URL('../../sw-precache.js', import.meta.url), 'utf8'), { self: manifest });
  assert.ok(manifest.EFFECTUNE_PRECACHE_URLS.includes(multichannelHrirUrl));
  assert.equal(manifest.EFFECTUNE_PRECACHE_INTEGRITY[multichannelHrirUrl],
    sriOf(fs.readFileSync(new URL(`../../${multichannelHrirUrl.slice(2)}`, import.meta.url))));
});

test('precache contains the performance benchmark runtime', () => {
  const precacheUrls = loadPrecacheUrls();

  assert.ok(precacheUrls.has('./features/effetune-benchmark.js'));
});

test('precache includes the measurement dependency closure used by backup adapters', () => {
  const precacheUrls = loadPrecacheUrls();
  for (const relativePath of backupRuntimeDependencies) {
    assert.ok(precacheUrls.has(`./${relativePath}`), `${relativePath} should be precached`);
  }
});

test('precache includes the PEQ fitter loaded by Copy as PEQ', () => {
  const { urls } = buildPrecacheSource();
  for (const relativePath of peqCopyRuntimeDependencies) assert.ok(urls.includes(relativePath), relativePath);
});

test('precache includes release WebAssembly DSP artifacts and omits debug builds', t => {
  const root = createPrecacheFixture(t);
  const { urls } = buildPrecacheSource({ root });

  assert.ok(urls.includes('plugins/dsp/effetune-dsp.wasm'));
  assert.equal(urls.includes('plugins/dsp/effetune-dsp.debug.wasm'), false);
});

test('precache ignores unused and temporary images', t => {
  const root = createPrecacheFixture(t);
  const baseline = buildPrecacheSource({ root });

  writeFixtureFile(root, 'images/_vizaudio_tmp/gen.js', 'console.log("temporary");\n');
  writeFixtureFile(root, 'images/_vizaudio_tmp/cover.jpg', Buffer.from([1, 2, 3]));
  writeFixtureFile(root, 'images/icon.png', Buffer.from([1, 2, 3]));
  writeFixtureFile(root, 'images/icon_128x128.png', Buffer.from([1, 2, 3]));
  const withExcludedImages = buildPrecacheSource({ root });

  assert.deepEqual(withExcludedImages.urls, baseline.urls);
  assert.equal(withExcludedImages.digest, baseline.digest);
});

test('precache cache version changes when precached asset content changes', t => {
  const root = createPrecacheFixture(t);
  const first = buildPrecacheSource({ root });

  writeFixtureFile(root, 'js/app.js', 'console.log("second");\n');
  const second = buildPrecacheSource({ root });

  assert.deepEqual(second.urls, first.urls);
  assert.match(first.cacheVersion, /^effetune-v9\.9\.9-[a-f0-9]{16}$/);
  assert.match(second.cacheVersion, /^effetune-v9\.9\.9-[a-f0-9]{16}$/);
  assert.notEqual(second.cacheVersion, first.cacheVersion);
  assert.notEqual(second.body, first.body);
});

test('precache cache version ignores text line-ending differences', t => {
  const root = createPrecacheFixture(t);
  writeFixtureFile(root, 'js/app.js', 'const first = true;\nconst second = true;\n');
  const lf = buildPrecacheSource({ root });

  writeFixtureFile(root, 'js/app.js', 'const first = true;\r\nconst second = true;\r\n');
  const crlf = buildPrecacheSource({ root });

  assert.equal(crlf.digest, lf.digest);
  assert.equal(crlf.cacheVersion, lf.cacheVersion);
  assert.notEqual(crlf.integrity['./js/app.js'], lf.integrity['./js/app.js']);
  assert.notEqual(crlf.body, lf.body);
});

test('precache integrity describes the exact bytes of every included asset', t => {
  const root = createPrecacheFixture(t);
  const result = buildPrecacheSource({ root });
  const worker = {};
  vm.runInNewContext(result.body, { self: worker });

  for (const url of result.urls) {
    const expected = `sha256-${createHash('sha256').update(fs.readFileSync(path.join(root, url))).digest('base64')}`;
    assert.equal(result.integrity[`./${url}`], expected, url);
    assert.equal(worker.EFFECTUNE_PRECACHE_INTEGRITY[`./${url}`], expected, url);
  }
  assert.equal(Object.keys(result.integrity).length, result.urls.length);
});

test('Pages stages the offline decoder build source excluded by Jekyll', () => {
  const config = fs.readFileSync(new URL('../../_config.yml', import.meta.url), 'utf8');
  const workflow = fs.readFileSync(new URL('../../.github/workflows/pages.yml', import.meta.url), 'utf8');
  assert.match(config, /^\s+- scripts\/?\s*$/m);
  const stage = workflow.indexOf('- name: Stage offline DST decoder build source');
  assert.ok(stage > workflow.indexOf('- name: Make Jekyll output writable'));
  assert.ok(stage < workflow.indexOf('- name: Upload artifact'));
  assert.match(workflow.slice(stage, workflow.indexOf('- name:', stage + 1)), /cp scripts\/build-dsd-wasm\.mjs \.\/_site\/scripts\/build-dsd-wasm\.mjs/);
});

test('precache cache version preserves binary byte differences', t => {
  const root = createPrecacheFixture(t);
  writeFixtureFile(root, 'images/icon_192x192.png', Buffer.from([0x0d, 0x0a]));
  const crlf = buildPrecacheSource({ root });

  writeFixtureFile(root, 'images/icon_192x192.png', Buffer.from([0x0a]));
  const lf = buildPrecacheSource({ root });

  assert.notEqual(lf.digest, crlf.digest);
  assert.notEqual(lf.cacheVersion, crlf.cacheVersion);
});

test('precache includes Counter fonts and hashes WOFF2 bytes without text normalization', t => {
  const root = createPrecacheFixture(t);
  const font = 'css/fonts/effetune-seven-segment.woff2';
  writeFixtureFile(root, font, Buffer.from([0xff, 0x0d, 0x0a]));
  const first = buildPrecacheSource({ root });
  assert.ok(first.urls.includes(font));
  writeFixtureFile(root, font, Buffer.from([0xff, 0x0a]));
  assert.notEqual(buildPrecacheSource({ root }).digest, first.digest);
  for (const name of ['seven-segment', 'dot-matrix', 'wire-digits']) {
    assert.ok(buildPrecacheSource().urls.includes(`css/fonts/effetune-${name}.woff2`));
  }
});

test('precache check succeeds for fresh output and rejects stale output without rewriting it', t => {
  const root = createPrecacheFixture(t);
  const fixtureScript = copyGenerator(root);
  generatePrecache({ root });

  const fresh = runPrecacheCheck(root, fixtureScript);
  assert.equal(fresh.status, 0, fresh.stderr);

  const generatedSource = fs.readFileSync(path.join(root, 'sw-precache.js'), 'utf8');
  writeFixtureFile(root, 'js/app.js', 'console.log("stale");\n');
  const stale = runPrecacheCheck(root, fixtureScript);

  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /sw-precache\.js is stale/);
  assert.equal(fs.readFileSync(path.join(root, 'sw-precache.js'), 'utf8'), generatedSource);
});

test('app shell preloads exactly the static import graph of the application module', t => {
  const root = createPrecacheFixture(t);
  writeFixtureFile(root, 'js/app.js', [
    'import {',
    '  a',
    "} from './a.js';",
    "import './side-effect.js';",
    "export * from './lib/all.js';",
    "export { b } from './lib/b.js';",
    "// import './commented.js';",
    "const lazy = () => import('./lazy.js');",
    ''
  ].join('\n'));
  writeFixtureFile(root, 'js/a.js', "import '../shared.js';\nexport const a = 1;\n");
  writeFixtureFile(root, 'shared.js', 'export {};\n');
  writeFixtureFile(root, 'js/side-effect.js', "import './a.js';\n");
  writeFixtureFile(root, 'js/lib/all.js', 'export const all = 1;\n');
  writeFixtureFile(root, 'js/lib/b.js', 'export const b = 1;\n');
  writeFixtureFile(root, 'js/lazy.js', 'export {};\n');
  const expected = ['js/a.js', 'js/app.js', 'js/lib/all.js', 'js/lib/b.js', 'js/side-effect.js', 'shared.js'];

  assert.deepEqual(collectStartupModules(root), expected);
  const fixtureScript = copyGenerator(root);
  generatePrecache({ root });
  const html = fs.readFileSync(path.join(root, 'effetune.html'), 'utf8');
  assert.deepEqual([...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map(match => match[1]), expected);
  assert.ok(html.indexOf('modulepreload') < html.indexOf('js/startup.js'));
  assert.equal(runPrecacheCheck(root, fixtureScript).status, 0);

  writeFixtureFile(root, 'js/lib/b.js', "import './new.js';\nexport const b = 1;\n");
  writeFixtureFile(root, 'js/lib/new.js', 'export {};\n');
  const stale = runPrecacheCheck(root, fixtureScript);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /effetune\.html is stale/);
});

test('committed app shell preloads the current startup module graph', () => {
  const html = fs.readFileSync(new URL('../../effetune.html', import.meta.url), 'utf8');
  const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map(match => match[1]);
  assert.deepEqual(preloads, collectStartupModules());
  assert.ok(preloads.includes('js/app.js'));
});

test('service worker precaches with revalidating, integrity-checked requests', async () => {
  const worker = loadServiceWorker({ precacheUrls: ['./a.js', './b.css'] });

  await install(worker);

  assert.deepEqual(worker.fetchCalls.map(request => request.url), ['./a.js', './b.css']);
  for (const request of worker.fetchCalls) {
    assert.equal(request.cache, 'no-cache');
    assert.equal(request.integrity, 'sha256-fixture');
  }
  assert.deepEqual(worker.putCalls.map(([url]) => url), ['./a.js', './b.css']);
  assert.deepEqual(worker.lifecycleCalls, []);
});

test('service worker reuses unchanged files from the previous release and refetches changed ones', async () => {
  const unchanged = new Response('unchanged');
  const worker = loadServiceWorker({
    precacheUrls: ['./same.js', './changed.js', './new.js'],
    integrity: {
      './same.js': sriOf('unchanged'),
      './changed.js': sriOf('new bytes'),
      './new.js': sriOf('added')
    },
    previousCaches: {
      'effetune-v1-old': {
        './same.js': unchanged,
        './changed.js': new Response('old bytes')
      }
    }
  });

  await install(worker);

  assert.deepEqual(worker.fetchCalls.map(request => request.url).sort(), ['./changed.js', './new.js']);
  const stored = new Map(worker.putCalls);
  assert.equal(stored.get('./same.js'), unchanged);
  assert.equal(await stored.get('./same.js').text(), 'unchanged');
  assert.equal(stored.get('./changed.js').name, './changed.js');
});

test('service worker omits the multichannel HRIR network load during installation', async () => {
  const worker = loadServiceWorker({ precacheUrls: [stereoHrirUrl, multichannelHrirUrl] });
  await install(worker);
  assert.deepEqual(worker.fetchCalls.map(request => request.url), [stereoHrirUrl]);
  assert.deepEqual(worker.putCalls.map(([url]) => url), [stereoHrirUrl]);
});

test('service worker carries forward only an unchanged cached multichannel HRIR without loading it', async () => {
  const bytes = 'previously loaded multichannel data';
  for (const [cachedBytes, shouldReuse] of [[bytes, true], ['changed data', false]]) {
    const worker = loadServiceWorker({ precacheUrls: [multichannelHrirUrl],
      integrity: { [multichannelHrirUrl]: sriOf(bytes) },
      previousCaches: { 'effetune-v1-old': { [multichannelHrirUrl]: new Response(cachedBytes) } } });
    await install(worker);
    assert.deepEqual(worker.fetchCalls, []);
    assert.deepEqual(worker.putCalls.map(([url]) => url), shouldReuse ? [multichannelHrirUrl] : []);
    if (shouldReuse) {
      let activating;
      worker.listeners.get('activate')({ waitUntil(promise) { activating = promise; } });
      await activating;
      assert.deepEqual(worker.deletedCaches, ['effetune-v1-old']);
      const request = { url: new URL(multichannelHrirUrl, 'https://example.test/sw.js').href, method: 'GET', mode: 'cors' };
      assert.equal(await (await dispatchFetch(worker.listeners.get('fetch'), request)).text(), bytes);
      assert.deepEqual(worker.fetchCalls, []);
    }
  }
});

test('service worker verifies and caches the multichannel HRIR on first demand for offline reuse', async () => {
  const bytes = 'multichannel data';
  const options = { precacheUrls: [multichannelHrirUrl], integrity: { [multichannelHrirUrl]: sriOf(bytes) },
    enforceIntegrity: true, fetchResponse: new Response('wrong data') };
  const worker = loadServiceWorker(options);
  await install(worker);
  const request = { url: new URL(multichannelHrirUrl, 'https://example.test/sw.js').href, method: 'GET', mode: 'cors' };
  await assert.rejects(dispatchFetch(worker.listeners.get('fetch'), request), /integrity mismatch/);
  assert.equal(worker.putCalls.length, 0);

  options.fetchResponse = new Response(bytes);
  assert.equal(await (await dispatchFetch(worker.listeners.get('fetch'), request)).text(), bytes);
  assert.equal(worker.fetchCalls.length, 2);
  assert.ok(worker.fetchCalls.every(fetchRequest => fetchRequest.integrity === sriOf(bytes) && fetchRequest.cache === 'no-cache'));
  assert.equal(worker.putCalls.length, 1);
  options.fetchReject = true;
  assert.equal(await (await dispatchFetch(worker.listeners.get('fetch'), request)).text(), bytes);
  assert.equal(worker.fetchCalls.length, 2);
});

test('service worker precaches only the DSP build this browser loads', async () => {
  const simd = './plugins/dsp/effetune-dsp.simd.wasm';
  const baseline = './plugins/dsp/effetune-dsp.wasm';
  const withExceptions = validate => ({ Tag: class {}, Exception: class {}, validate });
  for (const [webAssembly, expected] of [
    [withExceptions(() => true), [simd]],
    [withExceptions(() => false), [baseline]],
    [withExceptions(() => { throw new Error('probe failed'); }), [baseline]],
    [{ validate: () => true }, []],
    [undefined, []]
  ]) {
    const worker = loadServiceWorker({ precacheUrls: ['./a.js', baseline, simd], webAssembly });
    await install(worker);
    assert.deepEqual(worker.fetchCalls.map(request => request.url), ['./a.js', ...expected]);
  }
});

test('service worker keeps app-shell HTML and subresources on one cache generation', async () => {
  const cachedResponse = createResponse('current-app-shell');
  const worker = loadServiceWorker({ matchResponse: cachedResponse });
  const request = createNavigateRequest('https://example.test/effetune.html?p=shared');

  const response = await dispatchFetch(worker.listeners.get('fetch'), request);

  assert.equal(response, cachedResponse);
  assert.deepEqual(worker.matchCalls, ['./effetune.html']);
  assert.equal(worker.fetchCalls.length, 0);
  assert.equal(worker.putCalls.length, 0);
});

test('service worker keeps every precached runtime HTML navigation on its active generation', async () => {
  for (const page of ['./effetune.html', './remote.html']) {
    const cachedResponse = createResponse('active-runtime-html');
    const worker = loadServiceWorker({ matchResponse: cachedResponse });
    const request = createNavigateRequest(`https://example.test/${page.slice(2)}?view=shared`);

    assert.equal(await dispatchFetch(worker.listeners.get('fetch'), request), cachedResponse);
    assert.deepEqual(worker.matchCalls, [page]);
    assert.equal(worker.fetchCalls.length, 0);
    assert.equal(worker.putCalls.length, 0);
  }
});

test('service worker fetches the app shell only if its current cache is unavailable', async () => {
  const networkResponse = createResponse('network-app-shell');
  const worker = loadServiceWorker({ fetchResponse: networkResponse });
  const request = createNavigateRequest('https://example.test/effetune.html');

  const response = await dispatchFetch(worker.listeners.get('fetch'), request);

  assert.equal(response, networkResponse);
  assert.equal(worker.fetchCalls.length, 1);
  assert.equal(worker.putCalls.length, 0);
});

test('service worker does not overwrite app shell cache for docs navigations', async () => {
  const worker = loadServiceWorker();
  const request = createNavigateRequest('https://example.test/docs/index.html');

  await dispatchFetch(worker.listeners.get('fetch'), request);

  assert.equal(worker.putCalls.length, 1);
  assert.equal(worker.putCalls[0][0], request);
});

test('service worker falls back to same-request cache for non-app navigations', async () => {
  const cachedResponse = createResponse('cached-doc');
  const worker = loadServiceWorker({
    fetchReject: true,
    matchResponse: cachedResponse
  });
  const request = createNavigateRequest('https://example.test/docs/index.html');

  const response = await dispatchFetch(worker.listeners.get('fetch'), request);

  assert.equal(response, cachedResponse);
  assert.equal(worker.matchCalls[0], request);
});

test('service worker claims clients only when activation completes', async () => {
  const worker = loadServiceWorker();
  let waited = null;

  worker.listeners.get('activate')({
    waitUntil(promise) {
      waited = promise;
    }
  });
  await waited;

  assert.deepEqual(worker.lifecycleCalls, ['claim']);
});

test('service worker rejects an incomplete or corrupt release before it can activate', async () => {
  for (const options of [
    { precacheUrls: ['./a.js'], integrity: {} },
    { precacheUrls: ['./a.js', './b.js'], fetchReject: true },
    { precacheUrls: ['./a.js'], fetchResponse: createResponse('missing', false) }
  ]) {
    const worker = loadServiceWorker(options);
    await assert.rejects(install(worker));
    assert.deepEqual(worker.deletedCaches, ['test-cache'], 'no partial release cache remains');
    assert.deepEqual(worker.lifecycleCalls, []);
  }
});

test('service worker reports its build and only applies the explicitly requested build', async () => {
  const worker = loadServiceWorker();
  let reply;
  worker.listeners.get('message')({ data: { type: 'GET_BUILD' }, ports: [{ postMessage(value) { reply = value; } }] });
  assert.equal(reply.build, 'test-cache');
  worker.listeners.get('message')({ data: { type: 'ACTIVATE_UPDATE', build: 'wrong' } });
  assert.deepEqual(worker.lifecycleCalls, []);
  let activation;
  worker.listeners.get('message')({
    data: { type: 'ACTIVATE_UPDATE', build: 'test-cache' },
    waitUntil(promise) { activation = promise; }
  });
  await activation;
  assert.deepEqual(worker.lifecycleCalls, ['skipWaiting']);
});

test('service worker subresources use the active generation instead of a waiting release cache', async () => {
  const cachedResponse = createResponse('current-script');
  const worker = loadServiceWorker({ matchResponse: cachedResponse });
  const request = { url: 'https://example.test/js/app.js', method: 'GET', mode: 'cors' };
  assert.equal(await dispatchFetch(worker.listeners.get('fetch'), request), cachedResponse);
  assert.deepEqual(worker.matchCalls, [request]);
});

test('the app shell starts directly without a service-worker coherence handoff', () => {
  const html = fs.readFileSync(new URL('../../effetune.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /build-coherence|effetune-build-id|update ready/i);
  assert.doesNotMatch(html, /<script[^>]+src="js\/vendor\/(?:jszip|jsmediatags)/);
  assert.doesNotMatch(html, /<script[^>]+src="js\/app\.js"/);
  assert.match(html, /<script type="module" src="js\/startup\.js"><\/script>/);
});
