import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { generateStimulus } from '../../../../tools/dsp-parity/stimuli.mjs';

import {
  AssetError,
  AutoFilter,
  BitCrusher,
  BrickwallLimiter,
  Chorus,
  Compressor,
  EFFECT_CATALOG,
  EFFECT_METADATA,
  EFFECT_TYPES,
  F0Saturation,
  HarmonicEQ,
  IRReverb,
  LevelMeter,
  LoPassFilter,
  Matrix,
  ModeSwap,
  Oscilloscope,
  PitchMeter,
  Phaser,
  RhythmAnalyzer,
  Spectrogram,
  NoteSpectrogram,
  SpectrumAnalyzer,
  StereoMeter,
  StateError,
  StereoBlend,
  TuningMeter,
  ValidationError,
  Volume,
  createChain,
  encodeEta1,
  EffectError,
  EffeTuneRuntimeError,
  FrequencyShifter,
  isBundleDocument
} from '../dist/index.js';
import { loadDspArtifact } from '../dist/artifacts.js';
import { DENORMAL_NOISE_AMPLITUDE } from '../dist/denormal-noise.js';
import {
  _EFFECT_IMPLEMENTATION,
  createEffect
} from '../dist/generated-effects.js';
import { normalizeChainDocument, packEffect } from '../dist/semantics.js';

test('Mode Swap executes on a stereo pair and reports its latency', async () => {
  const chain = await createChain([
    new ModeSwap({ channel: '34' })
  ], { variant: 'simd' });
  const singleChannel = await createChain([new ModeSwap({ channel: 'left' })], { variant: 'simd' });
  try {
    await assert.rejects(chain.stream({ sampleRate: 50000, channels: 4 }), ValidationError);
    await assert.rejects(singleChannel.stream({ sampleRate: 48000, channels: 2 }), ValidationError);
    for (const [sampleRate, latency] of [
      [44100, 11264], [48000, 11264], [88200, 22654], [96000, 22654],
      [176400, 45434], [192000, 45434], [352800, 90994], [384000, 90994]
    ]) {
      const stream = await chain.stream({ sampleRate, channels: 4 });
      try {
        assert.equal(stream.latencySamples, latency);
        const input = Array.from({ length: 4 }, (_, index) => {
          const channel = new Float32Array(stream.latencySamples + 64);
          channel[0] = (index + 1) / 16;
          return channel;
        });
        const output = await stream.process(input);
        for (const [index, channel] of output.entries()) {
          assert.ok(channel.subarray(0, stream.latencySamples).every(sample => Math.abs(sample) < 1e-6));
          assert.ok(Math.abs(channel[stream.latencySamples] - input[index][0]) < 1e-6);
        }
      } finally {
        stream.close();
      }
    }
  } finally {
    chain.close();
    singleChannel.close();
  }
});

test('Harmonic EQ validates processing rates and channel pairs and aligns delayed audio', async () => {
  const pair = await createChain([new HarmonicEQ({ channel: '34' })], { variant: 'simd' });
  const all = await createChain([new HarmonicEQ()], { variant: 'simd' });
  const single = await createChain([new HarmonicEQ({ channel: 'left' })], { variant: 'simd' });
  try {
    await assert.rejects(pair.stream({ sampleRate: 50000, channels: 4 }), ValidationError);
    await assert.rejects(all.stream({ sampleRate: 48000, channels: 4 }), ValidationError);
    await assert.rejects(single.stream({ sampleRate: 48000, channels: 2 }), ValidationError);
    for (const [sampleRate, latency] of [
      [44100, 4800], [48000, 4800], [88200, 9726], [96000, 9726],
      [176400, 19578], [192000, 19578], [352800, 39282], [384000, 39282]
    ]) {
      const stream = await pair.stream({ sampleRate, channels: 4 });
      try {
        assert.equal(stream.latencySamples, latency);
        if (sampleRate === 96000) {
          const input = Array.from({ length: 4 }, (_, index) => {
            const signal = new Float32Array(latency + 64);
            signal[0] = (index + 1) / 16;
            return signal;
          });
          const output = await stream.process(input);
          for (const [index, signal] of output.entries()) {
            assert.ok(signal.subarray(0, latency).every(sample => Math.abs(sample) < 1e-6));
            assert.ok(Math.abs(signal[latency] - input[index][0]) < 1e-6);
          }
        }
      } finally {
        stream.close();
      }
    }
    for (const channels of [1, 2]) {
      const stream = await all.stream({ sampleRate: 48000, channels });
      assert.equal(stream.latencySamples, 4800);
      stream.close();
    }
  } finally {
    pair.close();
    all.close();
    single.close();
  }
});

test('F0 Saturation validates channel pairs and rates and preserves input at zero mix', async () => {
  const pair = await createChain([new F0Saturation({ channel: '34', bias: 0.3, mix: 0 })], { variant: 'simd' });
  const all = await createChain([new F0Saturation({ mix: 0 })], { variant: 'simd' });
  const single = await createChain([new F0Saturation({ channel: 'left' })], { variant: 'simd' });
  try {
    await assert.rejects(pair.stream({ sampleRate: 50000, channels: 4 }), ValidationError);
    await assert.rejects(all.stream({ sampleRate: 48000, channels: 4 }), ValidationError);
    await assert.rejects(single.stream({ sampleRate: 48000, channels: 2 }), ValidationError);
    for (const [sampleRate, latency] of [
      [44100, 9925], [48000, 10526], [88200, 19976], [96000, 21178],
      [176400, 40078], [192000, 42482], [352800, 80282], [384000, 85090]
    ]) {
      const stream = await pair.stream({ sampleRate, channels: 4 });
      try {
        assert.equal(stream.latencySamples, latency);
        if (sampleRate === 96000) {
          const input = Array.from({ length: 4 }, (_, index) => {
            const signal = new Float32Array(latency + 64);
            signal[0] = (index + 1) / 16;
            return signal;
          });
          const output = await stream.process(input);
          for (const [index, signal] of output.entries()) {
            assert.ok(signal.subarray(0, latency).every(sample => Math.abs(sample) < 1e-6));
            assert.ok(Math.abs(signal[latency] - input[index][0]) < 1e-6);
          }
        }
      } finally {
        stream.close();
      }
    }
    for (const channels of [1, 2]) {
      const stream = await all.stream({ sampleRate: 48000, channels });
      try {
        assert.equal(stream.latencySamples, 10526);
      } finally {
        stream.close();
      }
    }
  } finally {
    pair.close();
    all.close();
    single.close();
  }
});

function constantAudio(channels, frames, value = 1) {
  return Array.from({ length: channels }, () => new Float32Array(frames).fill(value));
}

test('sixteen-channel single and pair selections reach only their intended channels', async () => {
  const selections = [
    ...Array.from({ length: 8 }, (_, index) => [String(index + 9), index + 8, 1]),
    ['910', 8, 2], ['1112', 10, 2], ['1314', 12, 2], ['1516', 14, 2]
  ];
  for (const [channel, start, count] of selections) {
    const chain = await createChain([new Volume({ volume: -6, channel })], { variant: 'baseline' });
    try {
      const output = await chain.process(constantAudio(16, 8), { sampleRate: 48000 });
      for (let index = 0; index < 16; index++) {
        const expected = index >= start && index < start + count ? Math.pow(10, -6 / 20) : 1;
        assert.ok(Math.abs(output[index][0] - expected) < 1e-6, `${channel}: output ${index + 1}`);
      }
    } finally {
      chain.close();
    }
  }
});

function assertDenormalProtectedAudio(actual, expected, frameOrigin = 0) {
  assert.equal(actual.length, expected.length);
  for (let channel = 0; channel < expected.length; channel++) {
    assert.equal(actual[channel].length, expected[channel].length);
    for (let frame = 0; frame < expected[channel].length; frame++) {
      const noise = ((frameOrigin + frame) & 1) === 0
        ? DENORMAL_NOISE_AMPLITUDE
        : -DENORMAL_NOISE_AMPLITUDE;
      assert.equal(actual[channel][frame], Math.fround(expected[channel][frame] + noise));
    }
  }
}

function planarChannels(data, channels, frames) {
  return Array.from({ length: channels }, (_, channel) =>
    data.slice(channel * frames, (channel + 1) * frames)
  );
}

function decodeFloat32Le(buffer) {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return Float32Array.from(
    { length: buffer.byteLength / Float32Array.BYTES_PER_ELEMENT },
    (_, index) => view.getFloat32(index * Float32Array.BYTES_PER_ELEMENT, true)
  );
}

async function renderVolumeEventGolden(variant) {
  const metadataUrl = new URL(
    '../../../plugins/basics/volume/golden/case-016.json',
    import.meta.url
  );
  const metadata = JSON.parse(await readFile(metadataUrl, 'utf8'));
  const expected = decodeFloat32Le(
    await readFile(new URL(metadata.binary, metadataUrl))
  );
  const stimulus = generateStimulus({
    id: metadata.stimulus,
    sampleRate: metadata.sampleRate,
    frames: metadata.frameCount,
    channels: metadata.channels,
    caseIndex: metadata.caseIndex
  });
  const chain = await createChain([
    new Volume({ id: 'gain', volume: metadata.params.vl })
  ], { variant });
  const stream = await chain.stream({
    sampleRate: metadata.sampleRate,
    channels: metadata.channels,
    blockSize: metadata.blockSize,
    seed: Number(BigInt(metadata.seed))
  });
  try {
    const output = await stream.process(
      planarChannels(stimulus, metadata.channels, metadata.frameCount),
      {
        events: metadata.events.map(event => ({
          frame: event.frame,
          effectId: 'gain',
          parameters: { volume: event.params.vl }
        }))
      }
    );
    const expectedChannels = planarChannels(
      expected,
      metadata.channels,
      metadata.frameCount
    );
    for (let channel = 0; channel < metadata.channels; channel++) {
      for (let frame = 0; frame < metadata.frameCount; frame++) {
        assert.ok(
          Math.abs(output[channel][frame] - expectedChannels[channel][frame]) <=
            metadata.tolerance.abs,
          `${variant} channel ${channel} frame ${frame}`
        );
      }
    }
  } finally {
    stream.close();
    chain.close();
  }
}

test('generated effects import and the public catalog stays semantic', async () => {
  const generated = await import('../dist/generated-effects.js');
  const compressor = new generated.Compressor({ threshold: -18 });
  assert.equal(compressor.type, 'Compressor');
  assert.equal(compressor.parameters.threshold, -18);
  const bassExtender = new generated.BassExtender({ amount: 100, outputGain: -6 });
  assert.deepEqual(bassExtender.parameters, { amount: 100, outputGain: -6 });
  assert.equal(EFFECT_TYPES.length, EFFECT_CATALOG.effects.length);
  assert.ok(EFFECT_TYPES.includes('BassExtender'));
  assert.deepEqual(EFFECT_CATALOG.channels, [
    'all', 'stereo', 'left', 'right',
    '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16',
    '34', '56', '78', '910', '1112', '1314', '1516'
  ]);
  assert.ok(EFFECT_METADATA.effects.every(effect => !Object.hasOwn(effect, 'implementation')));
  const entry = await import('../dist/index.js');
  assert.equal(Object.hasOwn(entry, '_EFFECT_IMPLEMENTATION'), false);
  assert.equal(typeof isBundleDocument, 'function');
  assert.equal(isBundleDocument({ version: 1, chain: {}, assets: [] }), true);
});

test('dependent cross-field rules match across constructors, JSON, and partial event order', async t => {
  const source = [
    Float32Array.from({ length: 512 }, (_, index) => Math.sin(index * 0.071) * 0.4),
    Float32Array.from({ length: 512 }, (_, index) => Math.cos(index * 0.053) * 0.3)
  ];
  const cases = [
    {
      type: 'NoteSpectrogram',
      EffectClass: NoteSpectrogram,
      supplied: { minimumMidi: 91, maximumMidi: 28 },
      canonical: { minimumMidi: 28, maximumMidi: 91 },
      updates: { minimumMidi: 21, maximumMidi: 108 },
      canonicalize(parameters) {
        const values = { ...parameters };
        if (values.minimumMidi > values.maximumMidi) {
          [values.minimumMidi, values.maximumMidi] =
            [values.maximumMidi, values.minimumMidi];
        }
        return values;
      }
    },
    {
      type: 'PitchMeter',
      EffectClass: PitchMeter,
      supplied: { minimumMidi: 91, maximumMidi: 28 },
      canonical: { minimumMidi: 28, maximumMidi: 91 },
      updates: { minimumMidi: 21, maximumMidi: 108 },
      canonicalize(parameters) {
        const values = { ...parameters };
        if (values.minimumMidi > values.maximumMidi) {
          [values.minimumMidi, values.maximumMidi] =
            [values.maximumMidi, values.minimumMidi];
        }
        return values;
      }
    },
    {
      type: 'RhythmAnalyzer',
      EffectClass: RhythmAnalyzer,
      supplied: { minimumBpm: 180, maximumBpm: 90 },
      canonical: { minimumBpm: 180, maximumBpm: 225 },
      updates: { minimumBpm: 60, maximumBpm: 180 },
      canonicalize(parameters) {
        const values = { ...parameters };
        if (values.maximumBpm < values.minimumBpm * 1.25) {
          values.maximumBpm = values.minimumBpm * 1.25;
        }
        return values;
      }
    },
    {
      type: 'AutoFilter',
      EffectClass: AutoFilter,
      supplied: { minimumFrequency: 8000, maximumFrequency: 200 },
      canonical: { minimumFrequency: 200, maximumFrequency: 8000 },
      updates: { minimumFrequency: 100, maximumFrequency: 9000 },
      canonicalize(parameters) {
        const values = { ...parameters };
        if (values.minimumFrequency > values.maximumFrequency) {
          [values.minimumFrequency, values.maximumFrequency] =
            [values.maximumFrequency, values.minimumFrequency];
        }
        return values;
      }
    },
    {
      type: 'Chorus',
      EffectClass: Chorus,
      supplied: { delay: 0.5, depth: 20 },
      canonical: { delay: 0.5, depth: 0.5 },
      updates: { delay: 10, depth: 0.25 },
      canonicalize(parameters) {
        return {
          ...parameters,
          depth: parameters.depth > parameters.delay
            ? parameters.delay
            : parameters.depth
        };
      }
    },
    {
      type: 'FrequencyShifter',
      EffectClass: FrequencyShifter,
      supplied: { minimumShift: 900, maximumShift: 20 },
      canonical: { minimumShift: 20, maximumShift: 900 },
      updates: { minimumShift: 10, maximumShift: 1000 },
      canonicalize(parameters) {
        const values = { ...parameters };
        if (values.minimumShift > values.maximumShift) {
          [values.minimumShift, values.maximumShift] =
            [values.maximumShift, values.minimumShift];
        }
        return values;
      }
    }
  ];
  for (const testCase of cases) {
    await t.test(`${testCase.type} cross-field matrix`, async () => {
      const id = `${testCase.type}-cross-field`;
      const named = await createChain([
        new testCase.EffectClass({ id, ...testCase.supplied })
      ], { variant: 'baseline' });
      const serialized = await createChain(JSON.stringify({
        version: 1,
        chain: [{ id, type: testCase.type, parameters: testCase.supplied }]
      }), { variant: 'baseline' });
      const canonical = await createChain({
        version: 1,
        chain: [{ id, type: testCase.type, parameters: testCase.canonical }]
      }, { variant: 'baseline' });
      try {
        assert.deepEqual(named.preset, serialized.preset);
        for (const [name, value] of Object.entries(testCase.supplied)) {
          assert.equal(named.effects[0].parameters[name], value);
        }
        const expected = await canonical.process(source, {
          sampleRate: 48000,
          blockSize: 64
        });
        assert.deepEqual(
          await named.process(source, { sampleRate: 48000, blockSize: 64 }),
          expected
        );
        assert.deepEqual(
          await serialized.process(source, { sampleRate: 48000, blockSize: 64 }),
          expected
        );

        const entries = Object.entries(testCase.supplied);
        for (const ordered of [entries, [...entries].reverse()]) {
          const eventChain = await createChain([
            new testCase.EffectClass({ id })
          ], { variant: 'baseline' });
          const stream = await eventChain.stream({
            sampleRate: 48000,
            channels: 2,
            blockSize: 64
          });
          try {
            const actual = await stream.process(source, {
              events: ordered.map(([name, value]) => ({
                frame: 0,
                effectId: id,
                parameters: { [name]: value }
              }))
            });
            assert.deepEqual(actual, expected);
            assert.deepEqual(stream.preset, canonical.preset);
            assert.deepEqual(stream.effects, canonical.effects);
          } finally {
            stream.close();
            eventChain.close();
          }
        }

        for (const surface of ['setParam', 'event']) {
          for (const names of [Object.keys(testCase.updates), Object.keys(testCase.updates).reverse()]) {
            const candidateChain = await createChain(JSON.stringify({
              version: 1,
              chain: [{ id, type: testCase.type, parameters: testCase.supplied }]
            }), { variant: 'baseline' });
            const referenceChain = await createChain({
              version: 1,
              chain: [{ id, type: testCase.type, parameters: testCase.canonical }]
            }, { variant: 'baseline' });
            const candidateStream = await candidateChain.stream({
              sampleRate: 48000,
              channels: 2,
              blockSize: 64
            });
            const referenceStream = await referenceChain.stream({
              sampleRate: 48000,
              channels: 2,
              blockSize: 64
            });
            try {
              let effective = { ...testCase.canonical };
              const raw = { ...testCase.supplied };
              let verifiedRoundTrip = false;
              const steps = [
                [names[0], testCase.supplied[names[0]]],
                [names[1], testCase.supplied[names[1]]],
                [names[0], testCase.updates[names[0]]],
                [names[1], testCase.updates[names[1]]]
              ];
              for (const [name, value] of steps) {
                raw[name] = value;
                effective = testCase.canonicalize({ ...effective, [name]: value });
                const referenceOutput = await referenceStream.process(source, {
                  events: [{ frame: 0, effectId: id, parameters: effective }]
                });
                let candidateOutput;
                if (surface === 'setParam') {
                  candidateStream.setParam(id, name, value);
                  candidateOutput = await candidateStream.process(source);
                } else {
                  candidateOutput = await candidateStream.process(source, {
                    events: [{ frame: 0, effectId: id, parameters: { [name]: value } }]
                  });
                }
                assert.deepEqual(candidateOutput, referenceOutput);
                assert.deepEqual(candidateStream.preset, referenceStream.preset);
                assert.deepEqual(candidateStream.effects, referenceStream.effects);
                for (const parameterName of Object.keys(testCase.supplied)) {
                  assert.equal(
                    candidateStream.effects[0].parameters[parameterName],
                    effective[parameterName]
                  );
                }

                const rawDiffersFromEffective = Object.keys(testCase.supplied)
                  .some(parameterName => raw[parameterName] !== effective[parameterName]);
                if (!verifiedRoundTrip && rawDiffersFromEffective) {
                  const exposedPreset = candidateStream.preset;
                  exposedPreset.chain[0].enabled = false;
                  assert.equal(candidateStream.preset.chain[0].enabled, true);

                  const snapshot = candidateStream.preset;
                  const restoredChain = await createChain(snapshot, { variant: 'baseline' });
                  const expectedStateChain = await createChain(referenceStream.preset, {
                    variant: 'baseline'
                  });
                  const restoredStream = await restoredChain.stream({
                    sampleRate: 48000,
                    channels: 2,
                    blockSize: 64
                  });
                  try {
                    assert.deepEqual(restoredChain.preset, snapshot);
                    assert.deepEqual(restoredChain.effects, snapshot.chain);
                    assert.deepEqual(restoredStream.preset, snapshot);
                    assert.deepEqual(restoredStream.effects, snapshot.chain);
                    assert.deepEqual(
                      await restoredStream.process(source),
                      await expectedStateChain.process(source, {
                        sampleRate: 48000,
                        blockSize: 64
                      })
                    );
                  } finally {
                    restoredStream.close();
                    restoredChain.close();
                    expectedStateChain.close();
                  }
                  verifiedRoundTrip = true;
                }
              }
              assert.equal(verifiedRoundTrip, true);
            } finally {
              candidateStream.close();
              referenceStream.close();
              candidateChain.close();
              referenceChain.close();
            }
          }
        }
      } finally {
        named.close();
        serialized.close();
        canonical.close();
      }
    });
  }
});

test('multiband streams retain ordered crossovers across partial updates', async t => {
  const source = [
    Float32Array.from({ length: 512 }, (_, index) => Math.sin(index * 0.071) * 0.4),
    Float32Array.from({ length: 512 }, (_, index) => Math.cos(index * 0.053) * 0.3)
  ];
  for (const type of ['MultibandCompressor', 'MultibandExpander', 'MultibandBalance',
    'MultibandTransient', 'MultibandSaturation']) {
    await t.test(type, async () => {
      const fiveBand = ['MultibandCompressor', 'MultibandExpander', 'MultibandBalance'].includes(type);
      const high = fiveBand ? 400 : 1000;
      const low = fiveBand ? 100 : 200;
      const supplied = {
        frequency1: high, frequency2: low,
        ...(fiveBand ? { frequency3: 1500, frequency4: 1000 } : {})
      };
      const initial = {
        ...supplied, frequency2: high,
        ...(fiveBand ? { frequency4: 1500 } : {})
      };
      for (const surface of ['setParam', 'event']) {
        const chain = await createChain([createEffect(type, { id: 'mb', ...supplied })],
          { variant: 'baseline' });
        const reference = await createChain([createEffect(type, { id: 'mb', ...initial })],
          { variant: 'baseline' });
        const stream = await chain.stream({ sampleRate: 48000, channels: 2, blockSize: 64 });
        const expected = await reference.stream({ sampleRate: 48000, channels: 2, blockSize: 64 });
        try {
          assert.deepEqual(await stream.process(source), await expected.process(source));
          let effective = { ...initial };
          const steps = [
            ['frequency2', fiveBand ? 1200 : 4000],
            ['frequency2', low],
            ['frequency1', 20],
            ['frequency2', fiveBand ? 800 : 3000],
            ...(fiveBand ? [['frequency3', 500], ['frequency2', 100]] : [])
          ];
          for (const [name, value] of steps) {
            effective[name] = value;
            for (let index = 2; index <= (fiveBand ? 4 : 2); index++) {
              effective[`frequency${index}`] = Math.max(
                effective[`frequency${index}`], effective[`frequency${index - 1}`]
              );
            }
            const referenceOutput = await expected.process(source, {
              events: [{ frame: 0, effectId: 'mb', parameters: effective }]
            });
            if (surface === 'setParam') stream.setParam('mb', name, value);
            const actual = await stream.process(source, surface === 'event' ? {
              events: [{ frame: 0, effectId: 'mb', parameters: { [name]: value } }]
            } : {});
            assert.deepEqual(actual, referenceOutput, `${surface}: ${name}=${value}`);
            assert.deepEqual(stream.effects, expected.effects);
          }
          stream.reset();
          expected.reset();
          assert.deepEqual(stream.effects, expected.effects);
        } finally {
          stream.close();
          expected.close();
          chain.close();
          reference.close();
        }
      }
    });
  }
});

test('Phaser stage choices are preserved and odd values are rejected across public surfaces', async () => {
  const stagesDefinition = EFFECT_METADATA.effects
    .find(effect => effect.type === 'Phaser').parameters
    .find(parameter => parameter.name === 'stages');
  const allowedStages = [2, 4, 6, 8, 10, 12];
  assert.deepEqual(stagesDefinition.values, allowedStages);

  for (const stages of allowedStages) {
    const fromConstructor = normalizeChainDocument([new Phaser({ stages })]).chain[0];
    assert.equal(fromConstructor.parameters.stages, stages);
    const fromJson = normalizeChainDocument({
      version: 1,
      chain: [{ type: 'Phaser', parameters: { stages } }]
    }).chain[0];
    assert.equal(fromJson.parameters.stages, stages);
  }

  for (const stages of [3, 5, 7, 9, 11]) {
    assert.throws(
      () => normalizeChainDocument([new Phaser({ stages })]),
      ValidationError
    );
    assert.throws(
      () => normalizeChainDocument({
        version: 1,
        chain: [{ type: 'Phaser', parameters: { stages } }]
      }),
      ValidationError
    );
    await assert.rejects(createChain([new Phaser({ stages })]), ValidationError);
  }

  const chain = await createChain([
    new Phaser({ id: 'phaser', stages: 6 })
  ], { variant: 'baseline' });
  const stream = await chain.stream({ sampleRate: 48000, channels: 1, blockSize: 8 });
  try {
    await assert.rejects(
      stream.process(constantAudio(1, 8, 0.25), {
        events: [{ frame: 0, effectId: 'phaser', parameters: { stages: 7 } }]
      }),
      ValidationError
    );
    assert.equal(stream.effects[0].parameters.stages, 6);
    await stream.process(constantAudio(1, 8, 0.25), {
      events: [{ frame: 0, effectId: 'phaser', parameters: { stages: 12 } }]
    });
    assert.equal(stream.effects[0].parameters.stages, 12);
  } finally {
    stream.close();
    chain.close();
  }
});

test('Note Spectrogram keeps app display options private and disabled', () => {
  const effect = new NoteSpectrogram({ timbreEnabled: true, chordKeyEnabled: true });
  const normalized = normalizeChainDocument([effect]).chain[0];
  assert.deepEqual([...packEffect(normalized).values], [28, 91, 1, 1, 0, 0]);
  for (const name of ['pitchDisplay', 'highPrecision']) {
    assert.equal(Object.hasOwn(normalized.parameters, name), false);
    const invalid = new NoteSpectrogram({ [name]: true });
    assert.throws(() => normalizeChainDocument([invalid]), ValidationError);
  }
});

test('all generated effects normalize and pack against their private layouts', () => {
  const assetTypes = new Set([
    'CrosstalkCancellation',
    'FIRCrossover',
    'FiveBandFIRPEQ',
    'GroupDelayEQ',
    'GroupDelayPEQ',
    'HeadphoneEQ',
    'IRReverb',
    'RoomEQ'
  ]);
  for (const type of EFFECT_TYPES) {
    const options = assetTypes.has(type)
      ? { assets: { impulseResponse: 'ir' } }
      : type === 'SoundFontPlayer' ? { assets: { soundFont: 'bank' } } : {};
    const effect = createEffect(type, options);
    const normalized = normalizeChainDocument([effect]).chain[0];
    const packed = packEffect(normalized);
    assert.equal(packed.values.length, _EFFECT_IMPLEMENTATION[type].floatCount, type);
    assert.equal(packed.hash, _EFFECT_IMPLEMENTATION[type].layoutHash, type);
  }
});

test('Matrix routes require complete route grammar before native packing', async () => {
  const fixture = JSON.parse(await readFile(
    new URL('../../common/matrix-routes-v1.fixture.json', import.meta.url),
    'utf8'
  )).routeStrings;
  const definition = EFFECT_METADATA.effects
    .find(entry => entry.type === 'Matrix').parameters[0];
  assert.equal(definition.name, 'matrixRoutes');
  assert.equal(definition.pattern, fixture.pattern);
  for (const matrixRoutes of fixture.valid) {
    const normalized = normalizeChainDocument([
      new Matrix({ matrixRoutes })
    ]).chain[0];
    assert.equal(normalized.parameters.matrixRoutes, matrixRoutes);
  }
  const expectedMessage =
    "Matrix.matrixRoutes has an invalid format; expected a string matching " +
    "^(?:p?[0-9a-f][0-9a-f])*$ (for example '0011').";
  for (const matrixRoutes of fixture.invalid) {
    const matrix = new Matrix({ matrixRoutes });
    assert.throws(
      () => normalizeChainDocument([matrix]),
      error => error instanceof ValidationError && error.message === expectedMessage
    );
    await assert.rejects(createChain([matrix]), ValidationError);
  }

  const outOfRange = normalizeChainDocument([
    new Matrix({ matrixRoutes: '88' })
  ]).chain[0];
  assert.deepEqual(
    [...packEffect(outOfRange).bytes],
    [1, 0, 1, 0, 8, 8, 0]
  );

  const chain = await createChain([
    new Matrix({ id: 'matrix', matrixRoutes: '88' })
  ], { variant: 'baseline' });
  const input = constantAudio(2, 8);
  try {
    const output = await chain.process(input, { sampleRate: 48000 });
    assert.ok(output.every(channel => channel.every(value => value === 0)));
    const stream = await chain.stream({
      sampleRate: 48000,
      channels: 2,
      blockSize: 8
    });
    try {
      await assert.rejects(
        stream.process(input, {
          events: [{
            frame: 0,
            effectId: 'matrix',
            parameters: { matrixRoutes: '0011p' }
          }]
        }),
        ValidationError
      );
      const unchanged = await stream.process(input);
      assert.ok(unchanged.every(channel => channel.every(value => value === 0)));
    } finally {
      stream.close();
    }
  } finally {
    chain.close();
  }
});

// The Python binding already reports this as ValidationError
// ("Matrix.matrixRoutes contains too many routes"); the generated JavaScript packer
// reports it as a plain RangeError, so the bindings boundary translates it and keeps
// process/stream/setParam inside the documented error taxonomy.
test('Matrix route capacity overflow is a public validation error, not a RangeError', async () => {
  // 1025 two-character routes stay inside the 3072-character parameter limit and the
  // route grammar, so they reach the packer's 1024-route structured capacity.
  const matrixRoutes = '00'.repeat(1025);
  const definition = EFFECT_METADATA.effects
    .find(entry => entry.type === 'Matrix').parameters[0];
  assert.ok(matrixRoutes.length <= definition.maximumLength);
  const overflowing = normalizeChainDocument([new Matrix({ matrixRoutes })]).chain[0];
  assert.throws(
    () => packEffect(overflowing),
    error => error instanceof ValidationError &&
      !(error instanceof RangeError) &&
      error.message.includes('matrixRoutes') &&
      error.message.includes('route capacity')
  );
  const chain = await createChain([new Matrix({ id: 'matrix', matrixRoutes: '0011' })], {
    variant: 'baseline'
  });
  try {
    chain.setParam('matrix', 'matrixRoutes', matrixRoutes);
    await assert.rejects(
      chain.process(constantAudio(2, 8), { sampleRate: 48000 }),
      ValidationError
    );
  } finally {
    chain.close();
  }
});

test('unknown generated factory types use the public effect error', () => {
  assert.throws(() => createEffect('NotAnEffect'), EffectError);
});

test('artifact response body failures use the public runtime error', async () => {
  await assert.rejects(
    loadDspArtifact({
      variant: 'baseline',
      cache: false,
      wasmUrl: 'https://example.test/dsp.wasm',
      metaUrl: 'https://example.test/dsp.json',
      fetch: async url => ({
        ok: true,
        arrayBuffer: async () => {
          throw new Error(`cannot read ${url}`);
        },
        text: async () => '{"abiVersion":1,"kernels":[]}'
      })
    }),
    EffeTuneRuntimeError
  );
});

test('chain normalization materializes defaults and deterministic unique ids', async () => {
  const chain = await createChain([
    new Compressor({ threshold: -20 }),
    new Compressor({ id: 'Compressor#1', ratio: 3 }),
    new Volume()
  ]);
  assert.deepEqual(chain.effects.map(effect => effect.id), [
    'Compressor#2',
    'Compressor#1',
    'Volume#1'
  ]);
  assert.equal(chain.effects[0].parameters.ratio, 2);
  chain.close();

  await assert.rejects(
    createChain({
      version: 1,
      chain: [
        { id: 'same', type: 'Volume', parameters: {} },
        { id: 'same', type: 'Volume', parameters: {} }
      ]
    }),
    ValidationError
  );
});

test('IR Reverb requires an explicit asset at construction and chain validation', async () => {
  assert.throws(() => new IRReverb(), AssetError);
  assert.throws(
    () => new IRReverb({ assets: { impulseResponse: 'room', unknown: 'room' } }),
    AssetError
  );
  assert.throws(
    () => new Volume({ assets: { impulseResponse: 'room' } }),
    AssetError
  );
  await assert.rejects(
    createChain({
      version: 1,
      chain: [{ type: 'IRReverb', parameters: {} }]
    }),
    AssetError
  );
});

test('identity processing returns owned copies and close is idempotent', async () => {
  const chain = await createChain([]);
  const input = constantAudio(2, 0);
  const output = await chain.process(input, { sampleRate: 48000 });
  assert.notEqual(output[0], input[0]);
  chain.reset();
  chain.close();
  chain.close();
  await assert.rejects(chain.process(input, { sampleRate: 48000 }), StateError);
});

test('baseline processing is serial, channel-aware, fresh, and does not mutate input', async () => {
  const chain = await createChain([
    new Volume({ id: 'left', volume: -6, channel: 'left' }),
    new Volume({ id: 'all', volume: -6, channel: 'all' })
  ], { variant: 'baseline' });
  const input = constantAudio(2, 256);
  const before = input.map(channel => new Float32Array(channel));
  const first = await chain.process(input, { sampleRate: 48000, seed: 9 });
  const second = await chain.process(input, { sampleRate: 48000, seed: 9 });
  assert.deepEqual(input, before);
  assert.deepEqual(first, second);
  assert.ok(Math.abs(first[0][255] - 0.25118864) < 2e-5);
  assert.ok(Math.abs(first[1][255] - 0.5011872) < 2e-5);

  chain.setParam('all', 'volume', 0).reset();
  const changed = await chain.process(input, { sampleRate: 48000, seed: 9 });
  assert.ok(Math.abs(changed[1][255] - 1) < 2e-5);
  chain.close();
});

test('offline processing rejects non-finite audio samples before native processing', async () => {
  const chain = await createChain([new LoPassFilter()], { variant: 'baseline' });
  try {
    for (const value of [NaN, Infinity, -Infinity]) {
      const input = constantAudio(2, 16, 0.25);
      input[1][7] = value;
      await assert.rejects(
        chain.process(input, { sampleRate: 48000 }),
        error =>
          error instanceof ValidationError &&
          error.message === 'Audio samples must all be finite.'
      );
    }
  } finally {
    chain.close();
  }
});

test('stream rejects non-finite audio without contaminating native state', async () => {
  const chain = await createChain([new LoPassFilter()], { variant: 'baseline' });
  const stream = await chain.stream({
    sampleRate: 48000,
    channels: 1,
    blockSize: 16
  });
  const control = await chain.stream({
    sampleRate: 48000,
    channels: 1,
    blockSize: 16
  });
  try {
    const warmup = constantAudio(1, 16, 0.25);
    assert.deepEqual(await stream.process(warmup), await control.process(warmup));

    for (const value of [NaN, Infinity, -Infinity]) {
      const invalid = constantAudio(1, 16, 0.25);
      invalid[0][7] = value;
      await assert.rejects(
        stream.process(invalid),
        error =>
          error instanceof ValidationError &&
          error.message === 'Audio samples must all be finite.'
      );
    }

    const clean = constantAudio(1, 16, -0.125);
    const output = await stream.process(clean);
    assert.ok(output[0].every(Number.isFinite));
    assert.deepEqual(output, await control.process(clean));
  } finally {
    stream.close();
    control.close();
    chain.close();
  }
});

test('seeded effects restart from the same seed on every offline call', async () => {
  const chain = await createChain([
    new BitCrusher({ bitDepth: 8, bitError: 10, tpdfDither: true })
  ], { variant: 'baseline' });
  const input = constantAudio(1, 257, 0.25);
  const first = await chain.process(input, { sampleRate: 48000, seed: 1234, blockSize: 63 });
  const second = await chain.process(input, { sampleRate: 48000, seed: 1234, blockSize: 63 });
  const third = await chain.process(input, { sampleRate: 48000, seed: 4321, blockSize: 63 });
  assert.deepEqual(first, second);
  assert.notDeepEqual(first, third);
  chain.close();
});

test('all analyzer telemetry decoders expose semantic observations', async t => {
  const frames = 16384;
  const input = [new Float32Array(frames), new Float32Array(frames)];
  for (let frame = 0; frame < frames; frame++) {
    input[0][frame] = Math.sin(2 * Math.PI * 997 * frame / 48000);
    input[1][frame] = 0.5 * Math.sin(2 * Math.PI * 1499 * frame / 48000);
  }
  const cases = [
    {
      effect: new LevelMeter({ id: 'meter' }),
      kind: 'level',
      verify(frame) {
        assert.equal(frame.channels.length, 2);
        assert.ok(frame.channels[0].peak > 0.9);
        assert.ok(frame.channels[0].rms > 0.6);
        assert.ok(frame.channels[0].peak > frame.channels[1].peak);
        assert.ok(frame.channels.every(channel =>
          Number.isFinite(channel.peak) &&
          Number.isFinite(channel.rms) &&
          channel.peak >= 0 &&
          channel.rms >= 0 &&
          channel.clipped === false
        ));
      }
    },
    {
      effect: new Oscilloscope({ id: 'scope', displayTime: 0.005 }),
      kind: 'oscilloscope',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.equal(frame.encoding, 'samples');
        assert.equal(frame.sampleIndices.length, frame.values.length);
        assert.ok(frame.values.length > 100);
        assert.equal(frame.sampleIndices[0], 0);
        assert.ok(frame.sampleIndices.at(-1) < frame.captureSampleCount);
        assert.ok(frame.values.every(Number.isFinite));
        assert.ok(Math.max(...frame.values) - Math.min(...frame.values) > 0.5);
      }
    },
    {
      effect: new PitchMeter({ id: 'pitch' }),
      kind: 'pitch',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.ok(frame.timeSeconds > 0);
        assert.ok(frame.hopSeconds > 0);
        assert.ok(frame.frameIndex > 0);
        assert.ok(frame.generation > 0);
        assert.equal(frame.voiced, true);
        assert.ok(frame.f0Hz > 0);
        assert.ok(frame.midi >= 21 && frame.midi <= 108);
        assert.ok(frame.cents >= -50 && frame.cents <= 50);
        assert.ok(frame.confidence > 0 && frame.confidence <= 1);
        assert.ok(Number.isFinite(frame.levelDb));
      }
    },
    {
      effect: new TuningMeter({ id: 'tuning' }),
      kind: 'tuning',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.ok(frame.timeSeconds > 0);
        assert.ok(frame.hopSeconds > 0);
        assert.ok(frame.frameIndex > 0);
        assert.ok(frame.generation > 0);
        assert.equal(frame.distribution.length, 100);
        assert.ok(frame.distribution.every(level => level >= 0 && level <= 1));
      }
    },
    {
      effect: new RhythmAnalyzer({ id: 'rhythm' }),
      kind: 'rhythmAnalyzer',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.ok(frame.generation > 0);
        assert.ok(frame.envelopeHopSamples > 0);
        assert.ok(frame.envelopeFrameCount > 0);
        assert.ok(frame.timeSeconds > 0);
        assert.ok(frame.latencySeconds > 0);
        assert.equal(frame.locked, true);
        assert.equal(frame.periodSeconds, 0);
        assert.ok(frame.previewPeriodSeconds > 0);
        assert.ok(frame.previewBeats.length > 0 && frame.previewBeats.length <= 12);
        assert.ok(frame.combBestBpm >= 40 && frame.combBestBpm <= 240);
        assert.equal(frame.tempogram.length, 192);
        assert.ok(frame.tempogram.every(value => value >= 0 && value <= 1));
        assert.ok(frame.events.length <= 16);
      }
    },
    {
      effect: new SpectrumAnalyzer({ id: 'spectrum', points: 10 }),
      kind: 'spectrum',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.equal(frame.points, 10);
        assert.equal(frame.binsTruncated, false);
        assert.equal(frame.currentDb.length, 513);
        assert.equal(frame.peakDb.length, 513);
        assert.ok(frame.currentDb.every(Number.isFinite));
        assert.ok(frame.peakDb.every(Number.isFinite));
        assert.ok(Math.max(...frame.currentDb) > -20);
        assert.ok(Math.max(...frame.currentDb) - Math.min(...frame.currentDb) > 20);
      }
    },
    {
      effect: new SpectrumAnalyzer({
        id: 'spectrum-hq', points: 10, highQualityLog: true
      }),
      kind: 'spectrumHq',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.equal(frame.points, 10);
        assert.equal(frame.hop, 1600);
        assert.ok(frame.generation > 0);
        assert.equal(typeof frame.captureEnd, 'bigint');
        assert.ok(frame.captureEnd > 0n);
        assert.ok(frame.frameIndex > 0);
        assert.equal(frame.cellCount, 2048);
        assert.equal(frame.minFrequency, 20);
        assert.equal(frame.maxFrequency, 40000);
        assert.equal(frame.firstValidIndex, 0);
        assert.ok(frame.validCellCount > 0 && frame.validCellCount < frame.cellCount);
        assert.equal(frame.currentDb.length, frame.cellCount);
        assert.equal(frame.peakDb.length, frame.cellCount);
        assert.ok(frame.currentDb.every(Number.isFinite));
        assert.ok(frame.peakDb.every(Number.isFinite));
      }
    },
    {
      effect: new NoteSpectrogram({ id: 'notes', chordKeyEnabled: true }),
      kind: 'noteSpectrogram',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.equal(frame.firstMidi, 21);
        assert.equal(frame.divisionsPerSemitone, 5);
        assert.ok(frame.timeSeconds > 0);
        assert.ok(frame.hopSeconds > 0);
        assert.ok(frame.frameIndex > 0);
        assert.ok(frame.generation > 0);
        assert.equal(frame.levels.length, 440);
        assert.ok(frame.levels.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
        assert.ok(frame.levels.some(value => value > 0));
        assert.equal(frame.volumeDb.length, 440);
        assert.ok(frame.volumeDb.every(Number.isFinite));
        assert.equal(frame.pitchCents.length, 88);
        assert.ok(frame.pitchCents.every(Number.isFinite));
        assert.ok(frame.levels.some((value, cell) => value < 0.5 && frame.volumeDb[cell] > -240));
        // Cells outside the default MIDI 28-91 range stay at the floor.
        assert.ok(frame.volumeDb.slice(0, 35).every(value => value === -240));
        assert.ok(frame.volumeDb.slice(355).every(value => value === -240));
        assert.equal(frame.revisionAge, 8);
        assert.equal(frame.revisedLevels.length, 440);
        assert.ok(frame.revisedLevels.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
        assert.deepEqual(frame.revisions.map(revision => revision.age), [2, 4, 8]);
        assert.ok(frame.revisions.every(revision => revision.levels.length === 440 &&
          revision.levels.every(value => Number.isFinite(value) && value >= 0 && value <= 1)));
      }
    },
    {
      effect: new Spectrogram({ id: 'spectrogram', points: 10 }),
      kind: 'spectrogram',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.equal(frame.points, 10);
        assert.ok(frame.timeSeconds > 0);
        assert.equal(frame.intensities.length, 256);
        assert.ok(frame.intensities.every(value => value >= 0 && value <= 255));
        assert.ok(Math.max(...frame.intensities) > 0);
      }
    },
    {
      effect: new Spectrogram({
        id: 'spectrogram-hq', points: 10, highQualityLog: true
      }),
      kind: 'spectrogramHq',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.equal(frame.points, 10);
        assert.equal(frame.hop, 512);
        assert.ok(frame.generation > 0);
        assert.equal(typeof frame.captureEnd, 'bigint');
        assert.ok(frame.captureEnd > 0n);
        assert.ok(frame.frameIndex > 0);
        assert.equal(frame.cellCount, 256);
        assert.equal(frame.minFrequency, 20);
        assert.equal(frame.maxFrequency, 40000);
        assert.ok(frame.firstValidIndex > 0);
        assert.ok(frame.validCellCount > 0 && frame.validCellCount < frame.cellCount);
        assert.equal(frame.firstValidIndex + frame.validCellCount, frame.cellCount);
        assert.equal(frame.intensities.length, frame.cellCount);
        assert.ok(frame.intensities.every(value => value >= 0 && value <= 255));
      }
    },
    {
      effect: new StereoMeter({ id: 'stereo', windowTime: 0.02 }),
      kind: 'stereo',
      verify(frame) {
        assert.equal(frame.sampleRate, 48000);
        assert.equal(frame.samples.length % 2, 0);
        assert.ok(frame.samples.length > 0);
        assert.equal(frame.envelope.length, 360);
        assert.ok(frame.samples.every(Number.isFinite));
        assert.ok(frame.envelope.every(value => Number.isFinite(value) && value >= 0));
        assert.ok(frame.correlation >= -1 && frame.correlation <= 1);
        assert.ok(Number.isFinite(frame.balance));
        assert.ok(frame.peakLeft > frame.peakRight);
        assert.ok(frame.peakRight > 0.4);
      }
    }
  ];
  for (const analyzer of cases) {
    await t.test(analyzer.kind, async () => {
      const chain = await createChain([analyzer.effect], { variant: 'baseline' });
      const stream = await chain.stream({
        sampleRate: 48000,
        channels: 2,
        blockSize: 128
      });
      const received = [];
      const callback = frame => received.push(frame);
      const unsubscribe = stream.subscribe(callback);
      try {
        const output = await stream.process(input);
        assertDenormalProtectedAudio(output, input);
        assert.ok(received.length > 0);
        const frame = received.findLast(frame => frame.kind === analyzer.kind);
        if (analyzer.kind === 'noteSpectrogram') {
          assert.ok(received.some(frame => frame.kind === 'noteChordKey'));
        }
        assert.equal(frame.kind, analyzer.kind);
        assert.equal(frame.effectType, analyzer.effect.type);
        assert.equal(frame.effectId, analyzer.effect.id);
        assert.equal(frame.effectIndex, 0);
        assert.ok(Number.isInteger(frame.sequence) && frame.sequence >= 0);
        assert.equal(frame.dropped, 0);
        analyzer.verify(frame);
        assert.equal(stream.droppedTelemetryFrames, 0);
        const count = received.length;
        assert.equal(unsubscribe(), true);
        assert.equal(stream.unsubscribe(callback), false);
        await stream.process(input);
        assert.equal(received.length, count);
      } finally {
        stream.close();
        chain.close();
      }
    });
  }
});

test('offline analyzer processing accepts a semantic telemetry callback', async () => {
  const chain = await createChain([
    new LevelMeter({ id: 'meter' })
  ], { variant: 'baseline' });
  const received = [];
  const input = constantAudio(2, 2048, 0.25);
  try {
    const output = await chain.process(input, {
      sampleRate: 48000,
      blockSize: 128,
      onTelemetry: frame => received.push(frame)
    });
    assertDenormalProtectedAudio(output, input);
    assert.ok(received.some(frame =>
      frame.kind === 'level' &&
      frame.effectType === 'LevelMeter' &&
      frame.effectId === 'meter'
    ));
  } finally {
    chain.close();
  }
});

test('stateful stream setParam and reset preserve the declared lifetime', async () => {
  const chain = await createChain([
    new BitCrusher({
      id: 'crusher',
      bitDepth: 8,
      bitError: 10,
      tpdfDither: true
    })
  ], { variant: 'baseline' });
  const stream = await chain.stream({
    sampleRate: 48000,
    channels: 1,
    blockSize: 63,
    seed: 1234
  });
  const input = constantAudio(1, 257, 0.25);
  const first = await stream.process(input);
  stream.setParam('crusher', 'bitDepth', 4);
  const changed = await stream.process(input);
  stream.reset();
  assert.equal(stream.effects[0].parameters.bitDepth, 8);
  const restarted = await stream.process(input);
  assert.notDeepEqual(changed, first);
  assert.deepEqual(restarted, first);
  stream.close();
  stream.close();
  await assert.rejects(stream.process(input), StateError);
  chain.close();
});

test('stream latencySamples stays fresh across parameters, reset, and events', async () => {
  const chain = await createChain([
    new BrickwallLimiter({ id: 'limiter', lookahead: 3 }),
    new BrickwallLimiter({ id: 'disabled', enabled: false, lookahead: 10 })
  ], { variant: 'baseline' });
  const stream = await chain.stream({
    sampleRate: 48000,
    channels: 1,
    blockSize: 8
  });
  assert.equal(stream.latencySamples, 144);
  stream.setParam('limiter', 'lookahead', 6);
  assert.equal(stream.latencySamples, 288);
  stream.reset();
  assert.equal(stream.latencySamples, 144);
  await stream.process([new Float32Array(8)], {
    events: [{
      frame: 0,
      effectId: 'limiter',
      parameters: { lookahead: 9 }
    }]
  });
  assert.equal(stream.latencySamples, 432);
  stream.close();
  assert.throws(() => stream.latencySamples, StateError);
  chain.close();

  const emptyChain = await createChain([]);
  const emptyStream = await emptyChain.stream({ sampleRate: 48000, channels: 1 });
  assert.equal(emptyStream.latencySamples, 0);
  emptyStream.close();
  emptyChain.close();
});

test('chain latencySamples matches an opened stream without disturbing later results', async () => {
  const chain = await createChain([
    new BrickwallLimiter({ id: 'limiter', lookahead: 3 })
  ], { variant: 'baseline' });
  const input = constantAudio(1, 64, 0.5);
  const reference = await chain.process(input, { sampleRate: 48000, blockSize: 8 });

  const latency = await chain.latencySamples({ sampleRate: 48000, channels: 1 });
  assert.equal(latency, 144);
  const stream = await chain.stream({ sampleRate: 48000, channels: 1, blockSize: 8 });
  assert.equal(latency, stream.latencySamples);
  stream.close();

  const afterQuery = await chain.process(input, { sampleRate: 48000, blockSize: 8 });
  assert.deepEqual(afterQuery, reference);
  const repeated = await chain.latencySamples({ sampleRate: 48000, channels: 1 });
  assert.equal(repeated, latency);
  assert.equal(await chain.latencySamples({ sampleRate: 48000 }), 144);
  chain.close();
  await assert.rejects(chain.latencySamples({ sampleRate: 48000 }), StateError);

  const plainChain = await createChain([
    new Volume({ id: 'gain', volume: -6 })
  ], { variant: 'baseline' });
  assert.equal(await plainChain.latencySamples({ sampleRate: 48000, channels: 1 }), 0);
  plainChain.close();

  const emptyChain = await createChain([]);
  assert.equal(await emptyChain.latencySamples({ sampleRate: 48000 }), 0);
  emptyChain.close();

  const invalidChain = await createChain([new Volume({ volume: 0 })], { variant: 'baseline' });
  await assert.rejects(invalidChain.latencySamples({ sampleRate: 0 }), ValidationError);
  invalidChain.close();
});

test('Frequency Shifter reports its sample-rate-dependent latency on chains and streams', async () => {
  const chain = await createChain([new FrequencyShifter()], { variant: 'baseline' });
  try {
    for (const [sampleRate, expected] of [[48000, 114], [96000, 228], [192000, 456]]) {
      assert.equal(await chain.latencySamples({ sampleRate, channels: 2 }), expected);
      const stream = await chain.stream({ sampleRate, channels: 2, blockSize: 64 });
      try {
        assert.equal(stream.latencySamples, expected);
      } finally {
        stream.close();
      }
    }
  } finally {
    chain.close();
  }
});

test('channel-selected latency aligns output and stereo inputs', async () => {
  for (const effects of [
    [new FrequencyShifter({ channel: 'left', mix: 0 })],
    [new FrequencyShifter({ channel: 'left', mix: 0 }),
      new FrequencyShifter({ channel: 'right', mix: 0 })],
    [new FrequencyShifter({ channel: 'left', mix: 0 }), new StereoBlend({ stereo: 0 })]
  ]) {
    const chain = await createChain(effects, { variant: 'baseline' });
    const stream = await chain.stream({ sampleRate: 48000, channels: 2, blockSize: 64 });
    try {
      assert.equal(stream.latencySamples, 114);
      const input = constantAudio(2, 1024, 0);
      input[0][0] = input[1][0] = 0.1;
      const output = await stream.process(input);
      for (const channel of output) {
        const peak = channel.findIndex(value => Math.abs(value) > 0.05);
        assert.equal(peak, stream.latencySamples);
        assert.ok(Math.abs(channel[peak] - 0.1) < 1e-6);
      }
    } finally {
      stream.close();
      chain.close();
    }
  }
});

test('channel compensation follows staged latency changes and reset', async () => {
  const chain = await createChain([
    new BrickwallLimiter({ id: 'limiter', channel: 'left', lookahead: 3 })
  ], { variant: 'baseline' });
  const stream = await chain.stream({ sampleRate: 48000, channels: 2, blockSize: 64 });
  const impulse = constantAudio(2, 1024, 0);
  impulse[0][0] = impulse[1][0] = 0.1;
  const assertImpulse = async expected => {
    assert.equal(stream.latencySamples, expected);
    const output = await stream.process(impulse);
    for (const channel of output) {
      assert.equal(channel.findIndex(value => Math.abs(value) > 0.05), expected);
      assert.ok(Math.abs(channel[expected] - 0.1) < 1e-6);
    }
  };
  try {
    await assertImpulse(144);
    stream.setParam('limiter', 'lookahead', 6);
    await assertImpulse(288);
    stream.reset();
    await assertImpulse(144);
    await stream.process(constantAudio(2, 64, 0), {
      events: [{ frame: 0, effectId: 'limiter', parameters: { lookahead: 9 } }]
    });
    await assertImpulse(432);
  } finally {
    stream.close();
    chain.close();
  }
});

test('parameter events validate boundaries, ordering, ids, and semantic values before processing', async () => {
  const chain = await createChain([
    new Volume({ id: 'gain', volume: 0 })
  ], { variant: 'baseline' });
  const stream = await chain.stream({
    sampleRate: 48000,
    channels: 1,
    blockSize: 4
  });
  const input = constantAudio(1, 8);
  await stream.process(input, {
    events: [
      { frame: 0, effectId: 'gain', parameters: { volume: -60 } },
      { frame: 0, effectId: 'gain', parameters: { volume: 0 } },
      { frame: 7, effectId: 'gain', parameters: { volume: -6 } }
    ]
  });
  assert.equal(stream.effects[0].parameters.volume, -6);

  const invalidEvents = [
    [{ frame: 8, effectId: 'gain', parameters: { volume: 0 } }],
    [
      { frame: 4, effectId: 'gain', parameters: { volume: 0 } },
      { frame: 3, effectId: 'gain', parameters: { volume: 0 } }
    ],
    [{ frame: 0, effectId: 'missing', parameters: { volume: 0 } }],
    [{ frame: 0, effectId: 'gain', parameters: { missing: 0 } }],
    [{ frame: 0, effectId: 'gain', parameters: { volume: 100 } }]
  ];
  for (const events of invalidEvents) {
    await assert.rejects(stream.process(input, { events }), ValidationError);
  }
  stream.close();
  chain.close();
});

test('asset-backed streams keep assets for live updates and reject reconfiguration', async () => {
  const payload = encodeEta1({
    channels: [Float32Array.of(1)],
    sampleRate: 48000,
    topology: 'mono'
  });
  const chain = await createChain([
    new IRReverb({
      id: 'room',
      assets: { impulseResponse: 'room-ir' },
      channelMode: 'mono',
      latency: 0,
      convolutionRate: 'full',
      wetLevel: -15
    })
  ], {
    variant: 'baseline',
    assetResolver: () => payload
  });
  const stream = await chain.stream({
    sampleRate: 48000,
    channels: 1,
    blockSize: 8
  });
  try {
    stream.setParam('room', 'wetLevel', -9);
    await stream.process(constantAudio(1, 8, 0), {
      events: [{
        frame: 0,
        effectId: 'room',
        parameters: { dryLevel: -6 }
      }]
    });
    assert.equal(stream.effects[0].parameters.wetLevel, -9);
    assert.equal(stream.effects[0].parameters.dryLevel, -6);

    for (const [parameter, value] of [
      ['channelMode', 'independent'],
      ['latency', 256],
      ['convolutionRate', 'half']
    ]) {
      assert.throws(
        () => stream.setParam('room', parameter, value),
        error => error instanceof ValidationError &&
          error.message.includes('cannot be updated while a stream is open')
      );
      await assert.rejects(
        stream.process(constantAudio(1, 8, 0), {
          events: [{
            frame: 0,
            effectId: 'room',
            parameters: { [parameter]: value }
          }]
        }),
        ValidationError
      );
      assert.equal(stream.effects[0].parameters[parameter], {
        channelMode: 'mono',
        latency: 0,
        convolutionRate: 'full'
      }[parameter]);
    }
  } finally {
    stream.close();
    chain.close();
  }
});

test('Chain keeps equal session seeds while assigning stable ordinals to two IR instances', async () => {
  const ir = new Float32Array(131072);
  ir[0] = 1;
  const payload = encodeEta1({
    channels: [ir, ir],
    sampleRate: 48000,
    topology: 'independent'
  });
  const effects = ['first-room', 'second-room'].map(id => new IRReverb({
    id,
    assets: { impulseResponse: 'room-ir' },
    channelMode: 'independent',
    latency: 128,
    convolutionRate: 'full'
  }));
  const chain = await createChain(effects, {
    variant: 'baseline',
    assetResolver: () => payload
  });
  const open = () => chain.stream({
    sampleRate: 48000,
    channels: 2,
    blockSize: 128,
    seed: 0x12345678
  });
  const first = await open();
  try {
    assert.equal(first._session.seed, 0x12345678);
    assert.deepEqual(
      first._session.nodes.map(node => node.instanceId & 0xffff),
      [1, 2]
    );
    first.reset();
    assert.deepEqual(
      first._session.nodes.map(node => node.instanceId & 0xffff),
      [1, 2]
    );
  } finally {
    first.close();
  }
  const rebuilt = await open();
  try {
    assert.equal(rebuilt._session.seed, 0x12345678);
    assert.deepEqual(
      rebuilt._session.nodes.map(node => node.instanceId & 0xffff),
      [1, 2]
    );
  } finally {
    rebuilt.close();
    chain.close();
  }
});

test('baseline parameter events match the frozen Volume golden', async () => {
  await renderVolumeEventGolden('baseline');
});

test('SIMD parameter events match the frozen Volume golden when supported', async t => {
  try {
    await renderVolumeEventGolden('simd');
  } catch (error) {
    if (error?.message?.includes('does not support SIMD')) {
      t.skip('WebAssembly SIMD is unavailable');
      return;
    }
    throw error;
  }
});

test('SIMD artifact processes when the runtime supports it', async t => {
  let chain;
  try {
    chain = await createChain([new Compressor()], { variant: 'simd' });
  } catch (error) {
    if (error?.message?.includes('does not support SIMD')) {
      t.skip('WebAssembly SIMD is unavailable');
      return;
    }
    throw error;
  }
  const output = await chain.process(constantAudio(1, 128), { sampleRate: 48000 });
  assert.equal(output[0].length, 128);
  chain.close();
});

test('invalid parameters, sample rates, seeds, and unavailable channels fail explicitly', async () => {
  await assert.rejects(
    createChain({ version: 1, chain: [{ type: 'Volume', parameters: { volume: 100 } }] }),
    ValidationError
  );
  const fm = await createChain({
    version: 1,
    chain: [{ type: 'FMRadioSimulator', parameters: {} }]
  });
  await assert.rejects(
    fm.process(constantAudio(2, 16), { sampleRate: 32000 }),
    ValidationError
  );
  fm.close();

  const right = await createChain([
    new Volume({ channel: 'right' })
  ]);
  await assert.rejects(
    right.process(constantAudio(1, 16), { sampleRate: 48000 }),
    ValidationError
  );
  await assert.rejects(
    right.process(constantAudio(2, 16), { sampleRate: 48000, seed: -1 }),
    ValidationError
  );
  right.close();
});

test('disabled IR Reverb remains schema-valid without resolving or processing its asset', async () => {
  let resolverCalls = 0;
  const chain = await createChain([
    new IRReverb({
      enabled: false,
      assets: { impulseResponse: 'unused' }
    })
  ], {
    assetResolver() {
      resolverCalls++;
      throw new Error('disabled assets must not be resolved');
    }
  });
  const input = constantAudio(2, 16, 0.25);
  assert.deepEqual(await chain.process(input, { sampleRate: 48000 }), input);
  assert.equal(resolverCalls, 0);
  chain.close();
});


test('newly cataloged pitch, saturation, restoration, and spatial effects process with declared latency', async () => {
  for (const type of ['PitchShifterHQ', 'BandwidthExtender', 'BassExtender', 'ClickRemover', 'ClipRestorer', 'HumRemover', 'NoiseReduction', 'SpatialMapper']) {
    const chain = await createChain([createEffect(type)], { variant: 'baseline' });
    try {
      const stream = await chain.stream({ sampleRate: 48000, channels: 2, seed: 42 });
      try {
        assert.equal(stream.latencySamples > 0, !['BassExtender', 'HumRemover'].includes(type), type);
        const input = Array.from({ length: 2 }, () => Float32Array.from({ length: 8192 }, (_, i) => Math.sin(i * 0.08) * 0.2));
        const output = await stream.process(input);
        assert.ok(output.every(channel => channel.every(Number.isFinite)), type);
        assert.ok(output.some(channel => channel.some(value => value !== 0)), type);
      } finally { stream.close(); }
    } finally { chain.close(); }
  }
});
