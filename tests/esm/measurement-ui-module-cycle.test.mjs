import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { createGraphGeometry } from '../../features/measurement/graph-geometry.js';
import CorrectionHandler, {
  smoothingToBinsPerOct
} from '../../features/measurement/ui/correction-handler.js';
import {
  buildPerChannelPEQClipboardPayload,
  buildPEQClipboardPayload,
  buildRoomEqClipboardPayload,
  copyPEQClipboardPayload
} from '../../features/measurement/ui/peq-clipboard.js';
import { UIManager } from '../../features/measurement/ui/ui-manager.js';
import AnalysisController from '../../features/measurement/ui/analysis-controller.js';
import { initializeSpeakerDistortionScreens, restoreBorrowedControls, speakerDistortionAudio }
  from '../../features/measurement/ui/speaker-distortion-setup.js';
import { clearRefitState, startRefit } from '../../features/measurement/ui/speaker-distortion-refit.js';
import dataStorage from '../../features/measurement/dataStorage.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { createSpeakerModel } from '../helpers/speaker-model-fixture.mjs';

const controllerModules = [
  '../../features/measurement/measurement-controller/index.js',
  '../../features/measurement/measurement-controller/level-adjustment.js',
  '../../features/measurement/measurement-controller/sweep-measurement.js'
];

const internalModules = [
  '../../features/measurement/app.js',
  '../../features/measurement/ui/ui-manager.js',
  '../../features/measurement/measurement-controller/index.js',
  '../../features/measurement/measurement-controller/level-adjustment.js',
  '../../features/measurement/measurement-controller/sweep-measurement.js',
  '../../features/measurement/measurement-controller/graph-utils.js',
  '../../features/measurement/measurement-controller/audio-processing.js'
];

test('measurement controller modules import the canonical UI module without compatibility shims', () => {
  for (const modulePath of controllerModules) {
    const source = readFileSync(new URL(modulePath, import.meta.url), 'utf8');
    assert.match(source, /from ['"]\.\.\/ui\/ui-manager\.js['"]/);
    assert.doesNotMatch(source, /from ['"]\.\.\/uiManager\.js['"]/);
  }

  for (const legacyName of [
    'audioUtils.js',
    'measurementController.js',
    'peqCalculator.js',
    'uiManager.js'
  ]) {
    assert.equal(existsSync(new URL(`../../features/measurement/${legacyName}`, import.meta.url)), false);
  }
});

test('speaker distortion setup loads as the first measurement module', () => {
  const setup = new URL('../../features/measurement/ui/speaker-distortion-setup.js', import.meta.url).href;
  const manager = new URL('../../features/measurement/ui/ui-manager.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    const { confirmSpeakerDistortionLeave } = await import(${JSON.stringify(setup)});
    const { default: uiManager } = await import(${JSON.stringify(manager)});
    assert.equal(typeof confirmSpeakerDistortionLeave, 'function');
    assert.equal(typeof uiManager.showScreen, 'function');
  `], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('measurement implementation modules bypass cache-busted compatibility entries', () => {
  const appSource = readFileSync(
    new URL('../../features/measurement/app.js', import.meta.url),
    'utf8'
  );
  for (const modulePath of internalModules) {
    const source = readFileSync(new URL(modulePath, import.meta.url), 'utf8');
    assert.doesNotMatch(
      source,
      /(?:\.\.\/|\.\/)(?:audioUtils|uiManager|measurementController|peqCalculator)\.js['"]/
    );
  }

  const html = readFileSync(
    new URL('../../features/measurement/measurement.html', import.meta.url),
    'utf8'
  );
  assert.doesNotMatch(
    html,
    /<script[^>]+src="(?:audioUtils|dataStorage|uiManager|measurementController|peqCalculator|i18n)\.js"/
  );

  const correctionSource = readFileSync(
    new URL('../../features/measurement/ui/correction-handler.js', import.meta.url),
    'utf8'
  );
  assert.match(correctionSource, /import \{ PEQCalculator \} from ['"]\.\.\/peq-calculator\/peq-calculator\.js['"]/);
  assert.match(correctionSource, /smoothingToBinsPerOct\(settings\.smoothing\)/);
  assert.doesNotMatch(appSource, /initializePEQCalculator|window\.PEQCalculator/);
});

test('PEQ smoothing conversion preserves both slider boundaries', () => {
  assert.equal(smoothingToBinsPerOct(0.01), 3.21);
  assert.equal(smoothingToBinsPerOct(1), 24);
});

test('channel correction intersects the requested range with its measured band before smoothing and solving', async () => {
  const measurement = {
    sampleRate: 48000, outputChannels: ['left', '2'],
    sweepBand: { mode: 'perChannel', common: { minFreq: 20, maxFreq: 20000 }, perChannel: [
      { channel: 'left', minFreq: 40, maxFreq: 400 },
      { channel: '2', minFreq: 1500, maxFreq: 1800 }
    ] }
  };
  const response = [[20, 100], [1500, 0], [1550, 1], [1600, 2], [1650, 3], [1700, 2], [1750, 1], [1800, 0], [5000, -100]];
  const smoothingInputs = [];
  const calls = [];
  const manager = new UIManager();
  const handler = manager.correctionHandler;
  handler.peqCalculator.calculatePEQParameters = (...args) => { calls.push(args); return []; };
  await withGlobals({ window: { app: { audioUtils: {
    smoothFrequencyResponse: input => { smoothingInputs.push(input); return input; }
  } } } }, async () => {
    const settings = { lowFreq: 1600, highFreq: 10000, smoothing: 0.3, eqBandCount: 3 };
    await handler.calculatePEQParametersForResponse(response, settings, measurement, '2');
    assert.deepEqual(calls[0].slice(1, 4), [1600, 1800, 3]);
    assert.deepEqual(smoothingInputs[0].map(([frequency]) => frequency), [1600, 1650, 1700, 1750, 1800]);
    assert.deepEqual(calls[0][0], smoothingInputs[0]);
    assert.deepEqual(await handler.calculatePEQParametersForResponse(response,
      { ...settings, highFreq: 1000 }, measurement, '2'), []);
    assert.deepEqual(await handler.calculatePEQParametersForResponse(response.slice(0, 4),
      settings, measurement, '2'), []);
    assert.equal(calls.length, 1);
  });
});

test('channel switching clears stale EQ and shares the selected correction with clipboard and file exports', async t => {
  const measurement = {
    id: 'channel-eq', name: 'Channel EQ', outputChannels: ['left', '2'],
    averageFrequencyResponse: [[100, 1]],
    channelResponses: [
      { channel: 'left', averageFrequencyResponse: [[100, 2]] },
      { channel: '2', averageFrequencyResponse: [[1500, 3]] }
    ],
    points: [{ channels: [{ channel: 'left', frequencyResponse: [[100, 7]] }] }],
    peqParameters: [{ frequency: 200, gain: 1, Q: 1 }]
  };
  const originalGetMeasurement = dataStorage.getMeasurementById;
  dataStorage.getMeasurementById = () => measurement;
  t.after(() => { dataStorage.getMeasurementById = originalGetMeasurement; });
  const manager = new UIManager();
  manager.selectedMeasurementId = measurement.id;
  const display = manager.measurementDisplay;
  display.selectedPointIndex = 0;
  display.selectedChannel = 'left';
  manager.updateResultsGraph = () => {};
  manager.graphRenderer.updateImpulseResponseGraph = () => {};
  let requested = 0;
  manager.correctionHandler.requestCorrectionUpdate = () => { requested += 1; };
  const calculations = [];
  manager.correctionHandler.calculatePEQParametersForResponse = (response, settings, source, channel) =>
    new Promise(resolve => { calculations.push({ response, settings, source, channel, resolve }); });
  const settings = { lowFreq: 20, highFreq: 20000, smoothing: 0.3, eqBandCount: 1 };
  await withGlobals({ document: { querySelectorAll: () => [] } }, async () => {
    const earlier = manager.correctionHandler.calculatePEQParameters(settings);
    display.selectChannel('2');
    assert.equal(measurement.peqParameters, undefined);
    assert.equal(requested, 1);
    const current = manager.correctionHandler.calculatePEQParameters(settings);
    assert.equal(calculations[1].channel, '2');
    assert.strictEqual(calculations[1].response, measurement.channelResponses[1].averageFrequencyResponse);
    const selectedParameters = [{ frequency: 1600, gain: -3, Q: 1 }];
    calculations[1].resolve(selectedParameters);
    await current;
    calculations[0].resolve([{ frequency: 100, gain: 8, Q: 1 }]);
    await earlier;
    assert.strictEqual(measurement.peqParameters, selectedParameters);
    const payload = JSON.parse(buildPEQClipboardPayload(measurement, 1));
    assert.equal(payload[0].f0, 1600);
    const downloads = [];
    manager.downloadFile = (...args) => downloads.push(args);
    manager.exportCSV();
    manager.exportTXT();
    assert.equal(downloads[0][0], dataStorage.exportPEQtoCSV(selectedParameters));
    assert.equal(downloads[1][0], dataStorage.exportPEQtoTXT(selectedParameters));

    display.selectChannel('all');
    const average = manager.correctionHandler.calculatePEQParameters(settings);
    assert.strictEqual(calculations[2].response, measurement.averageFrequencyResponse);
    calculations[2].resolve([{ frequency: 500, gain: -1, Q: 1 }]);
    await average;
    assert.equal(measurement.peqParameters[0].frequency, 500);
  });
});

test('new measurement startup serializes audio initialization and device population', () => {
  const appSource = readFileSync(
    new URL('../../features/measurement/app.js', import.meta.url),
    'utf8'
  );
  const uiSource = readFileSync(
    new URL('../../features/measurement/ui/ui-manager.js', import.meta.url),
    'utf8'
  );

  assert.doesNotMatch(appSource, /newMeasurementBtn[^;]+addEventListener/);
  assert.match(
    uiSource,
    /await window\.app\.initializeAudio\(\);\s+await window\.app\.populateAudioDevices\(\);/
  );
});

test('late frequency response setup cannot leave vibration measurement or stop its audio', async t => {
  const manager = new UIManager();
  const ready = Promise.withResolvers();
  const app = {
    initializeAudio: () => ready.promise,
    populateAudioDevices: async () => {},
    selectSavedAudioDevices: t.mock.fn()
  };
  const document = {
    getElementById: () => null, querySelectorAll: () => [], querySelector: () => null,
    body: { classList: { contains: () => false } }
  };
  const cleanup = t.mock.method(manager, 'cleanupAudioBeforeNavigation', () => {});
  t.mock.method(manager, 'prepareConfigScreen', () => manager.showScreen('measurementConfigScreen'));
  await withGlobals({ document, window: { app, scrollTo() {} } }, async () => {
    manager.showScreen('newMeasurementScreen');
    const opening = manager.startNewMeasurement();
    manager.showScreen('vibrationSetupScreen');
    ready.resolve();
    await opening;
    assert.equal(manager.currentScreen, 'vibrationSetupScreen');
    assert.equal(cleanup.mock.callCount(), 0);
    assert.equal(app.selectSavedAudioDevices.mock.callCount(), 0);
  });
});

test('measurement setup failure restores every configuration control', () => {
  const appSource = readFileSync(
    new URL('../../features/measurement/app.js', import.meta.url),
    'utf8'
  );
  const submitStart = appSource.indexOf(
    "document.getElementById('configForm').addEventListener('submit'"
  );
  const submitEnd = appSource.indexOf('// White noise toggle button', submitStart);
  const submitSource = appSource.slice(submitStart, submitEnd);

  assert.notEqual(submitStart, -1);
  assert.match(submitSource, /uiManager\.setConfigFormBusy\(configForm, true\);/);
  assert.match(
    submitSource,
    /finally \{[\s\S]*?configSubmissionPromise = null;[\s\S]*?uiManager\.setConfigFormBusy\(configForm, false\);/
  );
});

test('back-from-sweep transition has one single-flight owner with retryable cleanup', () => {
  const appSource = readFileSync(
    new URL('../../features/measurement/app.js', import.meta.url),
    'utf8'
  );
  const controllerSource = readFileSync(
    new URL('../../features/measurement/measurement-controller/index.js', import.meta.url),
    'utf8'
  );

  assert.equal(
    [...appSource.matchAll(/backFromSweepButton\.addEventListener/g)].length,
    1
  );
  assert.doesNotMatch(controllerSource, /backFromSweepBtn/);
  const transitionStart = appSource.indexOf(
    "const backFromSweepButton = document.getElementById('backFromSweepBtn');"
  );
  const transitionEnd = appSource.indexOf(
    "window.addEventListener('pagehide'",
    transitionStart
  );
  const transitionSource = appSource.slice(transitionStart, transitionEnd);
  const guardIndex = transitionSource.indexOf(
    'if (backFromSweepTransitionPromise) return;'
  );
  const cancelIndex = transitionSource.indexOf(
    'measurementController.cancelMeasurement();'
  );

  assert.notEqual(transitionStart, -1);
  assert.ok(guardIndex >= 0 && guardIndex < cancelIndex);
  assert.match(transitionSource, /backFromSweepButton\.disabled = true;/);
  assert.match(
    transitionSource,
    /Promise\.resolve\(\)\.then\(async \(\) =>[\s\S]*?await measurementController\.prepareForLevelAdjustment\(\)/
  );
  assert.match(
    transitionSource,
    /finally \{[\s\S]*?backFromSweepTransitionPromise = null;[\s\S]*?backFromSweepButton\.disabled = false;/
  );
});

test('graph geometry preserves logarithmic frequency and linear value endpoints', () => {
  const geometry = createGraphGeometry({
    width: 1000,
    height: 500,
    padding: { top: 20, right: 20, bottom: 30, left: 50 },
    minFrequency: 20,
    maxFrequency: 20000,
    minValue: -24,
    maxValue: 24
  });

  assert.equal(geometry.frequencyToX(20), 50);
  assert.equal(geometry.frequencyToX(20000), 980);
  assert.equal(geometry.frequencyToX(200), 360);
  assert.ok(Math.abs(geometry.xToFrequency(360) - 200) < 1e-10);
  assert.equal(geometry.valueToY(24), 20);
  assert.equal(geometry.valueToY(-24), 470);
  assert.equal(geometry.valueToY(0), 245);
  assert.equal(geometry.yToValue(245), 0);
});

test('PEQ clipboard payload preserves band layout, order, channel, and formatting', () => {
  const parameters = Array.from({ length: 15 }, (_, index) => ({
    frequency: 15000 - index * 900,
    gain: index - 7,
    Q: 0.5 + index / 10
  }));

  for (let bandCount = 3; bandCount <= 15; bandCount += 1) {
    const payload = buildPEQClipboardPayload({
      outputChannel: bandCount % 2 ? 'left' : 'right',
      peqParameters: parameters.slice(0, bandCount)
    }, bandCount);
    const [effect] = JSON.parse(payload);
    const slotCount = bandCount >= 6 ? 15 : 5;
    assert.equal(effect.nm, bandCount >= 6 ? '15Band PEQ' : '5Band PEQ');
    assert.equal(effect.ch, bandCount % 2 ? 'L' : 'R');
    assert.equal(Array.from({ length: slotCount }, (_, index) => effect[`e${index}`])
      .filter(Boolean).length, bandCount);
    const assigned = Array.from({ length: slotCount }, (_, index) =>
      effect[`e${index}`] ? effect[`f${index}`] : null).filter(value => value !== null);
    assert.deepEqual(assigned, parameters.slice(0, bandCount)
      .map(parameter => parameter.frequency).sort((left, right) => left - right));
    assert.equal(payload, JSON.stringify([effect], null, 2));
  }

  assert.equal(buildPEQClipboardPayload({
    outputChannel: 'left',
    peqParameters: parameters.slice(0, 3)
  }, 3), JSON.stringify([{
    nm: '5Band PEQ',
    en: true,
    ch: 'L',
    f0: 13200, g0: -5, q0: 0.7, t0: 'pk', e0: true,
    f1: 316, g1: 0, q1: 1, t1: 'pk', e1: false,
    f2: 14100, g2: -6, q2: 0.6, t2: 'pk', e2: true,
    f3: 3160, g3: 0, q3: 1, t3: 'pk', e3: false,
    f4: 15000, g4: -7, q4: 0.5, t4: 'pk', e4: true
  }], null, 2));
});

test('channel PEQ clipboard payload creates one correctly routed effect per channel', () => {
  const parameters = [
    { frequency: 1000, gain: -2, Q: 1 },
    { frequency: 100, gain: 1, Q: 0.7 },
    { frequency: 10000, gain: -1, Q: 1.2 }
  ];
  const payload = buildPerChannelPEQClipboardPayload([
    { channel: 'left', peqParams: parameters },
    { channel: '2', peqParams: parameters.map(parameter => ({ ...parameter, gain: parameter.gain - 1 })) }
  ], 3);
  const effects = JSON.parse(payload);

  assert.deepEqual(effects.map(effect => effect.ch), ['L', '3']);
  assert.deepEqual(effects.map(effect => effect.nm), ['5Band PEQ', '5Band PEQ']);
  assert.equal(payload, JSON.stringify(effects, null, 2));
  assert.equal(JSON.parse(buildPEQClipboardPayload({
    outputChannel: 'multi',
    peqParameters: parameters
  }, 3))[0].ch, undefined);
});

test('Room EQ copy selects the measurement, or the store channel ids of a multichannel one', () => {
  assert.deepEqual(JSON.parse(buildRoomEqClipboardPayload({ id: 'm1', name: 'Desk', outputChannel: 'right' })),
    [{ nm: 'Room EQ', en: true, ch: 'R', ms: 'm1', mn: 'Desk' }]);
  assert.deepEqual(JSON.parse(buildRoomEqClipboardPayload({
    id: 'm2', name: 'Room', outputChannel: 'multi', outputChannels: ['left', 'right', '2']
  })), [{
    nm: 'Room EQ', en: true,
    ms0: 'm2::ch=left', mn0: 'Room [Ch 1]',
    ms1: 'm2::ch=right', mn1: 'Room [Ch 2]',
    ms2: 'm2::ch=2', mn2: 'Room [Ch 3]',
    ch: 'A'
  }]);
});

test('single PEQ copy follows the displayed measurement channel', async () => {
  const eqBandCount = { value: '3' };
  await withGlobals({
    window: {
      addEventListener() {},
      electronAPI: {
        async writeClipboardText(payload) {
          this.payload = payload;
          return true;
        }
      }
    },
    document: {
      addEventListener() {},
      getElementById: id => id === 'eqBandCount' ? eqBandCount : null
    }
  }, async () => {
    await import(`../../features/measurement/app.js?peq-copy-channel=${Date.now()}`);
    const storage = window.app.dataStorage;
    const originalGetMeasurement = storage.getMeasurementById;
    const manager = window.app.uiManager;
    const originalMeasurementId = manager.selectedMeasurementId;
    const originalChannel = manager.measurementDisplay.selectedChannel;
    const parameters = [{ frequency: 1000, gain: -2, Q: 1 }];
    try {
      for (const { outputChannel, outputChannels, selectedChannel, expected } of [
        { outputChannel: 'multi', outputChannels: ['left', '2'], selectedChannel: '2', expected: '3' },
        { outputChannel: 'multi', outputChannels: ['left', '3'], selectedChannel: '3', expected: '4' },
        { outputChannel: 'multi', outputChannels: ['left', '7'], selectedChannel: '7', expected: '8' },
        { outputChannel: 'multi', outputChannels: ['left', 'right'], selectedChannel: 'right', expected: 'R' },
        { outputChannel: 'multi', outputChannels: ['left', 'right'], selectedChannel: 'all', expected: undefined },
        { outputChannel: '2', selectedChannel: 'all', expected: '3' },
        { outputChannel: 'left', selectedChannel: 'all', expected: 'L' },
        { outputChannel: 'right', selectedChannel: 'all', expected: 'R' }
      ]) {
        const measurement = {
          id: `copy-${selectedChannel}`, outputChannel, outputChannels, peqParameters: parameters
        };
        storage.getMeasurementById = () => measurement;
        manager.selectedMeasurementId = measurement.id;
        manager.measurementDisplay.selectedChannel = selectedChannel;
        await window.app.copyPEQToClipboard();
        assert.equal(JSON.parse(window.electronAPI.payload)[0].ch, expected);
      }
    } finally {
      storage.getMeasurementById = originalGetMeasurement;
      manager.selectedMeasurementId = originalMeasurementId;
      manager.measurementDisplay.selectedChannel = originalChannel;
    }
  });
});

test('PEQ clipboard completion follows the asynchronous write result', async () => {
  let resolveWrite;
  let settled = false;
  const measurement = {
    peqParameters: [{ frequency: 1000, gain: -2, Q: 1 }]
  };
  const pending = copyPEQClipboardPayload(measurement, 3, () =>
    new Promise(resolve => { resolveWrite = resolve; }));
  pending.finally(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  resolveWrite(true);
  await pending;
  assert.equal(settled, true);

  await assert.rejects(
    copyPEQClipboardPayload(measurement, 3, async () => false),
    /Clipboard write was rejected/
  );
  await assert.rejects(
    copyPEQClipboardPayload(measurement, 3, async () => {
      throw new Error('clipboard unavailable');
    }),
    /clipboard unavailable/
  );
});

test('correction scheduler runs only the last request and closes the spinner', async t => {
  const originalDocument = globalThis.document;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const spinner = { style: { display: 'none' } };
  const callbacks = new Map();
  let nextTimerId = 1;
  globalThis.document = { getElementById: () => spinner };
  globalThis.setTimeout = callback => {
    const timerId = nextTimerId++;
    callbacks.set(timerId, callback);
    return timerId;
  };
  globalThis.clearTimeout = timerId => callbacks.delete(timerId);
  t.after(() => {
    globalThis.document = originalDocument;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  });

  const notices = [];
  const handler = new CorrectionHandler({
    measurementStateGeneration: 2,
    showNotification: (...args) => notices.push(args)
  });
  const generations = [];
  handler.updateCorrection = async generation => { generations.push(generation); };
  handler.requestCorrectionUpdate(1);
  handler.requestCorrectionUpdate(2);
  assert.equal(callbacks.size, 1);
  callbacks.values().next().value();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(generations, [2]);
  assert.equal(spinner.style.display, 'none');

  handler.updateCorrection = async () => { throw new Error('developer-only detail'); };
  handler.requestCorrectionUpdate(2);
  callbacks.values().next().value();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(spinner.style.display, 'none');
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0][0], /developer-only detail/);
});

test('showScreen cleans up only when leaving an audio-active screen', () => {
  const originalDocument = globalThis.document;
  globalThis.document = {
    querySelectorAll: () => [],
    querySelector: () => null,
    body: { classList: { contains: () => false } }
  };
  const originalWindow = globalThis.window;
  globalThis.window = { scrollTo: () => {} };
  try {
    const manager = {
      currentScreen: 'levelAdjustmentScreen',
      cleanupCalls: 0,
      cleanupAudioBeforeNavigation() { this.cleanupCalls += 1; }
    };
    UIManager.prototype.showScreen.call(manager, 'measurementConfigScreen');
    assert.equal(manager.cleanupCalls, 1);
    UIManager.prototype.showScreen.call(manager, 'resultsDisplayScreen');
    assert.equal(manager.cleanupCalls, 1);
    manager.currentScreen = 'levelAdjustmentScreen';
    UIManager.prototype.showScreen.call(manager, 'sweepMeasurementScreen');
    UIManager.prototype.showScreen.call(manager, 'sweepMeasurementScreen');
    assert.equal(manager.cleanupCalls, 1);
    UIManager.prototype.showScreen.call(manager, 'resultsDisplayScreen');
    assert.equal(manager.cleanupCalls, 2);
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
  }
});

test('navigation callers leave transition cleanup to showScreen while page departure cleans up independently', async () => {
  const appSource = readFileSync(
    new URL('../../features/measurement/app.js', import.meta.url), 'utf8'
  );
  const uiSource = readFileSync(
    new URL('../../features/measurement/ui/ui-manager.js', import.meta.url), 'utf8'
  );
  const displaySource = readFileSync(
    new URL('../../features/measurement/ui/measurement-display.js', import.meta.url), 'utf8'
  );
  const controllerSource = readFileSync(
    new URL('../../features/measurement/measurement-controller/index.js', import.meta.url), 'utf8'
  );
  const backStart = appSource.indexOf("document.getElementById('backFromLevelBtn')");
  const backEnd = appSource.indexOf('const backFromSweepButton', backStart);
  const startNewStart = uiSource.indexOf('async startNewMeasurement()');
  const startNewEnd = uiSource.indexOf('prepareConfigScreen()', startNewStart);
  const selectStart = displaySource.indexOf('async selectMeasurement(id)');
  const selectEnd = displaySource.indexOf('displayMeasurementDetails(', selectStart);

  assert.doesNotMatch(appSource.slice(backStart, backEnd), /cleanupAudioBeforeNavigation/);
  assert.doesNotMatch(uiSource.slice(startNewStart, startNewEnd), /cleanupAudioBeforeNavigation/);
  assert.doesNotMatch(displaySource.slice(selectStart, selectEnd), /cleanupAudioBeforeNavigation/);
  assert.doesNotMatch(controllerSource, /backFromLevelBtn|returnToConfigScreen/);

  const start = appSource.indexOf('function setupEventConnections()');
  const end = appSource.indexOf('\n}', start) + 2;
  const listeners = new Map();
  const calls = [];
  const node = { addEventListener() {}, replaceChildren() {} };
  const document = { getElementById: () => node, createElement: () => ({}), querySelectorAll: () => [] };
  const window = { addEventListener(type, listener) {
    const callbacks = listeners.get(type) ?? [];
    listeners.set(type, [...callbacks, listener]);
  } };
  const uiManager = {
    unsavedSpeakerResult: {},
    cleanupAudioBeforeNavigation() { calls.push('audio cleanup'); }
  };
  await withGlobals({ document, window }, async () => {
    initializeSpeakerDistortionScreens(uiManager);
    runInNewContext(`${appSource.slice(start, end)}\nsetupEventConnections()`, {
      document, window, uiManager, cancelSpeakerDistortionAudio: () => calls.push('cancel speaker audio')
    });
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const listener of listeners.get('beforeunload')) listener(event);
    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(calls, []);
    for (const listener of listeners.get('pagehide')) listener();
    assert.deepEqual(calls, ['cancel speaker audio', 'audio cleanup']);
  });
});

test('the chooser keeps edits on Cancel and restores the saved frequency response before a speaker run', async t => {
  const original = { id: 'frequency-response', name: 'Original', points: [{ name: 'Keep' }, { name: 'Removed' }] };
  const edited = { ...structuredClone(original), _editSnapshot: structuredClone(original), _deletedPointIds: [1] };
  edited.name = 'Edited';
  edited.points.pop();
  t.mock.property(dataStorage, 'measurements', [edited]);
  t.mock.method(dataStorage, 'loadUserSettings', () => ({ sweepLength: 65536 }));
  const savedId = 'speaker-result';
  const add = t.mock.method(dataStorage, 'addMeasurement', async record => {
    dataStorage.measurements.unshift({ ...record, id: savedId });
    return savedId;
  });
  t.mock.method(AnalysisController.prototype, 'initialize', () => {});
  t.mock.method(AnalysisController.prototype, 'refresh', () => {});
  t.mock.method(AnalysisController.prototype, 'selectTab', function (tab) { this.activeTab = tab; });
  t.mock.method(globalThis, 'setTimeout', callback => { callback(); });

  function createElement() {
    const listeners = new Map();
    const node = { style: {}, classList: { toggle() {} }, value: '', nextElementSibling: { before() {} },
      addEventListener: (type, listener) => listeners.set(type, listener), click: () => listeners.get('click')(),
      closest: () => node, replaceChildren() {}, before() {}, append() {}, remove() {}, focus() {}, setAttribute() {} };
    return node;
  }
  const elements = new Map();
  const byId = id => {
    if (!elements.has(id)) elements.set(id, createElement());
    return elements.get(id);
  };
  const document = { getElementById: byId, querySelectorAll: () => [], querySelector: createElement,
    addEventListener() {}, createElement, createComment: () => ({ replaceWith() {} }),
    documentElement: { lang: 'en' }, body: { append() {} } };
  const window = { addEventListener() {}, app: { initializeAudio: async () => {}, populateAudioDevices: async () => {},
    selectSavedAudioDevices() {}, syncSweepBandChannelChoices() {} } };
  byId('sampleRate').value = '48000';
  byId('outputChannelCount').value = '2';
  byId('editActions').style.display = 'block';
  byId('resultName').value = 'Edited';

  const manager = new UIManager();
  manager.selectedMeasurementId = original.id;
  manager.hasUnsavedChanges = true;
  manager.showScreen = screen => { manager.currentScreen = screen; };
  manager.initializeCorrectionControls = () => {};
  manager.correctionHandler.requestCorrectionUpdate = () => {};
  manager.measurementDisplay.displayMeasurementDetails = id => { byId('resultName').value = dataStorage.getMeasurementById(id).name; };
  await withGlobals({ document, window }, async () => {
    manager.initializeEventListeners();
    assert.equal(manager.speakerDistortionAudio, speakerDistortionAudio);
    await byId('newMeasurementBtn').click();
    assert.equal(byId('confirmationDialog').style.display, 'flex');
    assert.equal(manager.currentScreen, 'resultsDisplayScreen');
    byId('cancelBtn').click();
    assert.equal(manager.selectedMeasurementId, original.id);
    assert.equal(manager.hasUnsavedChanges, true);
    assert.equal(byId('resultName').value, 'Edited');
    assert.equal(edited.points.length, 1);

    await byId('newMeasurementBtn').click();
    byId('confirmBtn').click();
    assert.equal(manager.currentScreen, 'newMeasurementScreen');
    byId('newMeasurementBack').click();
    assert.equal(manager.currentScreen, 'resultsDisplayScreen');
    assert.equal(byId('resultName').value, 'Original');
    assert.equal(byId('editActions').style.display, 'none');
    assert.deepEqual(edited, original);

    await byId('newMeasurementBtn').click();
    await byId('measureSpeakerDistortionBtn').click();
    assert.equal(manager.currentScreen, 'speakerDistortionSetupScreen');
    restoreBorrowedControls();
    manager.showSpeakerDistortionResult({ speakerModel: createSpeakerModel(1), points: [] });
    byId('speakerDistortionResultName').value = 'New speakers';
    await byId('speakerDistortionResultSave').click();
    assert.equal(add.mock.callCount(), 1);
    assert.equal(manager.selectedMeasurementId, savedId);
    assert.equal(manager.hasUnsavedChanges, false);
    assert.equal(byId('confirmationDialog').style.display, 'none');
    assert.deepEqual(edited, original);
  });
});

test('renaming a speaker result cannot overwrite a refit or start a competing write', { timeout: 5000 }, async t => {
  t.after(clearRefitState);
  const record = { id: 'saved-measurement', name: 'Original', savedAt: 1, speakerModel: createSpeakerModel(1) };
  t.mock.property(dataStorage, 'measurements', [record]);
  t.mock.method(dataStorage, 'dispatchEvent', () => {});
  const refitStarted = Promise.withResolvers();
  const refitFinished = Promise.withResolvers();
  const renameStarted = Promise.withResolvers();
  const renameFinished = Promise.withResolvers();
  const writes = [];
  t.mock.method(dataStorage, 'putMeasurement', async candidate => {
    writes.push(candidate);
    const pending = writes.length === 1 ? [refitStarted, refitFinished] : [renameStarted, renameFinished];
    pending[0].resolve();
    await pending[1].promise;
    return true;
  });

  const elements = new Map();
  const byId = id => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, { dataset: {}, classList: { toggle() {} },
        addEventListener: (name, listener) => listeners.set(name, listener),
        change: () => listeners.get('change')() });
    }
    return elements.get(id);
  };
  const manager = new UIManager();
  manager.selectedMeasurementId = record.id;
  manager.measurementDisplay.renderMeasurementDetailRows = () => {};
  const messages = [];
  manager.showNotification = text => messages.push(text);
  manager.analysisController = { activeTab: 'details', uiManager: manager, refresh() {
    AnalysisController.prototype.showSpeakerDistortionResult.call(this, dataStorage.getMeasurementById(record.id));
  } };
  const deps = { UPPER_LIMIT_RANGE_HZ: [500, 8000], recommendLength: () => 'short',
    refitSpeakerModel: async model => model.channels };
  await withGlobals({ document: { getElementById: byId, documentElement: { lang: 'en' } } }, async () => {
    manager.initializeSpeakerDistortionResultBar();
    manager.initializeResultNameInput();
    const name = byId('speakerDistortionResultName');
    const refit = startRefit(record, 4000, { deps });
    await refitStarted.promise;
    manager.analysisController.refresh();
    assert.equal(name.disabled, true);
    name.value = 'Blocked';
    await name.change();
    byId('resultName').value = 'Wrong input';
    await byId('resultName').change();
    assert.equal(name.value, 'Original');
    assert.equal(writes.length, 1);
    assert.equal(messages.length, 1);
    refitFinished.resolve();
    assert.equal((await refit).status, 'done');

    name.value = 'Renamed';
    const rename = name.change();
    await renameStarted.promise;
    assert.equal(name.disabled, true);
    await startRefit(dataStorage.getMeasurementById(record.id), 5000, {
      deps: { ...deps, refitSpeakerModel() { assert.fail('refit during rename'); } }
    });
    renameFinished.resolve();
    await rename;
    assert.equal(name.disabled, false);
    assert.equal(writes.length, 2);
    assert.equal(dataStorage.getMeasurementById(record.id).name, 'Renamed');
    assert.equal(dataStorage.getMeasurementById(record.id).speakerModel.upperLimitHz, 4000);
  });
});

test('measurement user-facing error keys exist in every locale', () => {
  const localeNames = ['ar', 'en', 'es', 'fr', 'hi', 'ja', 'ko', 'pt', 'ru', 'zh'];
  const keys = [
    'audioUnsupported', 'audioInitFailed', 'measurementNameRequired',
    'invalidSweepRange', 'testSignalFailed', 'measurementConfigUnavailable',
    'measurementFailed', 'measurementImportFailed', 'clipboardWriteFailed',
    'correctionUpdateFailed', 'measurementDisplayFailed'
  ];
  for (const localeName of localeNames) {
    const source = readFileSync(new URL(
      `../../features/measurement/locales/${localeName}.json5`, import.meta.url
    ), 'utf8');
    const translations = JSON.parse(source.replace(/\/\/.*$/gm, ''));
    for (const key of keys) assert.equal(typeof translations[`error:${key}`], 'string');
  }
});
