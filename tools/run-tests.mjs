import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function toRepoPath(filePath) {
  return path.relative(repoRoot, filePath).split(path.sep).join('/');
}

function normalizeRepoPath(filePath) {
  return filePath.replace(/\\/g, '/');
}

function collectFiles(directory, extension) {
  if (!fs.existsSync(directory)) return [];

  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(entryPath, extension));
    } else if (entry.name.endsWith(extension)) {
      files.push(toRepoPath(entryPath));
    }
  }
  return files.sort();
}

function collectTestFiles(directory, extension) {
  return collectFiles(directory, extension);
}

function collectCoverageIncludeArgs(directory, { exclude = [] } = {}) {
  // Keep the same file selection without exceeding Windows' command-line limit.
  return [
    ...['js', 'cjs', 'mjs'].map(extension =>
      `--test-coverage-include=${toRepoPath(directory)}/**/*.${extension}`),
    ...exclude.map(file => `--test-coverage-exclude=${normalizeRepoPath(file)}`)
  ];
}

function runNodeTestPhase(name, args, env = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, ...env }
  });

  if (result.status !== 0) {
    console.error(`${name} failed.`);
    process.exit(result.status ?? 1);
  }
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function checkTestTitles(testFiles) {
  const titlePattern = /\btest\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  const bannedTerms = [
    /\bcover(?:s|ed|age|ing)?\b/i,
    /\bbranch(?:es)?\b/i,
    /\bremaining\b/i,
    /\buncovered\b/i
  ];
  const violations = [];

  for (const testFile of testFiles) {
    const absolutePath = path.join(repoRoot, testFile);
    const source = fs.readFileSync(absolutePath, 'utf8');
    for (const match of source.matchAll(titlePattern)) {
      const title = match[2];
      if (bannedTerms.some(term => term.test(title))) {
        violations.push({
          file: testFile,
          line: lineNumberAt(source, match.index),
          title
        });
      }
    }
  }

  if (violations.length > 0) {
    console.error('Test title quality check failed. Name tests after observable behavior, not coverage targets:');
    for (const violation of violations) {
      console.error(`- ${violation.file}:${violation.line} "${violation.title}"`);
    }
    process.exit(1);
  }
}

function checkTestSourceHygiene(testFiles) {
  const bannedPatterns = [
    {
      pattern: /\bconsole\.(?:error|warn|log)\s*=/g,
      reason: 'inject console behavior through the test harness instead of mutating the global console'
    },
    {
      pattern: /\b(?:test|describe|it)\.(?:only|skip)\b/g,
      reason: 'do not commit focused or skipped tests'
    },
    {
      pattern: /node:coverage ignore/g,
      reason: 'do not hide test code from coverage'
    }
  ];
  const violations = [];

  for (const testFile of testFiles) {
    const absolutePath = path.join(repoRoot, testFile);
    const source = fs.readFileSync(absolutePath, 'utf8');
    for (const { pattern, reason } of bannedPatterns) {
      for (const match of source.matchAll(pattern)) {
        violations.push({
          file: testFile,
          line: lineNumberAt(source, match.index),
          match: match[0],
          reason
        });
      }
    }
  }

  if (violations.length > 0) {
    console.error('Test source hygiene check failed:');
    for (const violation of violations) {
      console.error(`- ${violation.file}:${violation.line} "${violation.match}" - ${violation.reason}`);
    }
    process.exit(1);
  }
}

const cjsTests = collectTestFiles(path.join(repoRoot, 'tests/cjs'), '.test.cjs');
const allEsmTests = collectTestFiles(path.join(repoRoot, 'tests/esm'), '.test.mjs');
const playwrightImportPattern = /(?:from\s+['"]playwright['"]|import\(\s*['"]playwright['"]\s*\))/;
const playwrightElectronImportPattern =
  /import\s*\{[^}]*\b_electron\b[^}]*\}\s*from\s+['"]playwright['"]/;
const esmTestSources = new Map(allEsmTests.map(file =>
  [file, fs.readFileSync(path.join(repoRoot, file), 'utf8')]));
// Tests that launch Electron through Playwright need the Electron runtime and a
// display, which the ubuntu `test:browser` CI jobs do not provide. They run on
// the Windows build job through `npm run test:rolling-pcm:electron` so the
// Round 2 continuity (cell A) and process-memory (cell B) evidence stays on one runner.
// Electron tests can import the launcher through a shared fixture.
const electronTests = allEsmTests.filter(file => file.endsWith('-electron-browser.test.mjs') ||
  playwrightElectronImportPattern.test(esmTestSources.get(file)));
const electronTestSet = new Set(electronTests);
const browserTests = allEsmTests.filter(file => electronTestSet.has(file) ||
  playwrightImportPattern.test(esmTestSources.get(file)));
const browserTestSet = new Set(browserTests);
// The accelerated rolling soak runs for about a minute; keep it on its own
// script (`npm run test:rolling-pcm:endurance`) instead of the browser gate.
const enduranceTests = ['tests/esm/rolling-pcm-endurance-browser.test.mjs'];
const missingEnduranceTests = enduranceTests.filter(file => !allEsmTests.includes(file));
if (missingEnduranceTests.length > 0) {
  console.error('Endurance test files listed in tools/run-tests.mjs were not found:');
  for (const testFile of missingEnduranceTests) console.error(`- ${testFile}`);
  process.exit(1);
}
const enduranceTestSet = new Set(enduranceTests);
const ordinaryBrowserTests = browserTests.filter(file =>
  !electronTestSet.has(file) && !enduranceTestSet.has(file));
const performanceTests = [
  'tests/esm/measurement-dsp-performance.test.mjs',
  'tests/esm/room-eq-performance.test.mjs',
  'tests/esm/speaker-distortion-correction-performance.test.mjs',
  'tests/esm/spectrum-overlay-analyze.test.mjs',
  'tests/esm/spectrum-overlay-worklet.test.mjs'
];
const performanceTestSet = new Set(performanceTests);
// This DOM stress test runs in its own process because the shared Node test process
// can exhaust memory. The file requires an explicit isolated-run opt-in.
const isolatedTests = ['tests/esm/pipeline-analyzer-ui.test.mjs'];
const isolatedTestSet = new Set(isolatedTests);
// Preset calibration re-renders every shipped Tube Simulator preset after a long
// settling interval. Keep that release-time audit available through
// `npm run test:tube-calibration`, but do not put it on the default test/verify path.
const presetCalibrationTests = [
  'tests/esm/dsp-tube-simulator-listening-presets-v1.test.mjs'
];
const presetCalibrationTestSet = new Set(presetCalibrationTests);
// Builds write generated output and evaluate time-limited scripts. Run them
// serially outside the parallel functional tests.
const buildTests = [
  'tests/esm/dsp-build-command.test.mjs',
  'tests/esm/oss-distribution-notices.test.mjs'
];
const buildTestSet = new Set(buildTests);
const automationContractTests = [
  'tools/dsp-parity/automation-mixed.test.mjs',
  'dsp/plugins/reverb/ir_reverb/automation_test.mjs'
];
const esmTests = allEsmTests
  .filter(file =>
    !browserTestSet.has(file) &&
    !performanceTestSet.has(file) &&
    !isolatedTestSet.has(file) &&
    !presetCalibrationTestSet.has(file) &&
    !buildTestSet.has(file));
const cjsCoverageIncludes = collectCoverageIncludeArgs(path.join(repoRoot, 'electron'), {
  exclude: ['electron/main.js']
});
const esmCoverageIncludes = collectCoverageIncludeArgs(path.join(repoRoot, 'js'), {
  // The Worker entry/runtime, shared catalog core, and OPFS SQLite repository/OO1
  // bridge have Worker contracts covered by browser and Electron verification.
  // The rolling PCM decoder Worker entry is partially exercised from Node by the
  // protocol test, but its Worker runtime contract is covered by the browser and
  // Electron tests and the Node portion cannot reach the 90% thresholds.
  // The visualizer's GPU drawing modules need WebGL or WebGPU. The visualizer browser
  // tests cover their pictures; the analysis that feeds them stays in this gate.
  exclude: [
    // Upstream bundles are verified by their integration contracts, not Node
    // coverage of their initialization paths (for example the SQLite WASM loader).
    'js/vendor/**',
    'js/library/repository/sqlite-oo1-adapter.js',
    'js/library/repository/web-catalog-repository.js',
    'js/library/repository/web-catalog-worker.js',
    'js/library/repository/web-sqlite-runtime.js',
    'js/library/repository/catalog-runtime-core.js',
    'js/ui/audio-player/rolling-pcm-worker-entry.js',
    'js/visualizer/visualizer-3d-display.js',
    'js/visualizer/visualizer-3d-field.js',
    'js/visualizer/visualizer-drums-renderer.js',
    'js/visualizer/visualizer-gl-parts.js',
    'js/visualizer/visualizer-hdr.js'
  ]
});
const coverageThresholdArgs = [
  '--test-coverage-lines=90',
  '--test-coverage-functions=90',
  '--test-coverage-branches=80'
];

if (cjsTests.length === 0 && esmTests.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

const allTests = [
  ...cjsTests,
  ...esmTests,
  ...browserTests,
  ...presetCalibrationTests,
  ...automationContractTests,
  ...buildTests,
  ...performanceTests
];
checkTestTitles(allTests);
checkTestSourceHygiene(allTests);

const misclassifiedBrowserTests = browserTests.filter(file => !file.endsWith('-browser.test.mjs'));
if (misclassifiedBrowserTests.length > 0) {
  console.error('Playwright tests must use the *-browser.test.mjs suffix:');
  for (const testFile of misclassifiedBrowserTests) console.error(`- ${testFile}`);
  process.exit(1);
}

if (process.argv.includes('--browser')) {
  if (ordinaryBrowserTests.length === 0) {
    console.error('No browser test files found.');
    process.exit(1);
  }
  runNodeTestPhase('Browser tests', [
    '--test',
    '--test-concurrency=1',
    ...ordinaryBrowserTests
  ]);
  process.exit(0);
}

if (process.argv.includes('--electron')) {
  if (electronTests.length === 0) {
    console.error('No Electron test files found.');
    process.exit(1);
  }
  runNodeTestPhase('Electron tests', [
    '--test',
    '--test-concurrency=1',
    ...electronTests
  ]);
  process.exit(0);
}

if (cjsTests.length > 0) {
  runNodeTestPhase('CommonJS tests', [
    '--test',
    '--experimental-test-coverage',
    ...cjsCoverageIncludes,
    ...coverageThresholdArgs,
    ...cjsTests
  ]);
}

if (esmTests.length > 0) {
  runNodeTestPhase('ES module tests', [
    '--test',
    '--experimental-test-coverage',
    ...esmCoverageIncludes,
    ...coverageThresholdArgs,
    ...esmTests
  ]);
}

runNodeTestPhase('Build tests', [
  '--test',
  '--test-concurrency=1',
  ...buildTests
]);

runNodeTestPhase('DSP automation contract tests', [
  '--test',
  ...automationContractTests
]);

runNodeTestPhase('Pipeline Analyzer UI tests', [
  '--test',
  ...isolatedTests
], {
  EFFETUNE_RUN_PIPELINE_ANALYZER_UI_TEST: '1'
});

runNodeTestPhase('Performance tests', [
  '--test',
  '--test-concurrency=1',
  ...performanceTests
]);
