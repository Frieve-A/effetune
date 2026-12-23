import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { sourceDigestInputPaths } from '../../scripts/build-dsp-wasm.mjs';
import { openHomeSidecarBuildContract } from '../../scripts/build-openhome-sidecar.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const nativePackageBuildContracts = [
  { name: 'OpenHome', script: 'build:openhome-sidecar', ...openHomeSidecarBuildContract },
  {
    name: 'AirPlay', script: 'build:airplay-receiver',
    output: 'out/native/airplay-receiver/win32-x64',
    producer: 'scripts/build-airplay-receiver.mjs',
    inputs: [
      'native/airplay-receiver/CMakeLists.txt',
      'native/airplay-receiver/dependencies.lock.json',
      'native/airplay-receiver/package-probe.c',
      'native/airplay-receiver/THIRD_PARTY_NOTICES.txt',
      'native/airplay-receiver/README.md',
      'native/airplay-receiver/BUILD-POSIX.md',
      'native/airplay-receiver/licenses/Apache-2.0.txt',
      'native/airplay-receiver/licenses/Apple-BSD-3-Clause.txt',
      'scripts/airplay/build-posix.mjs',
      'tools/openhome-linux-provenance.mjs',
      'tools/verify-airplay-package.mjs',
      'electron/airplay-discovery-installer.nsi'
    ]
  },
  {
    name: 'Renderer power', script: 'build:renderer-power',
    output: path.posix.join('out/native/renderer-power/win32-x64', 'effetune-renderer-power.exe'),
    producer: 'scripts/build-renderer-power.mjs',
    inputs: ['native/renderer-power/renderer-power.cpp']
  },
  ...['effetune-audio-engine.exe', 'effetune-audio-engine-v3.exe'].map(executable => ({
    name: executable,
    script: 'build:audio-engine',
    output: path.posix.join('out/native/audio-engine/win32-x64', executable),
    producer: 'scripts/build-audio-engine.mjs',
    inputs: ['native/audio-engine/CMakeLists.txt', 'native/audio-engine/app/entry.cpp',
      'native/audio-engine/THIRD_PARTY_NOTICES.txt', 'tools/verify-audio-engine-package.mjs']
  })),
  {
    name: 'External plug-in host', script: 'build:audio-engine',
    output: path.posix.join('out/native/audio-engine/win32-x64', 'effetune-plugin-host.exe'),
    producer: 'scripts/build-audio-engine.mjs',
    inputs: ['native/audio-engine/plugin-host/CMakeLists.txt', 'native/audio-engine/plugin-host/main.cpp',
      'native/audio-engine/THIRD_PARTY_NOTICES.txt', 'tools/verify-audio-engine-package.mjs']
  }
];

// Copied from the ASIO SDK only when the engine is built with ASIO, so the package lists it as an optional app file.
const asioLogoContract = {
  producer: 'scripts/build-audio-engine.mjs',
  output: path.posix.join('out/native/audio-engine/win32-x64', 'asio-compatible-logo.png')
};

const assetBuildContracts = [{
  producer: 'scripts/build-android-assets.mjs',
  output: path.posix.join('out/android/assets/licenses', 'pffft-LICENSE.txt'),
  input: 'dsp/vendor/pffft/LICENSE.txt'
}, {
  producer: 'scripts/build-android-assets.mjs',
  output: path.posix.join('out/android/assets/licenses', 'openhome-NOTICE.txt'),
  input: 'native/openhome-sidecar/THIRD_PARTY_NOTICES.txt'
}, {
  producer: 'scripts/build-android-assets.mjs',
  output: path.posix.join('out/android/assets/licenses', 'qrcode-generator-NOTICE.txt'),
  input: 'electron/THIRD_PARTY_NOTICES.txt',
  noticeSection: 'qrcode-generator'
}];

// A shipped file must never depend on a path that happens to exist on the
// developer's machine but would be absent from a clean checkout. Such a
// dependency leaves every local run green while every CI job fails, and because
// gitignored files appear in neither `git status` nor `git diff`, review cannot
// see it. This gate makes the whole class mechanically detectable.

const SCANNED_DIRECTORIES = ['scripts/', 'tools/', 'tests/esm/', 'tests/cjs/'];
const SCANNED_EXTENSIONS = ['.mjs', '.js', '.cjs'];
const SCANNED_FILES = ['dsp/CMakeLists.txt', 'package.json'];

// Referenced by name only as an artifact that must be ABSENT from shipped
// output: `tools/verify-dsp-package.mjs` asserts the packaged application does
// not contain it, and `tests/esm/service-worker.test.mjs` asserts the precache
// manifest omits it (writing it into a temporary fixture root, not the repo).
// It is declared ignored by the tracked `plugins/dsp/.gitignore`, is produced
// only by a local debug build, and is never read as an input.
const ABSENCE_ONLY_REFERENCES = new Set([
  'plugins/dsp/effetune-dsp.debug.wasm'
]);

// Path-like string literals. The alternations are unambiguous, so these cannot
// backtrack catastrophically on the large sources in the scan set.
const STRING_LITERAL_PATTERNS = [
  /'((?:[^'\\\n]|\\.)*)'/g,
  /"((?:[^"\\\n]|\\.)*)"/g,
  /`((?:[^`\\$\n]|\\.)*)`/g
];
const CMAKE_SOURCE_DIRECTORY_PATTERN =
  /\$\{CMAKE_CURRENT_SOURCE_DIR\}\/[^\s"'();$]+/g;
const CMAKE_SOURCE_DIRECTORY_TOKEN = '${CMAKE_CURRENT_SOURCE_DIR}';
const NAMED_EXTENSION_PATTERN = /\/[^/]*\.[A-Za-z0-9_+-]{1,10}$/;
const WINDOWS_ROOT_PATTERN = /^[A-Za-z]:\//;
const URL_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

function gitFiles(args) {
  const result = spawnSync('git', ['ls-files', '-z', ...args], {
    windowsHide: true,
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });
  assert.equal(result.status, 0, `git ls-files failed: ${result.stderr}`);
  return new Set(result.stdout.split('\0').filter(Boolean));
}

function gitTrackedFiles() {
  return gitFiles([]);
}

// Pre-commit verification runs before staging. Include non-ignored additions so
// a new tracked source can satisfy another new reference while both remain
// visible to review; ignored build products remain excluded.
function gitReviewableFiles() {
  return new Set([...gitFiles(['--cached', '--others', '--exclude-standard'])]
    .filter(existingRepositoryFile));
}

function scannedSources(tracked) {
  return [...tracked]
    .filter(file =>
      SCANNED_FILES.includes(file) ||
      (SCANNED_DIRECTORIES.some(directory => file.startsWith(directory)) &&
        SCANNED_EXTENSIONS.some(extension => file.endsWith(extension))))
    .sort();
}

export function rawReferences(relativeFile, source) {
  const raw = [];
  if (relativeFile.endsWith('CMakeLists.txt') || relativeFile.endsWith('.cmake')) {
    for (const match of source.matchAll(CMAKE_SOURCE_DIRECTORY_PATTERN)) {
      raw.push(match[0]);
    }
    for (const match of source.matchAll(STRING_LITERAL_PATTERNS[1])) {
      raw.push(match[1]);
    }
    return raw;
  }
  for (const pattern of STRING_LITERAL_PATTERNS) {
    for (const match of source.matchAll(pattern)) raw.push(match[1]);
  }
  return raw;
}

// Returns the repository-relative path a reference denotes, or null when the
// reference is not a usable repository path (a glob, a template, a URL, an
// absolute or out-of-tree location, or a bare name without a directory).
export function resolveReference(relativeFile, rawValue) {
  const normalized = rawValue
    .replaceAll('\\', '/')
    .replaceAll(CMAKE_SOURCE_DIRECTORY_TOKEN, path.posix.dirname(relativeFile))
    .replace(/\/{2,}/gu, '/');
  if (normalized.includes('${') || normalized.includes('*') ||
    normalized.includes('?')) {
    return null;
  }
  if (!normalized.includes('/')) return null;
  if (!NAMED_EXTENSION_PATTERN.test(normalized)) return null;
  if (normalized.startsWith('/') || WINDOWS_ROOT_PATTERN.test(normalized)) {
    return null;
  }
  if (URL_SCHEME_PATTERN.test(normalized)) return null;
  const base = normalized.startsWith('.')
    ? path.posix.dirname(relativeFile)
    : '.';
  const resolved = path.posix.normalize(path.posix.join(base, normalized));
  if (resolved.startsWith('..') || resolved.startsWith('/')) return null;
  return resolved;
}

export function findUntrackedReferences({
  files, readSource, fileExists, isTracked, isGeneratedOutput = () => false
}) {
  const violations = [];
  for (const file of files) {
    const seen = new Set();
    for (const raw of rawReferences(file, readSource(file))) {
      const resolved = resolveReference(file, raw);
      if (resolved === null || seen.has(resolved)) continue;
      seen.add(resolved);
      if (ABSENCE_ONLY_REFERENCES.has(resolved)) continue;
      if (!fileExists(resolved)) continue;
      if (isTracked(resolved)) continue;
      if (isGeneratedOutput(file, resolved)) continue;
      violations.push(`${file} -> ${resolved}`);
    }
  }
  return violations.sort();
}

function existingRepositoryFile(relativePath) {
  const absolute = path.join(repoRoot, ...relativePath.split('/'));
  try {
    return fs.statSync(absolute).isFile();
  } catch {
    return false;
  }
}

function isGeneratedBuildOutputReference(file, candidate) {
  return [...nativePackageBuildContracts, asioLogoContract].some(contract => candidate === contract.output &&
    (file === 'package.json' || file === contract.producer)) ||
    assetBuildContracts.some(contract => file === contract.producer && candidate === contract.output);
}

test('review-visible scripts, tools, and tests reference no hidden repository file', () => {
  const tracked = gitTrackedFiles();
  const reviewable = gitReviewableFiles();
  const files = scannedSources(reviewable);
  assert.ok(files.length > 100, `scan set unexpectedly small: ${files.length}`);
  assert.ok(files.includes('dsp/CMakeLists.txt'));
  assert.ok(files.includes('package.json'));

  const violations = findUntrackedReferences({
    files,
    readSource: file => fs.readFileSync(path.join(repoRoot, file), 'utf8'),
    fileExists: existingRepositoryFile,
    isTracked: candidate => reviewable.has(candidate),
    isGeneratedOutput: isGeneratedBuildOutputReference
  });
  assert.deepEqual(
    violations,
    [],
    'shipped files must not depend on paths missing from a clean checkout:\n' +
      violations.map(violation => `  ${violation}`).join('\n')
  );

  for (const reference of ABSENCE_ONLY_REFERENCES) {
    assert.equal(
      tracked.has(reference),
      false,
      `${reference} is now tracked; drop it from ABSENCE_ONLY_REFERENCES`
    );
  }
});

test('generated assets use review-visible inputs and their declared producer', () => {
  const reviewable = gitReviewableFiles();
  for (const contract of assetBuildContracts) {
    assert.ok(reviewable.has(contract.producer));
    assert.ok(reviewable.has(contract.input));
    assert.equal(reviewable.has(contract.output), false);
    const producer = fs.readFileSync(path.join(repoRoot, contract.producer), 'utf8');
    if (contract.noticeSection) {
      assert.ok(producer.includes(`const notices = await readFile(path.join(root, '${contract.input}'), 'utf8');`));
      assert.ok(producer.includes(String.raw`const qrNotice = notices.split(/\r?\n(?=[^\r\n]+\r?\n-+\r?\n)/).find(section => section.startsWith('${contract.noticeSection} '));`));
      assert.ok(producer.includes(`await writeFile(path.join(root, '${contract.output}'), qrNotice);`));
    } else {
      assert.ok(producer.includes(`await cp(path.join(root, '${contract.input}'), path.join(root, '${contract.output}'));`),
        `${contract.producer} must copy its declared input to its declared output`);
    }
  }
});

test('native package inputs are produced from review-visible sources before packaging', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const tracked = gitTrackedFiles();
  const reviewable = gitReviewableFiles();
  const resources = packageJson.build?.win?.extraResources ?? [];
  const windowsPackageScripts = ['build', 'build:portable', 'build:installer', 'pack', 'pack:win', 'pack:ecs:win', 'dist'];

  for (const contract of nativePackageBuildContracts) {
    const withinOutput = candidate => candidate === contract.output || candidate.startsWith(`${contract.output}/`);
    assert.equal([...tracked].some(withinOutput), false, `${contract.name} generated output must not be tracked`);
    assert.equal([...reviewable].some(withinOutput), false, `${contract.name} generated output must remain ignored`);
    const ignored = spawnSync('git', ['check-ignore', '--no-index', '--quiet', contract.output], {
      cwd: repoRoot, windowsHide: true, encoding: 'utf8'
    });
    assert.equal(ignored.status, 0, `${contract.name} generated output must be ignored: ${ignored.stderr}`);
    for (const input of [contract.producer, ...contract.inputs]) {
      assert.equal(reviewable.has(input), true, `${contract.name} build input must be visible for review: ${input}`);
    }
    assert.equal(packageJson.scripts[contract.script], `node ${contract.producer}`,
      'the package producer must invoke the canonical native build script');
    assert.equal(resources.filter(resource => resource.from === contract.output).length, 1,
      `the Windows package must contain exactly one canonical ${contract.name} output`);
    for (const scriptName of windowsPackageScripts) {
      const command = packageJson.scripts[scriptName];
      const producerIndex = command.indexOf(`npm run ${contract.script}`);
      const packager = scriptName === 'pack:ecs:win' ? 'node scripts/pack-ecs.mjs' : 'electron-builder';
      const builderIndex = command.indexOf(packager);
      assert.ok(producerIndex >= 0 && builderIndex > producerIndex,
        `${scriptName} must build ${contract.name} before ${packager}`);
    }
  }
  for (const resource of resources) {
    if (nativePackageBuildContracts.some(contract => resource.from === contract.output)) continue;
    assert.equal(reviewable.has(resource.from), true,
      `non-generated package resource must be visible for review: ${resource.from}`);
  }
});

test('the generated-output exemption is limited to its package and producer', () => {
  const generated = openHomeSidecarBuildContract.output;
  const airPlayGeneratedFile = `${nativePackageBuildContracts[1].output}/runtime-manifest.json`;
  const unrelatedOutput = 'out/native/unrelated/hidden.json';
  const assets = assetBuildContracts.map(contract => contract.output);
  const unexpectedInputs = [generated, airPlayGeneratedFile, unrelatedOutput, ...assets];
  const present = new Set(unexpectedInputs);
  const sources = new Map([
    ['package.json', `{"from":"${generated}"}`],
    [openHomeSidecarBuildContract.producer, `const output = '${generated}';`],
    [assetBuildContracts[0].producer, assets.map(output => `'${output}'`).join('\n')],
    ['tools/unrelated.mjs', unexpectedInputs.map(input => `'${input}'`).join('\n')]
  ]);

  const violations = findUntrackedReferences({
    files: [...sources.keys()],
    readSource: file => sources.get(file),
    fileExists: candidate => present.has(candidate),
    isTracked: () => false,
    isGeneratedOutput: isGeneratedBuildOutputReference
  });

  assert.deepEqual(violations, unexpectedInputs
    .map(candidate => `tools/unrelated.mjs -> ${candidate}`).sort());
});

test('the DSP wasm source digest reads only review-visible repository files', () => {
  const reviewable = gitReviewableFiles();
  const inputs = sourceDigestInputPaths();
  assert.ok(inputs.length > 0);
  const hidden = inputs.filter(input => !reviewable.has(input));
  assert.deepEqual(
    hidden,
    [],
    `build:dsp reads files hidden from pre-staging review:\n${hidden.join('\n')}`
  );
});

test('the reference scan flags an existing repository file that git does not track', () => {
  const sources = new Map([
    ['tools/example.mjs', [
      "import helper from '../tests/tools/local-only.mjs';",
      "const tracked = 'tests/esm/app.test.mjs';",
      "const glob = 'tests/esm/*.test.mjs';",
      "const missing = 'tests/tools/never-existed.mjs';",
      'export { helper, tracked, glob, missing };'
    ].join('\n')],
    ['dsp/CMakeLists.txt', [
      'add_custom_target(demo COMMAND node ' +
        '${CMAKE_CURRENT_SOURCE_DIR}/../tests/tools/local-only.mjs)'
    ].join('\n')]
  ]);
  const present = new Set([
    'tests/tools/local-only.mjs',
    'tests/esm/app.test.mjs'
  ]);
  const tracked = new Set(['tests/esm/app.test.mjs']);

  const violations = findUntrackedReferences({
    files: [...sources.keys()],
    readSource: file => sources.get(file),
    fileExists: candidate => present.has(candidate),
    isTracked: candidate => tracked.has(candidate)
  });

  assert.deepEqual(violations, [
    'dsp/CMakeLists.txt -> tests/tools/local-only.mjs',
    'tools/example.mjs -> tests/tools/local-only.mjs'
  ]);
});
