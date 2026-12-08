import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { parseArgs } from './cli.mjs';

const { api } = parseArgs(process.argv.slice(2));
if (typeof api !== 'string' || !api.trim()) {
  console.error('Usage: node tools/dsp-parity/bench-library.mjs --api <built JavaScript package entry>');
  process.exit(1);
}
const { createChain } = await import(pathToFileURL(api).href);

const { sampleRate, frames, streamBlockSize, offlineBlockSize, warmups, repetitions, chains } =
  JSON.parse(readFileSync(new URL('./library-benchmark-cases.json', import.meta.url), 'utf8'));

const input = [3, 5].map(step => Float32Array.from({ length: frames },
  (_, frame) => ((frame * step % 128) - 64) / 256));
const block = input.map(channel => channel.subarray(0, streamBlockSize));

async function measure(processAudio) {
  const durations = [];
  for (let trial = 0; trial < warmups + repetitions; trial++) {
    const seconds = await processAudio();
    if (trial >= warmups) durations.push(seconds);
  }
  durations.sort((left, right) => left - right);
  const medianSeconds = durations[Math.floor(repetitions / 2)];
  return { medianSeconds, realtimeFactor: frames / sampleRate / medianSeconds };
}

const results = [];
for (const variant of ['baseline', 'simd']) {
  for (const [workload, effects] of Object.entries(chains)) {
    const chain = await createChain({ version: 1, chain: effects }, { variant });
    try {
      const offline = await measure(async () => {
        const start = performance.now();
        const output = await chain.process(input, { sampleRate, blockSize: offlineBlockSize });
        const seconds = (performance.now() - start) / 1000;
        assert.equal(output[0].length, frames);
        assert.ok(Number.isFinite(output[0][0]) && output[0][0] !== input[0][0]);
        return seconds;
      });
      const streaming = await measure(async () => {
        const stream = await chain.stream({ sampleRate, channels: 2, blockSize: streamBlockSize });
        try {
          const start = performance.now();
          for (let offset = 0; offset < frames; offset += streamBlockSize) {
            await stream.process(block);
          }
          return (performance.now() - start) / 1000;
        } finally {
          stream.close();
        }
      });
      results.push({ variant, workload, offline, streaming });
    } finally {
      chain.close();
    }
  }
}

console.log(JSON.stringify({ node: process.version, results }, null, 2));
