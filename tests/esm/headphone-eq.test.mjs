import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { designRoomEq } from '../../js/room-eq/design-core.js';
import { HistoryManager } from '../../js/ui/pipeline/history-manager.js';
import { PipelineItemBuilder } from '../../js/ui/pipeline/pipeline-item-builder.js';
import { PluginManager } from '../../js/plugin-manager.js';
import { getSerializablePluginStateShort } from '../../js/utils/serialization-utils.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { loadHeadphoneEqPlugin } from '../helpers/headphone-eq.mjs';

const GRID_SIZE = 241;

// Stand-in for the DOM nodes and editor the UI builds; it keeps the last listener per type.
const element = () => {
  const listeners = {};
  return {
    style: {}, dataset: {}, listeners, classList: { toggle() {}, remove() {} }, querySelectorAll: () => [],
    append() {}, appendChild() {}, replaceChildren() {}, setAttribute() {}, contains: () => false,
    addEventListener(type, listener) { listeners[type] = listener; },
    removeEventListener() {}
  };
};

// globals: extra realm globals such as fetch; created collects the elements the UI builds.
function loadPlugin(globals = {}, created = []) {
  const editor = { createUI: element, dispose() {}, syncFrom() {}, updateMarkers() {} };
  return loadHeadphoneEqPlugin({
    window: { ...element(), RoomEqPlugin: { createAdditionalEqEditor: () => editor } },
    document: {
      body: element(),
      createElement: () => {
        const node = element();
        created.push(node);
        return node;
      }
    },
    ...globals
  });
}

// Builds the UI with stubbed controls and graph; returns the search field.
function createUI(plugin, created) {
  for (const name of ['createParameterControl', 'createLogarithmicParameterControl', 'createCheckboxControl']) {
    plugin[name] = element;
  }
  plugin._createFirControls = () => [];
  plugin.createResponsiveGraph = () => ({
    canvas: { ...element(), getContext: () => null }, container: element(), dispose() {}
  });
  plugin.createUI();
  return created.find(node => node.className === 'headphone-eq-search');
}

function createPlugin() {
  const Plugin = loadPlugin();
  const plugin = new Plugin();
  plugin._scheduleDesign = () => {};
  return { Plugin, plugin };
}

// Runs designs through a stub designer and records their sources and staged assets.
// settle() waits for a scheduled design and acknowledges its asset as ready.
function stubDesign(plugin) {
  const designs = [];
  const staged = [];
  const designer = {
    design: async (config, designSources) => {
      designs.push(designSources);
      return { payload: new ArrayBuffer(32), previews: [] };
    },
    close() {}
  };
  plugin._getRuntime = async () => ({
    createRoomEqDesigner: () => designer,
    selectedIrChannelCount: () => 2,
    estimateIrKernelCommitFootprint: () => 64,
    IR_ASSET_TOPOLOGY: { mono: 1 }
  });
  plugin.setWasmAsset = (slot, descriptor) => staged.push(descriptor);
  plugin._isCurrentWasmAssetOperation = () => true;
  const settle = async () => {
    // Parameter changes design after a 150 ms debounce.
    for (let wait = 0; wait < 50 && plugin._candidateAssetRevision === null; wait += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.notEqual(plugin._candidateAssetRevision, null, 'a design was staged');
    plugin.onWasmAssetState(0, 3, plugin._candidateAssetRevision);
  };
  return { designs, staged, settle };
}

// Grid index 120 lies at the geometric middle of 20 Hz-20 kHz.
const MIDDLE = 20 * Math.sqrt(1000);
// Arrays from the plugin realm compared as plain data.
const plain = value => JSON.parse(JSON.stringify(value));
const curve = value => Array.from({ length: GRID_SIZE }, (_, index) => value + index / 10);

test('Headphone EQ reads raw and target from an AutoEq result CSV', () => {
  const Plugin = loadPlugin();
  const header = 'frequency,raw,error,smoothed,error_smoothed,equalization,parametric_eq,' +
    'fixed_band_eq,equalized_raw,equalized_smoothed,target';
  const rows = [20, MIDDLE, 20000].map((frequency, index) =>
    [frequency, 1 + index, 9, 9, 9, 9, 9, 9, 9, 9, -index].join(','));
  const { response, target } = Plugin.parseResponseFile([header, ...rows].join('\r\n'));

  assert.equal(response.length, GRID_SIZE);
  assert.deepEqual([response[0], response[120], response[240]], [1, 2, 3]);
  assert.deepEqual([target[0], target[120], target[240]], [0, -1, -2]);

  // A target file prefers its target column and falls back to raw.
  assert.equal(Plugin.parseResponseFile([header, ...rows].join('\n'), 'target').response[240], -2);
  assert.equal(Plugin.parseResponseFile('frequency,raw\n20,4\n20000,4', 'target').response[0], 4);
});

test('Headphone EQ reads headerless text with mixed separators, comments, and unordered points', () => {
  const Plugin = loadPlugin();
  const text = [
    '* Exported measurement',
    '20000;6',
    `${MIDDLE}\t3`,
    '20 0',
    `${MIDDLE}, 99`,
    '# trailing comment'
  ].join('\n');
  const { response, target } = Plugin.parseResponseFile(text);

  assert.equal(target, null);
  assert.deepEqual([response[0], response[120], response[240]], [0, 3, 6]);
  // Between the points the level follows log frequency.
  assert.equal(response[60], 1.5);
});

test('Headphone EQ reads a GraphicEQ correction as its inverse over a 0 dB target', () => {
  const Plugin = loadPlugin();
  const text = `GraphicEQ: 20 -4.0; ${MIDDLE} 2; 20000 -6.0\r\n`;
  const { response, target } = Plugin.parseResponseFile(text);

  assert.deepEqual([response[0], response[120], response[240]], [4, -2, 6]);
  assert.deepEqual(plain(target), new Array(GRID_SIZE).fill(0));
  assert.throws(() => Plugin.parseResponseFile(text, 'target'));
});

test('Headphone EQ rejects files without a usable response', () => {
  const Plugin = loadPlugin();
  for (const text of [
    '',
    '  \n\n',
    '1000 0',
    '1000 0\n1500 1',
    '\u0000\u0001\u0002PK\u0003\u0004',
    'frequency,error\n20,0\n20000,0'
  ]) {
    assert.throws(() => Plugin.parseResponseFile(text), { name: 'Error' }, JSON.stringify(text));
  }
  assert.throws(() => Plugin.parseResponseFile('frequency,error\n20,0\n20000,0', 'target'));
});

test('Headphone EQ round-trips its state and ignores invalid curves', () => {
  const { Plugin, plugin } = createPlugin();
  plugin.setParameters({
    ca: 80, uf: 12000, mb: 3, sm: 0.33, ah: false, pm: 'lin', tp: 65536, lt: '256',
    ta1: 'ls', fa1: 250, ga1: -4, qa1: 1.5, ea3: false,
    mr: curve(1), mt: curve(0), mn: 'HD 600', tn: 'Harman'
  });
  const parameters = plugin.getParameters();

  const copy = new Plugin();
  copy._scheduleDesign = () => {};
  copy.setParameters(parameters);
  assert.deepEqual(copy.getParameters(), parameters);
  assert.equal(copy._externalAssetSignature(), plugin._externalAssetSignature());

  plugin.setParameters({ mr: curve(0).slice(1) });
  plugin.setParameters({ mr: [...curve(0).slice(1), Number.NaN] });
  plugin.setParameters({ ta1: 'hs', qa1: 9 });
  assert.deepEqual(plain(plugin.mr), curve(1));
  assert.equal(plugin.qa1, 2);
});

test('Headphone EQ leaves empty curves out of the saved state', () => {
  const { plugin } = createPlugin();
  const serialized = plugin.getSerializableParameters();
  for (const key of ['mr', 'mt', 'mn', 'tn']) assert.equal(key in serialized, false, key);

  plugin.setParameters({ mr: curve(1), mt: curve(0), mn: 'A', tn: 'B' });
  assert.equal(plugin.getSerializableParameters().mr.length, GRID_SIZE);
  // A saved state without curves clears the loaded ones.
  plugin.setSerializedParameters(serialized);
  assert.deepEqual(plain([plugin.mr, plugin.mt, plugin.mn, plugin.tn]), [[], [], '', '']);
});

test('Headphone EQ designs a pass-through filter until a target is loaded', () => {
  const { plugin } = createPlugin();
  const sourcesSeen = [];
  const designer = { design: (config, designSources) => sourcesSeen.push(designSources) };

  plugin.setParameters({ mr: curve(1), mn: 'HD 600' });
  plugin._design(designer, plugin._designConfig());
  assert.deepEqual(plain(sourcesSeen.at(-1)), [null]);

  const measurementOnly = plugin._externalAssetSignature();
  plugin.setParameters({ mt: curve(0), tn: 'Harman' });
  plugin._design(designer, plugin._designConfig());
  const [source] = sourcesSeen.at(-1);
  assert.equal(source.measurement.averageFrequencyResponse.length, GRID_SIZE);
  assert.ok(Math.abs(source.measurement.averageFrequencyResponse[5][1] - 1) < 1e-9);
  assert.notEqual(plugin._externalAssetSignature(), measurementOnly);

  const withTarget = plugin._externalAssetSignature();
  plugin.setParameters({ mr: curve(2) });
  assert.notEqual(plugin._externalAssetSignature(), withTarget);
});

test('Headphone EQ stages a pass-through filter at the set latency when its UI is created', async () => {
  const created = [];
  const plugin = new (loadPlugin({}, created))();
  const { designs, staged, settle } = stubDesign(plugin);
  createUI(plugin, created);
  await settle();

  assert.deepEqual(plain(designs), [[null]]);
  assert.equal(staged.length, 1);
  assert.equal(staged[0].headBlock, 128);
  assert.equal(plugin._statusMessage, 'Load a headphone measurement to start.');
});

test('Headphone EQ restages the pass-through filter at a new latency after a lone measurement', async () => {
  const plugin = new (loadPlugin())();
  const { designs, staged, settle } = stubDesign(plugin);
  plugin._scheduleDesign(0);
  await settle();
  await plugin._loadFile({ name: 'HD 600.txt', text: async () => '20 0\n20000 0' }, 'measurement');
  plugin.setParameters({ lt: '512' });
  await settle();
  assert.equal(designs.length, 1);
  assert.deepEqual(plain(staged.map(descriptor => descriptor.headBlock)), [128, 512]);
});

test('Headphone EQ status follows every parameter change, including unchanged design input', async () => {
  const plugin = new (loadPlugin())();
  const { staged, settle } = stubDesign(plugin);
  // The design staged when the UI is created.
  plugin._scheduleDesign(0);
  await settle();
  const load = (name, text, mode = 'measurement') => plugin._loadFile({ name, text: async () => text }, mode);
  const flat = '20 0\n20000 0';
  const status = () => plugin._statusMessage;

  // A measurement alone keeps the pass-through design.
  await load('HD 600.txt', flat);
  assert.equal(staged.length, 1);
  assert.equal(status(), 'Load a target curve to apply the correction.');
  await load('Harman.csv', 'frequency,raw\n20,0\n20000,0', 'target');
  await settle();
  assert.equal(status(), 'Correction for HD 600 toward Harman is ready.');
  // The same curve under another name.
  await load('HD 600 copy.txt', flat);
  assert.equal(status(), 'Correction for HD 600 copy toward Harman is ready.');

  // A failed read keeps the loaded data; reading the same file again recovers.
  await load('broken.txt', 'PK');
  assert.equal(status(), 'Correction for HD 600 copy toward Harman is ready.');
  assert.equal([...plugin._measurementRequests.values()][0].state, 'error');
  await load('HD 600 copy.txt', flat);
  assert.equal(status(), 'Correction for HD 600 copy toward Harman is ready.');
  assert.equal(staged.length, 2);

  // Presets: measurement only, then no curves at all.
  plugin.setSerializedParameters({ mr: plugin.mr, mn: 'HD 600' });
  await settle();
  assert.equal(status(), 'Load a target curve to apply the correction.');
  plugin.setSerializedParameters({});
  assert.equal(status(), 'Load a headphone measurement to start.');
  assert.equal(staged.length, 3);

  // After a failed design, loading again retries it.
  plugin._failDesign('failed');
  await load('HD 600.txt', flat);
  await settle();
  assert.equal(status(), 'Load a target curve to apply the correction.');
  assert.equal(staged.length, 4);
});

test('Headphone EQ evaluates the target adjust at the current sample rate', () => {
  const { plugin } = createPlugin();
  const rates = [];
  plugin._adjustEditor = {
    _sampleRate: plugin._sampleRate,
    syncFrom(bands, sampleRate) { this._sampleRate = sampleRate; },
    calculateBandResponse() {
      rates.push(this._sampleRate);
      return 0;
    }
  };
  plugin.setParameters({ ga0: 3 });
  plugin.getParameters({ sampleRate: 96000, commitSampleRate: true });
  plugin._adjustCurve([1000]);
  assert.deepEqual(rates, [96000]);
});

const measuredText = 'frequency,raw,target\n20,90,1\n400,80,2\n3000,80,2\n20000,70,3';
const estimatedText = 'GraphicEQ: 20 4; 400 0; 3000 0; 20000 -6';
const rawText = '20 74\n400 76\n3000 76\n20000 72';
const loadFile = (plugin, filename, body, action = 'add') =>
  plugin._loadFile({ name: filename, text: async () => body }, 'measurement', action);

// URL identity can resolve before the fetch starts. Control both boundaries independently.
function deferredDownloads() {
  const expected = new Map();
  return {
    expect(url) {
      const started = Promise.withResolvers();
      const response = Promise.withResolvers();
      expected.set(url, { started, response });
      return { started: started.promise, finish(body, ok = true) {
        response.resolve({ ok, status: ok ? 200 : 404, text: async () => body });
      } };
    },
    fetch(url) {
      const request = expected.get(url);
      assert.ok(request, 'unexpected download of ' + url);
      expected.delete(url);
      request.started.resolve();
      return request.response.promise;
    }
  };
}

test('Headphone EQ reserves the preloaded target for the first admitted addition', async () => {
  for (const finish of ['success', 'cancel', 'failure', 'duplicate', 'bundled']) {
    for (const secondFinishesFirst of [false, true]) {
      const { plugin } = createPlugin();
      const target = curve(3);
      plugin.setSerializedParameters({ mt: target, tn: 'Preloaded' });
      const a = Promise.withResolvers();
      const b = Promise.withResolvers();
      const first = loadFile(plugin, 'First.txt', a.promise);
      const second = loadFile(plugin, 'Second.txt', b.promise);
      const finishSecond = async () => {
        b.resolve(rawText);
        assert.equal(await second, finish !== 'duplicate' || secondFinishesFirst);
      };
      if (secondFinishesFirst) {
        await finishSecond();
        assert.equal(plugin.selectedMeasurements[0].tn, '');
      }
      if (finish === 'cancel') plugin._cancelMeasurementRequest([...plugin._measurementRequests.keys()][0]);
      a.resolve({ success: '20 1\n20000 4', cancel: rawText, failure: 'broken', duplicate: rawText,
        bundled: measuredText }[finish]);
      assert.equal(await first, finish === 'success' || finish === 'bundled' ||
        (finish === 'duplicate' && !secondFinishesFirst));
      if (!secondFinishesFirst) await finishSecond();
      const owner = plugin.selectedMeasurements.find(row => row.mt.length);
      assert.ok(owner, `${finish}, second finishes first: ${secondFinishesFirst}`);
      if (finish === 'bundled') assert.equal(owner.tn, 'First target');
      else {
        assert.deepEqual(plain(owner.mt), target);
        assert.equal(owner.tn, 'Preloaded');
        assert.equal(owner.mn, finish === 'success' || (finish === 'duplicate' && !secondFinishesFirst)
          ? 'First' : 'Second');
      }
      assert.equal(plugin.selectedMeasurements.filter(row => row.mt.length).length, 1);
      await loadFile(plugin, 'Another.txt', '20 3\n20000 9');
      assert.deepEqual(plain(plugin.selectedMeasurements.at(-1).mt), []);
    }
  }
});

test('Headphone EQ keeps an empty-selection target read with its first measurement', async () => {
  for (const operation of ['keep', 'bundled', 'per-row', 'remove', 'replace', 'preset', 'reset']) {
    const { plugin } = createPlugin();
    const target = Promise.withResolvers();
    const reading = plugin._loadText(target.promise, 'Preloaded', 'target');
    await loadFile(plugin, 'A.txt', operation === 'bundled' ? measuredText : rawText);
    const [row] = plugin.selectedMeasurements;
    await loadFile(plugin, 'B.txt', '20 1\n20000 5');
    if (operation === 'per-row') await plugin._loadText(rawText, 'Explicit', 'target', 'replace', row.key);
    if (operation === 'remove') plugin._removeMeasurement(row.key);
    if (operation === 'replace') await loadFile(plugin, 'Other.txt', rawText, 'replace');
    if (operation === 'preset') plugin.setSerializedParameters({ mt: curve(0), tn: 'Preset' });
    if (operation === 'reset') plugin.resetToDefaults({});
    const before = plain(plugin.getSerializableParameters());
    target.resolve('20 4\n20000 7');
    assert.equal(await reading, operation === 'keep', operation);
    if (operation === 'keep') {
      assert.deepEqual(plain(plugin.selectedMeasurements.map(item => item.tn)), ['Preloaded', '']);
      assert.equal(plugin.selectedMeasurements[0].mt[0], 4);
    } else assert.deepEqual(plain(plugin.getSerializableParameters()), before);
  }
});

test('Headphone EQ settles a target read while an earlier measurement still owns the first choice', async () => {
  for (const explicit of [false, true]) {
    const { plugin } = createPlugin();
    const target = Promise.withResolvers();
    const first = Promise.withResolvers();
    const waiting = loadFile(plugin, 'A.txt', first.promise);
    const reading = plugin._loadText(target.promise, 'Preloaded', 'target');
    await loadFile(plugin, 'B.txt', rawText);
    const [row] = plugin.selectedMeasurements;
    target.resolve('20 4\n20000 6');
    assert.equal(await reading, true);
    assert.equal(plugin.selectedMeasurements[0], row);
    if (explicit) await plugin._loadText(rawText, 'Explicit', 'target', 'replace', row.key);
    first.resolve(rawText);
    assert.equal(await waiting, false);
    await loadFile(plugin, 'C.txt', '20 2\n20000 4');
    assert.deepEqual(plain(plugin.selectedMeasurements.map(item => item.tn)), [explicit ? 'Explicit' : 'Preloaded', '']);
  }
});

test('Headphone EQ binds the common target file picker when it opens', async () => {
  for (const operation of ['add', 'empty', 'remove', 'replace', 'pending replace', 'reset', 'per-row', 'cancel']) {
    const created = [];
    const plugin = new (loadPlugin({}, created))();
    plugin._scheduleDesign = () => {};
    plugin._createMeasurementControls();
    const button = created.find(node => node.textContent === 'Load Target');
    const input = created.find(node => node.type === 'file');
    input.click = () => {};
    if (operation !== 'empty') await loadFile(plugin, 'A.txt', rawText);
    const replacement = Promise.withResolvers();
    const replacing = operation === 'pending replace' && loadFile(plugin, 'Alias.txt', replacement.promise, 'replace');
    button.listeners.click();
    if (replacing) {
      replacement.resolve(rawText);
      assert.equal(await replacing, true);
    }
    if (operation === 'empty') await loadFile(plugin, 'A.txt', rawText);
    const [first] = plugin.selectedMeasurements;
    await loadFile(plugin, 'B.txt', '20 4\n20000 9');
    if (operation === 'remove') plugin._removeMeasurement(first.key);
    if (operation === 'replace') await loadFile(plugin, 'Other.txt', rawText, 'replace');
    if (operation === 'reset') plugin.setSerializedParameters(plain(plugin.getSerializableParameters()));
    if (operation === 'per-row') await plugin._loadText(rawText, 'Explicit', 'target', 'replace', first.key);
    if (operation === 'cancel') {
      input.listeners.cancel();
      assert.equal(plugin._targetRequests.size, 0);
      continue;
    }
    const before = plain(plugin.getSerializableParameters());
    input.files = [{ name: 'Picked.txt', text: async () => '20 1\n20000 3' }];
    await input.listeners.change();
    if (operation === 'add' || operation === 'empty') {
      assert.deepEqual(plain(plugin.selectedMeasurements.map(row => row.tn)), ['Picked', '']);
    } else assert.deepEqual(plain(plugin.getSerializableParameters()), before);
  }
});

test('Headphone EQ reports input failures without changing FIR design, failure or waiting status', async () => {
  const Plugin = loadPlugin();
  const plugin = new Plugin();
  const { settle } = stubDesign(plugin);
  const checkInputErrors = async () => {
    const expected = [plugin._statusMessage, plugin._statusState];
    assert.equal(await loadFile(plugin, 'Bad.csv', 'broken'), false);
    const [failure] = plugin._measurementRequests.values();
    assert.equal(failure.state, 'error');
    assert.deepEqual([plugin._statusMessage, plugin._statusState], expected);
    plugin._cancelMeasurementRequest(failure.key);
    assert.deepEqual([plugin._statusMessage, plugin._statusState], expected);
    assert.equal(await plugin._loadText('broken', 'Bad target', 'target', 'replace',
      plugin.selectedMeasurements[0].key), false);
    assert.match(plugin._selectionNotice, /target curve could not be loaded/i);
    assert.deepEqual([plugin._statusMessage, plugin._statusState], expected);
  };
  try {
    await loadFile(plugin, 'Measured.csv', measuredText);
    await settle();
    plugin.setParameters({ ca: 45 });
    assert.equal(plugin._statusState, 'preparing');
    await checkInputErrors();
    await settle();
    plugin._failDesign(Plugin.FIR_MESSAGES.prepareFailed);
    await checkInputErrors();
    await loadFile(plugin, 'Awaiting.txt', rawText);
    await settle();
    assert.match(plugin._statusMessage, /needs a target/);
    await checkInputErrors();
  } finally {
    plugin.cleanup();
  }
});

test('Headphone EQ keeps failed replacements retryable across other row operations', async () => {
  const { plugin } = createPlugin();
  await loadFile(plugin, 'Measured.csv', measuredText);
  let body = 'broken';
  const file = { name: 'Replacement.csv', text: () => body };
  assert.equal(await plugin._loadFile(file), false);
  const [failure] = plugin._measurementRequests.values();
  await loadFile(plugin, 'Another.txt', estimatedText);
  const row = plugin.selectedMeasurements[1];
  await plugin._loadText(rawText, 'External target', 'target', 'replace', row.key);
  plugin._removeMeasurement(row.key);
  assert.equal(plugin._measurementRequests.get(failure.key), failure);
  body = rawText;
  assert.equal(await plugin._retryMeasurementRequest(failure.key), true);
  assert.equal(plugin.mn, 'Replacement');
  assert.equal(plugin._measurementRequests.size, 0);
});

test('Headphone EQ recognizes saved URL identity offline and cancels work during URL hashing', async () => {
  let downloads = 0;
  const fetch = async () => {
    downloads++;
    return { ok: downloads === 1, status: downloads === 1 ? 200 : 404, text: async () => measuredText };
  };
  const Plugin = loadPlugin({ fetch });
  const plugin = new Plugin();
  plugin._scheduleDesign = () => {};
  const url = 'https://example.org/Response.csv?version=1';
  assert.equal(await plugin._loadUrl(url), true);
  const saved = plain(plugin.getSerializableParameters());
  plugin.setSerializedParameters(saved);
  assert.equal(await plugin._loadUrl(url + '#ignored', undefined, 'add'), false);
  assert.equal(downloads, 1);
  assert.equal(plugin._measurementRequests.size, 0);
  const reading = plugin._loadUrl('https://example.org/Different.csv', undefined, 'add');
  plugin.setSerializedParameters(saved);
  assert.equal(await reading, false);
  assert.equal(downloads, 1);
  assert.deepEqual(plain(plugin.getSerializableParameters()), saved);
});

test('Headphone EQ averages centered deviations, restores a lone original, and waits for each target', async () => {
  const { plugin } = createPlugin();
  await loadFile(plugin, 'Measured.csv', measuredText);
  const single = plugin.getParameters();
  const first = plugin.selectedMeasurements[0];
  assert.equal(first.key, 'file:' + createHash('sha256').update(measuredText).digest('hex'));
  assert.equal(await loadFile(plugin, 'Alias.csv', measuredText), false);
  await loadFile(plugin, 'Measured.csv', estimatedText);
  const combined = plugin.getParameters();
  assert.equal(combined.me, false);
  assert.deepEqual(plain(combined.mt), new Array(GRID_SIZE).fill(0));
  // Measured deviations above the midband at the endpoints are +11/-11; estimated are -4/+6.
  assert.deepEqual([combined.mr[0], combined.mr.at(-1)], [3.5, -2.5]);
  const reversed = createPlugin().plugin;
  await loadFile(reversed, 'Measured.csv', estimatedText);
  await loadFile(reversed, 'Measured.csv', measuredText);
  assert.deepEqual(plain(reversed.getParameters()), plain(combined));
  plugin.setParameters({ ...combined, ca: 64 });
  assert.equal(plugin.selectedMeasurements[0], first);
  await loadFile(plugin, 'Raw.txt', rawText);
  assert.equal(plugin._designConfig().response, null);
  const copy = createPlugin().plugin;
  copy.setSerializedParameters(plain(plugin.getSerializableParameters()));
  assert.deepEqual(plain(copy.selectedMeasurements), plain(plugin.selectedMeasurements));
  const waiting = copy.selectedMeasurements[2];
  await copy._loadFile({ name: 'External.txt', text: async () => '20 0\n20000 4' }, 'target', 'replace', waiting.key);
  assert.equal(copy._designConfig().response.length, GRID_SIZE);
  copy._removeMeasurement(waiting.key);
  assert.deepEqual(plain(copy.mr), plain(combined.mr));
  copy._removeMeasurement(copy.selectedMeasurements[1].key);
  assert.deepEqual(plain(copy.getParameters()), { ...plain(single), ca: 64 });
  assert.deepEqual(plain(copy.getSerializableParameters().selectedMeasurements), [{ key: first.key, label: first.label }]);
  copy._removeMeasurement(first.key);
  assert.deepEqual(plain([copy.mr, copy.mt]), [[], []]);
  assert.equal(copy.getSerializableParameters().selectedMeasurements, undefined);
  await loadFile(plugin, 'Replacement.txt', rawText, 'replace');
  assert.equal(plugin.mt.length, 0);
});

test('Headphone EQ excludes pending and failed rows, cancels superseded loads and keeps concurrent adds', async () => {
  const http = deferredDownloads();
  const plugin = new (loadPlugin({ fetch: http.fetch }))();
  plugin._scheduleDesign = () => {};
  const a = 'https://example.org/Measured.csv?token=private';
  const b = 'https://example.org/Estimated.txt';
  const c = 'https://example.org/Other.txt';
  const responseA = http.expect(a);
  const responseB = http.expect(b);
  const pendingA = plugin._loadUrl(a, undefined, 'add');
  const pendingB = plugin._loadUrl(b, undefined, 'add');
  assert.equal(plugin.getSerializableParameters().selectedMeasurements, undefined);
  await Promise.all([responseA.started, responseB.started]);
  responseB.finish(estimatedText);
  await pendingB;
  responseA.finish(measuredText);
  await pendingA;
  const saved = plain(plugin.getSerializableParameters());
  assert.equal(saved.selectedMeasurements.length, 2);
  assert.doesNotMatch(JSON.stringify(saved), /private/);
  assert.equal(saved.selectedMeasurements[1].key, 'url:' + createHash('sha256').update(a).digest('hex'));
  const replacement = http.expect(c);
  const replace = plugin._loadUrl(c);
  await replacement.started;
  await loadFile(plugin, 'Alias.txt', rawText);
  replacement.finish(estimatedText);
  assert.equal(await replace, false);
  plugin._removeMeasurement(plugin.selectedMeasurements[2].key);
  const unavailable = http.expect(c);
  const failed = plugin._loadUrl(c, undefined, 'add');
  unavailable.finish('', false);
  assert.equal(await failed, false);
  assert.deepEqual(plain(plugin.getSerializableParameters()), saved);
  const retried = http.expect(c);
  const retry = plugin._retryMeasurementRequest(c);
  await retried.started;
  plugin._cancelMeasurementRequest(c);
  retried.finish(rawText);
  assert.equal(await retry, false);
  assert.deepEqual(plain(plugin.getSerializableParameters()), saved);
  // A folder link and the distributed file identify the same index result.
  const raw = 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/source/in-ear/Model/Model.csv';
  const folder = 'https://github.com/jaakkopasanen/AutoEq/tree/master/results/source/in-ear/Model';
  const response = http.expect(raw);
  const add = plugin._loadUrl(folder + '/?tab=readme#links', 'Model', 'add');
  response.finish(measuredText);
  assert.equal(await add, true);
  assert.equal(await plugin._loadUrl(raw, 'Other label', 'add'), false);
  const previous = http.expect(c);
  const stale = plugin._loadUrl(c, undefined, 'add');
  await previous.started;
  plugin.setSerializedParameters(saved);
  previous.finish(estimatedText);
  assert.equal(await stale, false);
  assert.deepEqual(plain(plugin.getSerializableParameters()), saved);
});

test('Headphone EQ restores legacy curves, a target-only preset, and a damaged breakdown offline', async () => {
  const { plugin } = createPlugin();
  plugin.setSerializedParameters({ mt: curve(3), tn: 'Preloaded' });
  assert.equal(plugin.selectedMeasurements.length, 0);
  await loadFile(plugin, 'Raw.txt', rawText);
  assert.equal(plugin.tn, 'Preloaded');
  const [row] = plugin.selectedMeasurements;
  const legacy = { mr: row.mr, mt: row.mt, mn: row.mn, tn: row.tn, me: true };
  plugin.setSerializedParameters(legacy);
  assert.equal(plugin.selectedMeasurements[0].label, 'From preset');
  assert.equal(plugin.me, true);
  plugin.setSerializedParameters({ ...legacy, selectedMeasurements: [row, { ...row, key: 'broken', mr: [NaN] }] });
  assert.equal(plugin.selectedMeasurements.length, 1);
  assert.deepEqual(plain(plugin.mr), plain(row.mr));
  assert.match(plugin._selectionNotice, /could not be restored/);
  plugin.setSerializedParameters({ selectedMeasurements: [null] });
  assert.deepEqual(plain([plugin.selectedMeasurements, plugin.mr, plugin.mt]), [[], [], []]);
  plugin.setSerializedParameters({});
  assert.equal(plugin._selectionNotice, '');
});

test('Headphone EQ invalidates pending reads on removal, reset, restoration and disposal', async () => {
  const { plugin: active } = createPlugin();
  await loadFile(active, 'A.csv', measuredText);
  await loadFile(active, 'B.txt', estimatedText);
  const duplicate = Promise.withResolvers();
  const unrelated = Promise.withResolvers();
  const loadDuplicate = active._loadText(duplicate.promise, 'Alias', 'measurement', 'add');
  const loadOther = active._loadText(unrelated.promise, 'C', 'measurement', 'add');
  active._removeMeasurement(active.selectedMeasurements[0].key);
  duplicate.resolve(measuredText);
  unrelated.resolve(rawText);
  assert.deepEqual(await Promise.all([loadDuplicate, loadOther]), [false, true]);
  assert.deepEqual(plain(active.selectedMeasurements.map(row => row.mn)), ['B', 'C']);

  for (const operation of ['remove', 'reset', 'restore', 'dispose']) {
    for (const which of ['replace', 'add', 'target']) {
      const { plugin } = createPlugin();
      await loadFile(plugin, 'Measured.csv', measuredText);
      const [row] = plugin.selectedMeasurements;
      const { promise, resolve } = Promise.withResolvers();
      const read = which === 'target'
        ? plugin._loadText(promise, 'New target', 'target', 'replace', row.key)
        : plugin._loadText(promise, 'New measurement', 'measurement', which);
      if (operation === 'remove') plugin._removeMeasurement(row.key);
      if (operation === 'reset') plugin.resetToDefaults({});
      if (operation === 'restore') plugin.setSerializedParameters({ mt: curve(0), tn: 'New preset' });
      if (operation === 'dispose') plugin.cleanup();
      const state = plain(plugin.getSerializableParameters());
      resolve(rawText);
      assert.equal(await read, false, operation + ' during ' + which);
      assert.deepEqual(plain(plugin.getSerializableParameters()), state);
    }
  }
});

test('Headphone EQ target edits and reset undo and redo the rows and the actual FIR together', async () => {
  await withGlobals({ window: {}, document: { querySelector: () => null } }, async () => {
    const audio = { pipelineA: [], pipelineB: null, currentPipeline: 'A', getCurrentPipeline() { return this.pipelineA; },
      dispatchEvent() {}, setMasterBypass() {} };
    const core = { getSerializablePluginState: getSerializablePluginStateShort, updatePipelineUI() {},
      updateWorkletPlugin() {}, updateWorkletPlugins() {}, updateAllPluginDisplayState() {} };
    const manager = { audioManager: audio, core, expandedPlugins: new Set() };
    const history = manager.historyManager = new HistoryManager(manager);
    const builder = { pipelineManager: manager, pipelineCore: core, audioManager: audio };
    audio.pipelineManager = manager;
    manager.pluginManager = { createPlugin() {
      const { plugin } = createPlugin();
      PluginManager.prototype.captureDefaultParameters.call(null, plugin);
      PipelineItemBuilder.prototype.setupParameterUpdateHandling.call(builder, plugin);
      return plugin;
    } };
    const active = () => audio.pipelineA[0];
    audio.pipelineA.push(manager.pluginManager.createPlugin());
    const fingerprint = async () => {
      const p = active();
      const result = await p._design({ design: (config, sources) => designRoomEq({ config, sources }) }, p._designConfig());
      return [plain(p.getSerializableParameters()), createHash('sha256').update(result.channels[0]).digest('hex')];
    };
    await loadFile(active(), 'Measured.csv', measuredText);
    await loadFile(active(), 'Estimated.txt', estimatedText);
    await loadFile(active(), 'Third.csv', measuredText.replace('20,90,1', '20,84,1'));
    const first = active().selectedMeasurements[0];
    const before = await fingerprint();
    await active()._loadText('20 1\n20000 6', 'External target', 'target', 'replace', first.key);
    const after = await fingerprint();
    assert.notEqual(before[1], after[1]);
    assert.equal(first.tn, 'Measured target');
    history.undo();
    assert.deepEqual(await fingerprint(), before);
    history.redo();
    assert.deepEqual(await fingerprint(), after);
    const count = history.history.length;
    const { promise, resolve } = Promise.withResolvers();
    const operations = [
      active()._loadText(promise, 'Replacement', 'measurement'),
      active()._loadText(promise, 'Addition', 'measurement', 'add'),
      active()._loadText(promise, 'Target', 'target', 'replace', first.key)
    ];
    PipelineItemBuilder.prototype.resetPluginToDefaults.call(builder, active());
    assert.equal(history.history.length, count + 1);
    resolve(measuredText);
    assert.deepEqual(await Promise.all(operations), [false, false, false]);
    const reopened = createPlugin().plugin;
    reopened.setSerializedParameters(plain(active().getSerializableParameters()));
    assert.deepEqual(plain([reopened.selectedMeasurements, reopened.mt]), [[], []]);
    history.undo();
    assert.deepEqual(await fingerprint(), after);
  });
});

test('Headphone EQ reads AutoEQ index entries', () => {
  const Plugin = loadPlugin();
  const entries = Plugin.parseAutoEqIndex([
    '# Index',
    'This is a list of all the headphones.',
    '- [1MORE Aero (ANC Off)](./HypetheSonics/GRAS%20RA0045%20in-ear/1MORE%20Aero%20(ANC%20Off)) ' +
      'by HypetheSonics on GRAS RA0045',
    '- [HD 650](./oratory1990/over-ear/HD%20650) by oratory1990 on GRAS 43AG-7',
    '- [HD 650](./oratory1990/over-ear/HD%20650) by oratory1990 on GRAS 43AG-7',
    '- [HD 650](./oratory1990/on-ear/HD%20650) by oratory1990 on GRAS 43AG-7',
    '- [64 Audio A12t (m15 Apex module)](./oratory1990/in-ear/64%20Audio%20A12t%20(m15%20Apex%20module)) ' +
      'by oratory1990',
    '- [64 Audio A12t](./crinacle/Bruel%20&%20Kjaer%204620%20in-ear/64%20Audio%20A12t) by crinacle on ' +
      'Bruel & Kjaer 4620',
    '- [Broken](./nowhere'
  ].join('\r\n'));

  assert.deepEqual(plain(entries.map(({ label }) => label)), [
    '1MORE Aero (ANC Off) — HypetheSonics · GRAS RA0045 · Measured',
    'HD 650 — oratory1990 · GRAS 43AG-7 · Measured · over-ear',
    'HD 650 — oratory1990 · GRAS 43AG-7 · Measured · on-ear',
    '64 Audio A12t (m15 Apex module) — oratory1990 · Rig not listed · Measured',
    '64 Audio A12t — crinacle · Bruel & Kjaer 4620 · Estimated from EQ'
  ]);
  const [aero, , , , estimated] = entries;
  assert.equal(aero.key, 'HypetheSonics/GRAS%20RA0045%20in-ear/1MORE%20Aero%20(ANC%20Off)/1MORE%20Aero%20(ANC%20Off).csv');
  assert.equal(estimated.key,
    'crinacle/Bruel%20%26%20Kjaer%204620%20in-ear/64%20Audio%20A12t/64%20Audio%20A12t%20GraphicEQ.txt');
  assert.equal(estimated.url, 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/crinacle/' +
    'Bruel%20&%20Kjaer%204620%20in-ear/64%20Audio%20A12t/64%20Audio%20A12t%20GraphicEQ.txt');
  assert.deepEqual(plain([estimated.model, estimated.source, estimated.rig, estimated.estimated, estimated.name]),
    ['64 Audio A12t', 'crinacle', 'Bruel & Kjaer 4620', true, '64 Audio A12t (crinacle)']);
});

test('Headphone EQ turns GitHub page links into raw file links', () => {
  const Plugin = loadPlugin();
  const raw = 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results/oratory1990/over-ear/HD%20650';
  assert.equal(Plugin.toRawUrl('https://github.com/jaakkopasanen/AutoEq/blob/master/results/oratory1990/' +
    'over-ear/HD%20650/HD%20650.csv'), `${raw}/HD%20650.csv`);
  assert.equal(Plugin.toRawUrl('https://github.com/jaakkopasanen/AutoEq/tree/master/results/oratory1990/' +
    'over-ear/HD%20650'), `${raw}/HD%20650.csv`);
  // An EQ-only result folder loads the same GraphicEQ file as its search entry.
  assert.equal(Plugin.toRawUrl('https://github.com/jaakkopasanen/AutoEq/tree/master/results/crinacle/' +
    'Bruel%20&%20Kjaer%204620%20in-ear/64%20Audio%20A12t'), Plugin.parseAutoEqIndex(
    '- [64 Audio A12t](./crinacle/Bruel%20&%20Kjaer%204620%20in-ear/64%20Audio%20A12t) by crinacle')[0].url);
  for (const url of [`${raw}/HD%20650.csv`, 'https://example.com/hd650.txt']) {
    assert.equal(Plugin.toRawUrl(url), url);
  }
});

test('Headphone EQ recognizes GitHub Raw, file and folder links to a selected AutoEq result offline', async () => {
  const downloads = [];
  const Plugin = loadPlugin({ fetch: async url => {
    downloads.push(url);
    return { ok: downloads.length === 1, status: 503, text: async () => estimatedText };
  } });
  const plugin = new Plugin();
  plugin._scheduleDesign = () => {};
  const directory = 'crinacle/Bruel%20&%20Kjaer%204620%20in-ear/64%20Audio%20A12t';
  const [entry] = Plugin.parseAutoEqIndex(`- [64 Audio A12t](./${directory}) by crinacle on Bruel & Kjaer 4620`);
  await plugin._loadUrl(entry.url, entry.name, 'add', entry.label);
  await loadFile(plugin, 'Measured.csv', measuredText);
  const selection = plugin.selectedMeasurements;
  const response = plugin._designConfig().response;
  const github = 'https://github.com/jaakkopasanen/AutoEq';
  const raw = 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq';
  const encoded = directory.replace('&', '%26');
  const file = `results/${encoded}/64%20Audio%20A12t%20GraphicEQ.txt`;
  const qualified = `refs/heads/master/${file}`;
  assert.equal(Plugin.toRawUrl(`${github}/raw/${qualified}`), `${raw}/${qualified}`);
  for (const url of [`${raw}/${qualified}`, `${github}/raw/${qualified}`, `${github}/raw/master/${file}`,
    `${github}/blob/${qualified}?raw=true`, `${github}/tree/refs/heads/master/results/${encoded}`]) {
    assert.equal(Plugin.autoEqKey(url), entry.key);
    assert.equal(await plugin._loadUrl(url, undefined, 'add'), false);
  }
  assert.equal(selection.length, 2);
  assert.equal(plugin.selectedMeasurements, selection);
  assert.deepEqual(plugin._designConfig().response, response);
  assert.deepEqual(downloads, [entry.url]);
  assert.equal(plugin._measurementRequests.size, 0);
  assert.notEqual(Plugin.autoEqKey(`${raw}/${qualified.replace('4620', '711')}`), entry.key);
  for (const url of [`${github}/raw/refs/heads/master/measurements/data.csv`,
    `https://github.com/other/AutoEq/raw/${qualified}`]) {
    assert.equal(Plugin.toRawUrl(url), url);
    assert.equal(Plugin.autoEqKey(url), null);
  }
});

test('Headphone EQ loads named text into the measurement and its target', async () => {
  const { plugin } = createPlugin();
  assert.equal(await plugin._loadText('frequency,raw,target\n20,90,1\n20000,90,1', 'HD 650 (oratory1990)',
    'measurement'), true);
  assert.deepEqual(plain([plugin.mn, plugin.tn, plugin.mr[0], plugin.mt[240]]),
    ['HD 650 (oratory1990)', 'HD 650 (oratory1990) target', 90, 1]);
  assert.equal(await plugin._loadText('PK', 'broken', 'measurement'), false);
  assert.equal(plugin.mn, 'HD 650 (oratory1990)');
});

test('Headphone EQ marks an estimated measurement however it is loaded and drops its 0 dB target', async () => {
  const { Plugin, plugin } = createPlugin();
  const estimated = 'The measurement is estimated from published EQ settings.';
  const graphicEq = 'GraphicEQ: 20 -4; 20000 2';
  const raw = 'frequency,raw\n20,80\n20000,80';
  await plugin._loadFile({ name: 'A GraphicEQ.txt', text: async () => graphicEq }, 'measurement');
  plugin._lastDesign = { previews: [] };
  assert.deepEqual(plain([plugin.mn, plugin.tn, plugin.me]), ['A GraphicEQ', 'A GraphicEQ target', true]);
  assert.deepEqual(plain(plugin._readyStatus()),
    [`Correction for A GraphicEQ toward A GraphicEQ target is ready. ${estimated}`, 'ready']);
  plugin._lastDesign = { qualityWarnings: ['filterAccuracy'] };
  assert.ok(plugin._readyStatus()[0].endsWith(estimated));

  // Presets keep the origin.
  const copy = new Plugin();
  copy._scheduleDesign = () => {};
  copy.setSerializedParameters(plugin.getSerializableParameters());
  assert.equal(copy.me, true);

  // Another measurement without a target waits for one instead of using the 0 dB line.
  await plugin._loadText(raw, 'B', 'measurement');
  assert.deepEqual(plain([plugin.mn, plugin.me, plugin.mt, plugin.tn]), ['B', false, [], '']);
  assert.equal(plugin._readyStatus()[0], 'Load a target curve to apply the correction.');
  assert.equal('me' in plugin.getSerializableParameters(), false);

  // A target loaded on purpose stays in use.
  await plugin._loadText(graphicEq, 'A', 'measurement');
  await plugin._loadText(raw, 'Harman', 'target');
  await plugin._loadText(raw, 'B', 'measurement');
  assert.deepEqual(plain([plugin.tn, plugin.me]), ['Harman', false]);
});

test('Headphone EQ keeps the measurement started last when an earlier download finishes after it', async () => {
  const http = deferredDownloads();
  const plugin = new (loadPlugin({ fetch: http.fetch }))();
  plugin._scheduleDesign = () => {};
  const urlA = 'https://example.com/A/a.csv';
  const urlB = 'https://example.com/B/b.csv';
  const responseA = http.expect(urlA);
  const responseB = http.expect(urlB);
  const a = plugin._loadUrl(urlA, 'A');
  await responseA.started;
  const b = plugin._loadUrl(urlB, 'B');
  responseB.finish('frequency,raw,target\n20,70,70\n20000,70,70');
  assert.equal(await b, true);
  responseA.finish('frequency,raw,target\n20,90,90\n20000,90,90');
  assert.equal(await a, false);
  assert.deepEqual(plain([plugin.mn, plugin.tn, plugin.mr[0], plugin.mt[0]]), ['B', 'B target', 70, 70]);
});

test('Headphone EQ draws a lone measurement around 0 dB and the correction without headroom', () => {
  const { plugin } = createPlugin();
  plugin.setParameters({ mr: Array(GRID_SIZE).fill(86) });
  for (const value of plugin._graphCurves()[0][1]) assert.ok(Math.abs(value) < 1e-9);

  plugin.setParameters({ mt: curve(0) });
  plugin._adjustEditor = { _sampleRate: plugin._sampleRate, calculateBandResponse: () => 0 };
  plugin._lastDesign = {
    response: plugin._designConfig().response,
    previews: [{
      frequencies: [100, 1000], referenceLevelDb: 80, headroomDb: -3,
      measuredDb: [80, 80], baseCorrectionDb: [1, -2], predictedBaseDb: [80, 80]
    }]
  };
  assert.deepEqual(plain(plugin._graphCurves()[2][1]), [1, -2]);
});

test('Headphone EQ keeps the old design but draws the normalized measurement when another one is loaded', () => {
  const { plugin } = createPlugin();
  plugin._adjustEditor = { _sampleRate: plugin._sampleRate, calculateBandResponse: () => 0 };
  plugin.setParameters({ mr: Array(GRID_SIZE).fill(80), mt: curve(0) });
  const design = {
    response: plugin._designConfig().response,
    previews: [{
      frequencies: [100, 1000], referenceLevelDb: 80, headroomDb: 0,
      measuredDb: [90, 70], baseCorrectionDb: [-10, 10], predictedBaseDb: [80, 80]
    }]
  };
  plugin._lastDesign = design;
  plugin.setParameters({ ea0: !plugin.ea0 });
  assert.equal(plugin._graphCurves()[2][1].length, 2);

  plugin.setParameters({ mr: Array(GRID_SIZE).fill(86), mn: 'B', mt: Array(GRID_SIZE).fill(3), tn: 'B target' });
  assert.equal(plugin._lastDesign, design);
  const [measurement, , correction, corrected] = plugin._graphCurves();
  assert.equal(measurement[1].length, GRID_SIZE);
  for (const value of measurement[1]) assert.ok(Math.abs(value - 3) < 1e-9);
  assert.deepEqual(plain([correction, corrected]), [null, null]);
});
