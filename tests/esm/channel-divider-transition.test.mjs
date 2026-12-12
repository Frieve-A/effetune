import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { executeReferenceCase } from '../../tools/dsp-parity/node-host.mjs';
import { runWasmCase } from '../../tools/dsp-parity/runners.mjs';

const schema = JSON.parse(await readFile(
  new URL('../../dsp/plugins/basics/channel_divider/params.json', import.meta.url), 'utf8'
));
const type = schema.type;
const sampleRate = 96000;
const channels = 8;
const frames = 16384;
const changeFrame = 8192;
const testCase = {
  sampleRate, channels, frames, blockSize: 128,
  params: { bc: 4, f1: 1000, s1: -24, f2: 4000, f3: 12000 },
  events: [
    { frame: changeFrame, params: { f1: 50 } },
    { frame: changeFrame + 128, params: { f1: 200 } }
  ]
};
const input = new Float32Array(channels * frames);
for (let frame = 0; frame < changeFrame; frame++) {
  const sample = 1e-6 * Math.sin(2 * Math.PI * 1000 * (frame + 25) / sampleRate);
  input[frame] = sample;
  input[frames + frame] = sample;
}

for (const [backend, process] of [
  ['JavaScript', async () => (await executeReferenceCase(type, testCase, input)).output],
  ['WebAssembly', () => runWasmCase({ type, testCase, input, schema })],
  ['WebAssembly SIMD', () => runWasmCase({ type, testCase, input, schema, variant: 'simd' })]
]) {
  test(`Channel Divider keeps quiet input quiet across queued frequency changes (${backend})`, async () => {
    const output = await process();
    let peak = 0;
    for (let channel = 0; channel < channels; channel++) {
      for (let frame = changeFrame; frame < frames; frame++) {
        peak = Math.max(peak, Math.abs(output[channel * frames + frame]));
      }
    }
    assert.ok(peak < 1e-5, `Unexpected output peak of ${peak} for a 1e-6 input`);
  });
}
