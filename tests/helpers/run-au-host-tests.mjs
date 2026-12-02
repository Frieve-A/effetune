import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rename, rm, utimes } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { builtExecutableDirectory, requireExecutableEnv } from '../../tools/audio-engine-session.mjs';
import { appleAuClasses, auFixtureClasses, findBuiltFixture } from './native-plugin-fixtures.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url));
const { values } = parseArgs({ options: {
  electron: { type: 'boolean' },
  bundle: { type: 'string' },
  effect: { type: 'string' },
  instrument: { type: 'string' },
} });

assert.equal(process.platform, 'darwin', 'Audio Unit integration tests require macOS.');
const external = Boolean(values.bundle);
assert.ok(external ? values.effect && values.instrument : !values.effect && !values.instrument,
  'Provide --bundle, --effect and --instrument together.');
const classes = external ? { gain: values.effect, instrument: values.instrument } : auFixtureClasses;
const ids = Object.values(classes);
assert.ok(ids.every(cid => /^[0-9A-F]{24}$/.test(cid)), 'Audio Unit class IDs must use 24 uppercase hex digits.');
const bundle = external ? resolve(values.bundle) : findBuiltFixture('au-test-plugins/effetune-test.component');
assert.ok(bundle, 'Build the native audio engine and its tests first.');

const host = join(builtExecutableDirectory(), 'effetune-plugin-host');
async function registry() {
  const { stdout } = await exec(host, ['--scan-au'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  const scan = JSON.parse(stdout);
  assert.equal(scan.ok, true, 'Audio Unit registry scan failed.');
  return scan.classes;
}

async function waitForRegistration(present) {
  const deadline = performance.now() + 45_000;
  let visible;
  do {
    visible = new Set((await registry()).map(unit => unit.cid));
    if (ids.every(cid => visible.has(cid) === present)) return;
    await delay(600);
  } while (performance.now() < deadline);
  assert.fail(`Audio Unit ${present ? 'registration' : 'removal'} did not reach the system registry: ${
    ids.filter(cid => visible.has(cid) !== present).join(', ')}`);
}

const before = await registry();
assert.ok(before.some(unit => unit.cid === appleAuClasses.delay), 'Apple AUDelay must be registered.');
assert.ok(ids.every(cid => !before.some(unit => unit.cid === cid)), 'A component with a test class ID is already registered.');
const components = join(homedir(), 'Library', 'Audio', 'Plug-Ins', 'Components');
await mkdir(components, { recursive: true });
const temporary = await realpath(await mkdtemp(join(tmpdir(), 'effetune-au-')));
const staged = join(temporary, 'fixture.component');
const installed = join(components, `${basename(temporary)}.component`);
let registered = false;
let interrupted = false;
let child;
function onSignal(signal) { interrupted = true; child?.kill(signal); }
const handlers = new Map([['SIGINT', () => onSignal('SIGINT')], ['SIGTERM', () => onSignal('SIGTERM')]]);
for (const [signal, handler] of handlers) process.on(signal, handler);
try {
  await cp(bundle, staged, { recursive: true });
  await rename(staged, installed);
  registered = true;
  const installedAt = new Date();
  await utimes(components, installedAt, installedAt);
  await waitForRegistration(true);
  if (interrupted) throw new Error('Audio Unit testing interrupted.');
  if (!external) {
    const processTest = findBuiltFixture('vst3-process-tests');
    assert.ok(processTest, 'Build the native audio engine tests first.');
    const result = await exec(processTest, [host, '--au'], { timeout: 60_000 });
    process.stdout.write(result.stdout);
  }
  const tests = ['native-plugin-host', 'native-plugin-host-midi', 'native-plugin-host-offline'];
  const run = { classes, external };
  if (values.electron) {
    tests.push('native-plugin-host-electron-browser');
    run.windowProbe = join(temporary, 'au-window-probe');
    await exec('clang++', ['-std=c++17', '-framework', 'AudioToolbox', '-framework', 'CoreGraphics', '-framework', 'CoreFoundation',
      join(root, 'tests/helpers/au-window-probe.cpp'), '-o', run.windowProbe], { timeout: 30_000 });
    if (!external) {
      const { stdout } = await exec(run.windowProbe, ['--apple-cocoa'], { timeout: 15_000 });
      const cocoaEditors = stdout.split('\n').filter(line => /^[0-9A-F]{24}$/.test(line));
      run.appleEditor = cocoaEditors.includes(appleAuClasses.delay) ? appleAuClasses.delay : cocoaEditors[0];
    }
  }
  child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...tests.map(name => `tests/esm/${name}.test.mjs`)], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, [requireExecutableEnv]: '1', EFFETUNE_TEST_AU_CLASSES: JSON.stringify(run) },
  });
  process.exitCode = await new Promise((resolveResult, reject) => {
    child.once('error', reject);
    child.once('close', code => resolveResult(code ?? 1));
  });
} finally {
  for (const [signal, handler] of handlers) process.off(signal, handler);
  try {
    if (registered) {
      await rm(installed, { recursive: true, force: true });
      const removedAt = new Date();
      await utimes(components, removedAt, removedAt);
      await waitForRegistration(false);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
