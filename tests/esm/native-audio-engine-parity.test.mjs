import { isPluginHostType } from '../../js/native/plugin-host-formats.js';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  builtExecutableDirectory, executableNames, requireExecutableEnv,
} from '../../tools/audio-engine-session.mjs';
import { findParamsSchema, readParamsSchema, readPluginManifest } from '../../tools/dsp-parity/cases.mjs';
import { compareAudio, formatComparison } from '../../tools/dsp-parity/tolerance.mjs';
import { withNativeWorkletParity } from '../helpers/native-audio-engine-parity.mjs';
import { createHeadphoneEqForDesign } from '../helpers/headphone-eq.mjs';
import { buildIrAssetPayload, IR_ASSET_HEADER_BYTES, IR_ASSET_TOPOLOGY } from '../../js/ir-library/ir-asset-payload.js';

const frames = 1024;
let catalog;

function catalogSchemas() {
  catalog ??= readPluginManifest().then(plugins => Promise.all(plugins
    .filter(plugin => plugin.type !== 'SectionPlugin' && !isPluginHostType(plugin.type))
    .map(async plugin => {
      const schema = await readParamsSchema(new URL(`../../dsp/plugins/${plugin.path}/params.json`, import.meta.url));
      return { type: plugin.type, tolerance: schema.tolerance };
    })));
  return catalog;
}

function inputFor(channels, origin = 0) {
  return Float32Array.from({ length: frames * channels }, (_, index) => {
    const channel = Math.floor(index / frames);
    const frame = index % frames + origin;
    return Math.sin(frame * (0.11 + channel * 0.027)) * (0.18 + channel * 0.05);
  });
}

async function pipelineTolerance(plugins) {
  const types = new Set(plugins.filter(plugin => plugin.type !== 'SectionPlugin').map(plugin => plugin.type));
  const tolerances = await Promise.all([...types].map(async type => {
    const path = await findParamsSchema(type);
    return path ? (await readParamsSchema(path)).tolerance : undefined;
  }));
  const declared = tolerances.filter(Boolean);
  const policy = declared.some(tolerance => tolerance.policy === 'spectral') ? 'spectral' : 'per-sample';
  const comparable = declared.filter(tolerance => (tolerance.policy ?? 'per-sample') === policy);
  assert.ok(comparable.length, 'the DSP parameters must declare a parity tolerance');
  const fields = policy === 'spectral' ? ['db', 'floorDb', 'fftSize'] : ['abs', 'rel'];
  const aggregate = { policy };
  for (const field of fields) {
    const values = comparable.map(tolerance => tolerance[field]).filter(value => value !== undefined);
    if (values.length) aggregate[field] = Math.max(...values);
  }
  return aggregate;
}

function assertParity({ expected, actual }, tolerance, channels) {
  assert.ok(expected.every(Number.isFinite), 'the reference worklet must emit finite samples');
  assert.ok(actual.every(Number.isFinite), 'the native engine must emit finite samples');
  const comparison = compareAudio(expected, actual, tolerance, { channels, frames: actual.length / channels });
  assert.ok(comparison.pass, formatComparison(comparison));
}

function firReplacementCases() {
  const mono = { channels: 2, filters: 1, taps: 257, tap: 64, topology: IR_ASSET_TOPOLOGY.mono };
  const cases = ['FiveBandFIRPEQPlugin', 'GroupDelayEqPlugin', 'GroupDelayPEQPlugin', 'HeadphoneEQPlugin', 'RoomEqPlugin']
    .map(type => ({ ...mono, type }));
  for (const type of ['CrosstalkCancellationPlugin', 'SpeakerVirtualizerPlugin']) {
    cases.push({ type, channels: 2, filters: 4, taps: 65, tap: 8,
      topology: IR_ASSET_TOPOLOGY.trueStereo, parameters: { st: 100 } });
  }
  cases.push({ type: 'FIRCrossoverPlugin', channels: 4, filters: 2, taps: 257, tap: 64,
    topology: IR_ASSET_TOPOLOGY.matrix, inputs: 2, paths: [[0,0,0], [1,1,0], [0,2,1], [1,3,1]] });
  cases.push({ type: 'BassManagementPlugin', channels: 4, filters: 1, taps: 8192, tap: 4096,
    topology: IR_ASSET_TOPOLOGY.matrix, inputs: 4, paths: [[0,0,0]],
    parameters: { ph: 'Linear', tp: '8192', ro: [1,0,3], su: 4, rt: [4] } });
  return cases;
}

function firImpulse(config, gain) {
  const channels = Array.from({ length: config.filters }, (_, channel) => {
    const filter = new Float32Array(config.taps);
    filter[config.tap] = gain / (channel + 1);
    return filter;
  });
  const paths = config.paths?.map(([inputSlot, outputSlot, irChannel]) => ({ inputSlot, outputSlot, irChannel }));
  return { formatTag: 1, headBlock: 128, rateDivider: 1, footprintBytes: 16 * 1024 * 1024,
    pathCount: paths?.length ?? 0, inputCount: config.inputs ?? 0, processingChannels: config.channels,
    payload: buildIrAssetPayload({ sampleRate: 48000, topology: config.topology, channels, paths }) };
}

for (const name of Object.values(executableNames(process.platform, process.arch)).filter(Boolean)) {
  test(`${name} matches the SIMD worklet on representative pipeline routes`, async context => {
    const executable = join(builtExecutableDirectory(), name);
    if (!existsSync(executable)) {
      const message = `Native audio engine executable is missing: ${executable}. Run npm run build:audio-engine.`;
      if (process.env[requireExecutableEnv] === '1') assert.fail(message);
      context.skip(message);
      return;
    }

    await context.test('volume and parameter update', async () => {
      const channels = 2;
      const volume = { id: 1, type: 'VolumePlugin', parameters: { vl: -7.25 } };
      const plugins = [volume];
      const tolerance = await pipelineTolerance(plugins);
      await withNativeWorkletParity(executable, { plugins, channels }, async harness => {
        const input = inputFor(channels);
        const result = await harness.render(input);
        assert.notEqual(result.expected[1], input[1]);
        assertParity(result, tolerance, channels);
        await harness.update({ ...volume, parameters: { vl: -15.5 } });
        assertParity(await harness.render(inputFor(channels, frames)), tolerance, channels);
      });
    });

    await context.test('Harmonic EQ updates H2 and isolates consecutive tracks after upstream latency', async () => {
      const sampleRate = 96000, channels = 2;
      const plugins = [1, 2].map(id => ({ id, type: 'HarmonicEQPlugin', channel: null }));
      const tolerance = await pipelineTolerance(plugins);
      const latency = 9726;
      const frames = 32768;
      // The first (flat) instance delays the change of track to an exact quantum boundary.
      const tail = 2;
      const start = tail + 2 * latency;
      const input = new Float32Array(frames * channels);
      for (let i = 0; i < frames; ++i) {
        const phase = 2 * Math.PI * 281.25 * i / sampleRate;
        for (let h = 1; h <= 16; ++h) input[(h === 2 ? 0 : frames) + i] += 0.2 * Math.sin(h * phase) / h;
      }
      const render = sign => withNativeWorkletParity(executable, { plugins, sampleRate, channels }, async harness => {
        await harness.streamBoundary(frames + tail);
        const first = input.map(sample => sample * sign);
        const dry = await harness.render(first);
        assertParity(dry, tolerance, channels);
        assert.ok(dry.actual.subarray(0, 2 * latency).every(sample => Math.abs(sample) < 1e-6));
        assert.ok(dry.actual.subarray(2 * latency, frames).every((sample, i) => Math.abs(sample - first[i]) < 1e-6));
        await harness.update({ ...plugins[1], parameters: { g1: 18 } });
        const next = input.slice();
        for (const offset of [0, frames]) next.set(first.subarray(offset, offset + tail), offset);
        const result = await harness.render(next);
        assertParity(result, tolerance, channels);
        assert.ok(result.actual.subarray(start - 128, start).some(sample => Math.abs(sample) > 0.05));
        assert.ok(result.actual.subarray(start, start + 128).every((sample, i) =>
          Math.abs(sample - next[tail + i]) < 1e-6), 'the new track begins dry while the first clean window fills');
        // The left contains H2 alone. Its harmonic context comes from the right.
        const steady = result.actual.subarray(frames - 4096, frames);
        const amplitude = Math.sqrt(2 * steady.reduce((sum, sample) => sum + sample * sample, 0) / steady.length);
        const gainDb = 20 * Math.log10(amplitude / 0.1);
        assert.ok(Math.abs(gainDb - 18) < 0.1, `H2 gain after +18 dB: ${gainDb} dB`);
        return result;
      });
      const positive = await render(1), negative = await render(-1);
      for (const host of ['actual', 'expected']) {
        for (const offset of [0, frames]) {
          const second = positive[host].subarray(offset + start, offset + frames);
          assert.ok(second.every((value, i) => Math.abs(value - negative[host][offset + start + i]) < 1e-6),
            `${host} second track retained the previous analysis`);
        }
      }
    });

    await context.test('FIR banks fade to dry and exchange on the same quantum as the worklet', async group => {
      for (const config of firReplacementCases()) {
        await group.test(config.type, async () => {
          const plugins = [{ id: 1, type: config.type, parameters: { fd: config.tap, lt: '128', ...config.parameters } }];
          const tolerance = await pipelineTolerance(plugins);
          const signal = count => Float32Array.from({ length: count * config.channels }, (_, i) => 0.2 * Math.sin(i * 0.048));
          await withNativeWorkletParity(executable, { plugins, channels: config.channels }, async harness => {
            await harness.stageAsset(1, 1, firImpulse(config, 0.7));
            // Separate callbacks give the host control loop time to reserve the new filter delay.
            for (let i = 0; i < 4; ++i) await harness.render(signal(8192));
            assertParity(await harness.render(signal(1024)), tolerance, config.channels);
            await harness.stageAsset(1, 2, firImpulse(config, 0.1));
            assertParity(await harness.render(signal(16384)), tolerance, config.channels);
          });
        });
      }
    });

    await context.test('Headphone EQ recalculates correction after a measurement is removed from a restored design', async () => {
      const plugin = createHeadphoneEqForDesign();
      plugin.setParameters({ tp: 8192 });
      assert.ok(await plugin._loadText('frequency,raw,target\n20,8,1\n800,-1,0\n20000,3,2', 'Measured'));
      assert.ok(await plugin._loadText('GraphicEQ: 20 4; 800 -2; 20000 1', 'Estimated', 'measurement', 'add'));
      assert.ok(await plugin._designAndStage(plugin._designGeneration));
      const selected = plugin.getWasmAssets().get(0);

      const restored = createHeadphoneEqForDesign();
      restored.setSerializedParameters(JSON.parse(JSON.stringify(plugin.getSerializableParameters())));
      assert.equal(restored.selectedMeasurements.length, 2);
      assert.ok(await restored._designAndStage(restored._designGeneration));
      const multi = restored.getWasmAssets().get(0);
      assert.deepEqual(multi.payload, selected.payload);
      restored._removeMeasurement(restored.selectedMeasurements[0].key);
      assert.ok(await restored._designAndStage(restored._designGeneration));
      const single = restored.getWasmAssets().get(0);
      assert.notDeepEqual(single.payload, multi.payload);

      const channels = 2;
      const plugins = [{ id: 1, type: 'HeadphoneEQPlugin', parameters: restored.getParameters() }];
      const tolerance = await pipelineTolerance(plugins);
      await withNativeWorkletParity(executable, { plugins, channels }, async harness => {
        const blockFrames = 16384;
        const signal = Float32Array.from({ length: blockFrames * channels }, (_, i) => 0.2 * Math.sin(i * 0.048));
        const silence = new Float32Array(signal.length);
        const impulse = silence.slice();
        impulse[0] = impulse[blockFrames] = 1;
        for (const asset of [multi, single]) {
          await harness.stageAsset(1, asset.operationRevision, asset);
          if (asset === multi) {
            // Let both hosts reserve the initial delay before comparing bank exchanges.
            for (let i = 0; i < 4; i++) await harness.render(silence);
          }
          assertParity(await harness.render(signal), tolerance, channels);
          await harness.render(silence);
          const result = await harness.render(impulse);
          assertParity(result, tolerance, channels);
          // Check that both engines actually applied this bank. Agreement on dry output
          // or on a previous bank would otherwise also pass the native/worklet comparison.
          const expected = new Float32Array(signal.length);
          const fir = new Float32Array(asset.payload, IR_ASSET_HEADER_BYTES);
          for (let channel = 0; channel < channels; channel++) {
            expected.set(fir, channel * blockFrames + asset.headBlock);
          }
          assertParity({ expected, actual: result.expected }, tolerance, channels);
        }
      });
    });

    await context.test('buses, multichannel selection, disabled stages and section gates', async () => {
      const channels = 4;
      const plugins = [
        { id: 1, type: 'PolarityInversionPlugin', outputBus: 1 },
        { id: 2, type: 'PolarityInversionPlugin', inputBus: 1, channel: '34' },
        { id: 3, type: 'MutePlugin', channel: 'R', enabled: false },
        { id: 4, type: 'SectionPlugin', enabled: false },
        { id: 5, type: 'MutePlugin', channel: 'L' },
        { id: 6, type: 'SectionPlugin', enabled: true },
        { id: 7, type: 'VolumePlugin', channel: '3', parameters: { vl: -4 } },
      ];
      const tolerance = await pipelineTolerance(plugins);
      await withNativeWorkletParity(executable, { plugins, channels }, async harness => {
        assertParity(await harness.render(inputFor(channels)), tolerance, channels);
      });
    });

    await context.test('master bypass', async () => {
      const channels = 2;
      const plugins = [{ id: 1, type: 'MutePlugin' }];
      const tolerance = await pipelineTolerance(plugins);
      await withNativeWorkletParity(executable, { plugins, channels, masterBypass: true }, async harness => {
        assertParity(await harness.render(inputFor(channels)), tolerance, channels);
      });
    });

    await context.test('lookahead compensation at a bus merge and final output delay', async () => {
      const channels = 2;
      const plugins = [
        { id: 1, type: 'VolumePlugin', outputBus: 1, parameters: { vl: -4 } },
        { id: 2, type: 'BrickwallLimiterPlugin', inputBus: 1, parameters: { la: 3 } },
      ];
      const tolerance = await pipelineTolerance(plugins);
      await withNativeWorkletParity(executable, { plugins, channels, outputDelay: 64 }, async harness => {
        assertParity(await harness.render(inputFor(channels)), tolerance, channels);
      });
    });

    await context.test('default parameters for the built-in DSP catalog', async group => {
      const channels = 2;
      const input = inputFor(channels);
      for (const { type, tolerance } of await catalogSchemas()) {
        await group.test(type, async () => {
          await withNativeWorkletParity(executable, { plugins: [{ id: 1, type }], channels }, async harness => {
            assertParity(await harness.render(input), tolerance, channels);
          });
        });
      }
    });
  });
}
