import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  TUBE_STANDARD_PRODUCTION_CASE_IDS,
  selectTubeStandardProductionCases,
  verifyTubeStandardGoldens,
  verifyTubeTortureOracleFixture,
  verifyTubeTwoRateGoldens
} from '../../tools/dsp-parity/tube-simulator-oracle.mjs';
import { readParamsSchema } from '../../tools/dsp-parity/cases.mjs';
import { readFloat32File } from '../../tools/dsp-parity/golden-io.mjs';
import { executeReferenceCase } from '../../tools/dsp-parity/node-host.mjs';
import {
  runNativeCase,
  runWasmCase
} from '../../tools/dsp-parity/runners.mjs';
import { generateStimulus } from '../../tools/dsp-parity/stimuli.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const fixtureRelativeRoot = path.join(
  'tests',
  'fixtures',
  'tube-simulator',
  'p3-baseline-v1'
);
const fixtureRoot = path.join(repoRoot, fixtureRelativeRoot);
const goldenRoot = path.join(fixtureRoot, 'golden');
const EXPECTED_FIXTURE_TREE_SHA256 =
  'DCAE9B192E86F7F98E1781BAA34EB98B4D3DA307A2DCEECD850A06106B0E1D16';
// The direct DC solve changes the initial rounding. Pin the reviewed output of each
// production projection and independently compare it with the frozen P3 oracle.
const productionProjectionHashes = new Map([
  ['default-silence', '9f1dcbc35c350d6027f98be0f5c8b43b42ca52b7604459c0c42be3aa88913d47'],
  ['default-impulse', '4ff39115cf6e9da2ce220e690e79969ce0abb59b9a2adaa65674e2de69506c89'],
  ['default-sine', 'b8a18792e700cb79d24f403847d249a64bee65516bab3c8cf7a65f942d7903df'],
  ['default-noise', '97fb357b193dd6aba3d2ef1b6cf65c4b378ad48680ac99ed57be50993f67d492'],
  ['minimum-drive-12ax7', '4e226a5953983e5a410e344530f4cec9ffa64249453f7b9cf2d09b2c843e78fe'],
  ['lower-range-corners', 'f366248ab2b69401366ad6aeb5ada333724aefb4590b4c6c597fcca51db63402'],
  ['dry-output-gain-isolation', '294fd9d5ff4173a593ff872bd6ebd510a5f6ad599f24eeb467cd1ca51550b7b4'],
  ['half-mix-wet-output', '47d75b999f88f23b2dac0ef066c70bb1c82715c58ab01f397be2d87dcdd21800']
]);

async function listFiles(directory, relativeDirectory = '') {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const relativePath = path.join(relativeDirectory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await listFiles(path.join(directory, entry.name), relativePath));
    } else if (entry.isFile()) {
      files.push(relativePath);
    }
  }
  return files;
}

async function fixtureTreeSha256(directory) {
  const hash = crypto.createHash('sha256');
  const files = await listFiles(directory);
  for (const relativePath of files) {
    hash.update(relativePath.split(path.sep).join('/'));
    hash.update('\0');
    hash.update(await fs.readFile(path.join(directory, relativePath)));
    hash.update('\0');
  }
  return { hash: hash.digest('hex').toUpperCase(), files };
}

function assertReferenceProjection(actual, expected, tolerance, testCase) {
  assert.equal(actual.length, expected.length, `${testCase.id} sample count`);
  let worst = 0;
  let worstIndex = -1;
  for (let index = 0; index < actual.length; ++index) {
    const deviation = Math.abs(actual[index] - expected[index]);
    if (deviation > worst) {
      worst = deviation;
      worstIndex = index;
    }
  }
  assert.ok(
    worst <= tolerance,
    `${testCase.id}: the reference deviates from the frozen projection by ${worst} at ` +
    `channel ${Math.floor(worstIndex / testCase.frames)} frame ` +
    `${worstIndex % testCase.frames}, above the permitted ${tolerance}.`
  );
}

test('Tube Simulator p3-baseline-v1 fixture stays byte-frozen and self-contained', async () => {
  const tree = await fixtureTreeSha256(fixtureRoot);
  assert.equal(tree.hash, EXPECTED_FIXTURE_TREE_SHA256);
  assert.equal(tree.files.filter(file => /^golden[\\/]case-\d+\.json$/.test(file)).length, 13);
  assert.equal(tree.files.filter(file => /^golden[\\/]case-\d+\.f32$/.test(file)).length, 13);

  const manifestNames = [
    'standard-oracle-v1.json',
    'two-rate-contract-v1.json',
    'torture-oracle-v1.json'
  ];
  for (const manifestName of manifestNames) {
    const manifest = JSON.parse(
      await fs.readFile(path.join(goldenRoot, manifestName), 'utf8')
    );
    assert.equal(
      manifest.oracle.manifest,
      'tests/fixtures/tube-simulator/p3-baseline-v1/oracle/build-manifest.json'
    );
    assert.equal(
      manifest.oracle.source,
      'tests/fixtures/tube-simulator/p3-baseline-v1/oracle/path2-shape.cpp'
    );
    assert.equal(
      manifest.oracle.wasm,
      'tests/fixtures/tube-simulator/p3-baseline-v1/oracle/path2-shape.wasm'
    );
  }

  const standardManifest = JSON.parse(
    await fs.readFile(path.join(goldenRoot, 'standard-oracle-v1.json'), 'utf8')
  );
  assert.equal(
    standardManifest.caseMatrix.path,
    'tests/fixtures/tube-simulator/p3-baseline-v1/cases.json'
  );
  assert.equal(standardManifest.cases.length, 13);
});

test('Tube Simulator production projection contains only the eight permitted legacy cases', async () => {
  const standardManifest = JSON.parse(
    await fs.readFile(path.join(goldenRoot, 'standard-oracle-v1.json'), 'utf8')
  );
  const selected = selectTubeStandardProductionCases(standardManifest.cases);
  assert.deepEqual(
    selected.map(testCase => testCase.id),
    TUBE_STANDARD_PRODUCTION_CASE_IDS
  );
  assert.deepEqual(
    standardManifest.cases
      .map(testCase => testCase.id)
      .filter(id => !TUBE_STANDARD_PRODUCTION_CASE_IDS.includes(id)),
    [
      'maximum-drive-12ax7',
      'upper-range-corners',
      'tube-12au7-reset-event',
      'non-reset-parameter-event',
      'tube-reset-event'
    ]
  );
});

test('Tube Simulator Phase A reference preserves the eight permitted P3 projections',
  async () => {
    const standardManifest = JSON.parse(
      await fs.readFile(path.join(goldenRoot, 'standard-oracle-v1.json'), 'utf8')
    );
    const selected = selectTubeStandardProductionCases(standardManifest.cases);
    const { tolerance } = await readParamsSchema(
      path.join(fixtureRoot, 'params.json')
    );

    for (const testCase of selected) {
      // The P3 baseline is the legacy line amplifier, so the projection names the
      // output stage rather than inheriting the current product default.
      const adaptedCase = {
        ...testCase,
        params: { ...testCase.params, iv: 1, nf: 0, os: 'Line' }
      };
      const seed = BigInt(testCase.seed);
      const input = generateStimulus({
        id: testCase.stimulus,
        sampleRate: testCase.sampleRate,
        frames: testCase.frames,
        channels: testCase.channels,
        caseIndex: testCase.caseIndex,
        seed
      });
      const expected = await readFloat32File(
        path.join(goldenRoot, testCase.committedGolden.binary),
        testCase.committedGolden.floats
      );
      const actual = (await executeReferenceCase(
        'TubeSimulatorPlugin',
        { ...adaptedCase, seed },
        input,
        { repoRoot }
      )).output;

      assertReferenceProjection(actual, expected, tolerance.abs, testCase);
    }
  });

test('Tube Simulator production kernels preserve the eight P3 projections',
  async () => {
    const standardManifest = JSON.parse(
      await fs.readFile(path.join(goldenRoot, 'standard-oracle-v1.json'), 'utf8')
    );
    const selected = selectTubeStandardProductionCases(standardManifest.cases);
    const schema = await readParamsSchema(
      path.join(repoRoot, 'dsp/plugins/saturation/tube_simulator/params.json')
    );
    const { tolerance } = await readParamsSchema(path.join(fixtureRoot, 'params.json'));
    const executions = [
      ['WASM baseline', options => runWasmCase({ ...options, variant: 'baseline' })],
      ['WASM SIMD', options => runWasmCase({ ...options, variant: 'simd' })]
    ];
    const nativeRunner = process.env.ET_TUBE_NATIVE_RUNNER;
    if (nativeRunner) {
      executions.push([
        'native',
        options => runNativeCase({ ...options, runnerPath: nativeRunner })
      ]);
    }

    for (const testCase of selected) {
      // The P3 baseline is the legacy line amplifier, so the projection names the
      // output stage rather than inheriting the current product default.
      const adaptedCase = {
        ...testCase,
        params: { ...testCase.params, iv: 1, nf: 0, os: 'Line' }
      };
      const seed = BigInt(testCase.seed);
      const input = generateStimulus({
        id: testCase.stimulus,
        sampleRate: testCase.sampleRate,
        frames: testCase.frames,
        channels: testCase.channels,
        caseIndex: testCase.caseIndex,
        seed
      });
      const expected = await readFloat32File(
        path.join(goldenRoot, testCase.committedGolden.binary),
        testCase.committedGolden.floats
      );

      for (const [label, execute] of executions) {
        const actual = await execute({
          type: 'TubeSimulatorPlugin',
          testCase: { ...adaptedCase, seed },
          input,
          schema,
          repoRoot
        });
        assertReferenceProjection(actual, expected, tolerance.abs, testCase);
        const hash = crypto.createHash('sha256').update(actual).digest('hex');
        assert.equal(hash, productionProjectionHashes.get(testCase.id), `${testCase.id} (${label})`);
      }
    }
  });

test('Tube Simulator frozen oracle verifies from a fixture-only checkout root', async () => {
  const temporaryRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), 'effetune-tube-p3-baseline-v1-')
  );
  const canonicalRoot = await fs.realpath(temporaryRoot);
  const isolatedFixtureRoot = path.join(canonicalRoot, fixtureRelativeRoot);
  try {
    await fs.mkdir(path.dirname(isolatedFixtureRoot), { recursive: true });
    await fs.cp(fixtureRoot, isolatedFixtureRoot, { recursive: true });

    const standard = await verifyTubeStandardGoldens({ repoRoot: canonicalRoot });
    const twoRate = await verifyTubeTwoRateGoldens({ repoRoot: canonicalRoot });
    const torture = await verifyTubeTortureOracleFixture({ repoRoot: canonicalRoot });

    assert.equal(standard.caseCount, 13);
    assert.equal(twoRate.vectorCount, 11);
    assert.equal(torture.descriptor.floats, 6144);
  } finally {
    await fs.rm(canonicalRoot, { recursive: true, force: true });
  }
});
