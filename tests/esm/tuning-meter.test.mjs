import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../plugins/analyzer/tuning_meter.js', import.meta.url), 'utf8');

class PluginBase {
  constructor(name, description) {
    Object.assign(this, { name, description, enabled: true, _sectionEnabled: true, _messageHandlerWorkletNode: null });
  }
  registerProcessor(processor) { this.processor = processor; }
  updateParameters() { this.updateCount = (this.updateCount || 0) + 1; }
  cleanup() { this.cleanedUp = true; }
  parseFiniteNumber(value, minimum, maximum, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return number < minimum ? minimum : (number > maximum ? maximum : number);
  }
}

function loadPlugin(dspTelemetryHub = null) {
  const context = vm.createContext({
    PluginBase, window: { dspTelemetryHub, ThemePalette: { get: name => `theme-${name}` } }
  });
  vm.runInContext(source, context, { filename: 'tuning_meter.js' });
  return new context.window.TuningMeterPlugin();
}

function telemetryFrame({ frameType = 39, formatVersion = 1, frameIndex = 1, generation = 1, a4Hz = 442,
  cents = 7.85, confidence = 0.9, flags = 1, bins = 100, peakBin = 8, peakLevel = 1 } = {}) {
  const payload = new DataView(new ArrayBuffer(436));
  payload.setFloat32(0, 48000, true);
  payload.setFloat32(4, 1, true);
  payload.setFloat32(8, 0.085, true);
  payload.setUint32(12, frameIndex, true);
  payload.setUint32(16, generation, true);
  payload.setFloat32(20, a4Hz, true);
  payload.setFloat32(24, cents, true);
  payload.setFloat32(28, confidence, true);
  payload.setUint16(32, flags, true);
  payload.setUint16(34, bins, true);
  payload.setFloat32(36 + 4 * peakBin, peakLevel, true);
  return { frameType, formatVersion, payload };
}

function recordingCanvas(texts) {
  const context = new Proxy({ measureText: text => ({ width: text.length * 10 }) }, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === 'fillText') return text => texts.push(text);
      if (/Gradient$/.test(key)) return () => ({ addColorStop() {} });
      return () => {};
    }
  });
  return { width: 1024, height: 480, clientWidth: 1024, clientHeight: 480, getContext: () => context, setAttribute() {} };
}

test('Tuning Meter keeps its parameters inside their ranges', () => {
  const plugin = loadPlugin();
  assert.equal(plugin.processor, 'return data;');
  assert.equal(plugin.constructor.executionCapabilities.requiresWasm, true);
  assert.deepEqual({ ...plugin.getParameters() }, { type: 'TuningMeterPlugin', enabled: true, rf: 440, av: 10 });
  plugin.setParameters({ rf: 1000, av: 0 });
  assert.deepEqual([plugin.rf, plugin.av], [480, 2]);
  plugin.setParameters({ rf: 'invalid', av: 999 });
  assert.deepEqual([plugin.rf, plugin.av], [480, 60]);
  plugin.reset();
  assert.deepEqual([plugin.rf, plugin.av], [440, 10]);
});

test('Tuning Meter rejects malformed telemetry and late frames', () => {
  const plugin = loadPlugin();
  for (const invalid of [{ frameType: 26 }, { formatVersion: 2 }, { generation: 0 }, { flags: 2 }, { bins: 99 },
    { confidence: 1.1 }, { a4Hz: 0 }, { a4Hz: NaN }, { cents: Infinity }, { peakLevel: 1.5 }]) {
    assert.equal(plugin.parseTelemetryFrame(telemetryFrame(invalid)), null, JSON.stringify(invalid));
  }
  plugin.handleTelemetry(telemetryFrame({ frameIndex: 5 }), 'a');
  plugin.handleTelemetry(telemetryFrame({ frameIndex: 4, a4Hz: 430 }), 'a');
  assert.equal(plugin.snapshot.a4Hz, 442);
  plugin.handleTelemetry(telemetryFrame({ frameIndex: 0, generation: 2, a4Hz: 430 }), 'a');
  assert.equal(plugin.snapshot.a4Hz, 430);
  // A restarted Visualizer source counts from zero again on the same port and generation.
  const visualizerFrame = (source, options) => ({ ...telemetryFrame(options), source });
  const [before, after] = [{}, {}];
  plugin.handleTelemetry(visualizerFrame(before, { frameIndex: 3000 }), 'a');
  plugin.handleTelemetry(visualizerFrame(after, { frameIndex: 5, a4Hz: 430 }), 'a');
  assert.equal(plugin.snapshot.a4Hz, 430);
  plugin.handleTelemetry(visualizerFrame(after, { frameIndex: 4 }), 'a');
  assert.equal(plugin.snapshot.a4Hz, 430);
  plugin.enabled = false;
  plugin.handleTelemetry(telemetryFrame({ frameIndex: 6, generation: 2 }), 'a');
  assert.equal(plugin.snapshot.a4Hz, 430);
});

test('Tuning Meter subscribes once per instance and releases the subscription', () => {
  const subscriptions = [];
  let released = 0;
  const plugin = loadPlugin({ subscribe(...args) { subscriptions.push(args); return () => { released++; }; } });
  plugin.id = 12;
  plugin.getParameters();
  plugin.getParameters();
  assert.deepEqual(subscriptions.map(([tap, type]) => [tap, type]), [[12, 39]]);
  plugin.cleanup();
  assert.equal(released, 1);
  assert.equal(plugin.cleanedUp, true);
});

test('Tuning Meter draws the reading and its axis titles', () => {
  const plugin = loadPlugin(), texts = [];
  plugin.initializeDisplayCanvas(recordingCanvas(texts));
  plugin.drawGraph();
  const idle = texts.join('|');
  assert.match(idle, /A4 Frequency \(Hz\)/);
  assert.match(idle, /Level \(%\)/);
  assert.match(idle, /---/);
  texts.length = 0;
  plugin.handleTelemetry(telemetryFrame(), 'a');
  plugin.drawGraph();
  const reading = texts.join('|');
  assert.match(reading, /442\.0/);
  assert.match(reading, /\+7\.8/);
  assert.doesNotMatch(reading, /---/);
  texts.length = 0;
  plugin.handleTelemetry(telemetryFrame({ frameIndex: 2, a4Hz: 440, cents: -0.01 }), 'a');
  plugin.drawGraph();
  assert.match(texts.join('|'), /\+0\.0 cents/);
});
