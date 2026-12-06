import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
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
const launchctl = '/bin/launchctl';
const loginResult = process.env.EFFETUNE_AU_TEST_LOGIN_RESULT;

async function runInLoginSession() {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'effetune-au-session-')));
  const label = `org.effetune.au-test.${basename(scratch)}`;
  const domain = `gui/${process.getuid()}`;
  const job = `${domain}/${label}`;
  const plist = join(scratch, 'job.plist');
  const stdout = join(scratch, 'stdout');
  const stderr = join(scratch, 'stderr');
  const result = join(scratch, 'result');
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    ['PATH', 'HOME', 'PLAYWRIGHT_BROWSERS_PATH', 'ELECTRON_OVERRIDE_DIST_PATH', 'GITHUB_ACTIONS', 'RUNNER_ENVIRONMENT'].includes(name) ||
    name.startsWith('EFFETUNE_')));
  environment.EFFETUNE_AU_TEST_LOGIN_RESULT = result;
  const readIfPresent = path => readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  let loaded = false;
  try {
    const json = join(scratch, 'job.json');
    await writeFile(json, JSON.stringify({ Label: label, WorkingDirectory: process.cwd(),
      ProgramArguments: [process.execPath, ...process.argv.slice(1)],
      EnvironmentVariables: environment, StandardOutPath: stdout, StandardErrorPath: stderr,
    }));
    await exec('/usr/bin/plutil', ['-convert', 'xml1', '-o', plist, json], { timeout: 10_000 });
    await exec(launchctl, ['bootstrap', domain, plist], { timeout: 10_000 });
    loaded = true;
    await exec(launchctl, ['kickstart', job], { timeout: 10_000 });
    const deadline = performance.now() + 300_000;
    do {
      const code = await readIfPresent(result);
      if (code) {
        assert.match(code, /^(?:0|[1-9]\d{0,2})$/, 'The Audio Unit login session returned an invalid exit code.');
        assert.ok(Number(code) <= 255, 'The Audio Unit login session returned an invalid exit code.');
        return Number(code);
      }
      await delay(400, undefined, { signal: controller.signal });
    } while (performance.now() < deadline);
    throw new Error('The Audio Unit test in the macOS login session did not report its result.');
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    try {
      if (loaded) await exec(launchctl, ['bootout', job], { timeout: 10_000 });
    } finally {
      try {
        process.stdout.write(await readIfPresent(stdout));
        process.stderr.write(await readIfPresent(stderr));
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    }
  }
}

async function registry() {
  const { stdout } = await exec(host, ['--scan-au'], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  const scan = JSON.parse(stdout);
  assert.equal(scan.ok, true, 'Audio Unit registry scan failed.');
  return scan.classes;
}

async function refreshNewHostedRegistry() {
  const uid = process.getuid();
  const domain = `gui/${uid}`;
  const service = `${domain}/com.apple.audio.AudioComponentRegistrar`;
  const registrarPid = async () => {
    const { stdout } = await exec(launchctl, ['print', service], { timeout: 8_000 });
    assert.ok(stdout.startsWith(`${service} = {`) && stdout.split('\n').some(line =>
      line.trimStart().startsWith(`domain = ${domain} [`)), 'Unexpected Audio Unit registrar domain.');
    return Number(stdout.match(/^\s*pid = ([1-9]\d*)$/m)?.[1] ?? 0);
  };
  const previousPid = await registrarPid();
  if (!previousPid) return false;
  const { stdout } = await exec('/bin/ps', ['-p', String(previousPid), '-o', 'uid=', '-o', 'comm='], { timeout: 8_000 });
  const [owner, executable] = stdout.trim().split(/\s+/, 2);
  const systemRegistrar = '/System/Library/Frameworks/AudioToolbox.framework/AudioComponentRegistrar';
  assert.ok(owner === String(uid) && executable && await realpath(executable) === await realpath(systemRegistrar),
    'Unexpected Audio Unit registrar owner or executable.');
  if (await registrarPid() !== previousPid) return false;
  // The registrar can ignore SIGTERM. Only restart the verified GUI registrar.
  process.kill(previousPid, 'SIGKILL');
  const deadline = performance.now() + 8_000;
  while (await registrarPid() === previousPid) {
    if (performance.now() >= deadline) throw new Error('The old Audio Unit registrar is still running.');
    await delay(250);
  }
  console.log('Refreshed the hosted runner’s Audio Unit registrar after creating the Components directory.');
  return true;
}

async function runTests() {
  async function reportRegistrationFailure() {
    const account = userInfo();
    const info = join(installed, 'Contents', 'Info.plist');
    const binaries = join(installed, 'Contents', 'MacOS');
    const binaryNames = await readdir(binaries).catch(() => []);
    const componentCodes = [appleAuClasses.delay, ...ids].map(cid => Buffer.from(cid, 'hex').toString('ascii'));
    const probes = [
      ['session', '/bin/launchctl', ['managername']],
      ['consoleOwner', '/usr/bin/stat', ['-f', '%Su', '/dev/console']],
      ['registrar', '/bin/launchctl', ['print', `gui/${account.uid}/com.apple.audio.AudioComponentRegistrar`],
        line => /^\s*(state|domain|pid|last exit code) =/.test(line)],
      ['hostArchitecture', '/usr/bin/file', ['-b', host]],
      ['bundleArchitecture', '/usr/bin/file', binaryNames.map(name => join(binaries, name))],
      ['components', '/usr/bin/plutil', ['-extract', 'AudioComponents', 'json', '-o', '-', info]],
      ['signatureDetails', '/usr/bin/codesign', ['--display', '--verbose=2', installed]],
      ['signature', '/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', installed]],
      ['quarantine', '/usr/bin/xattr', ['-p', 'com.apple.quarantine', installed]],
      ['systemScan', '/usr/bin/auval', ['-a'], line => componentCodes.includes(line.trim().split(/\s+/, 3).join(''))],
      ['registrarLog', '/usr/bin/log', ['show', '--last', '2m', '--info', '--style', 'compact', '--predicate',
        'process == "AudioComponentRegistrar"']],
    ];
    const results = await Promise.all(probes.map(async ([label, program, args, include = () => true]) => {
      try {
        const { stdout, stderr } = await exec(program, args, { timeout: 8_000, maxBuffer: 512 * 1024 });
        return [label, { output: stdout.split('\n').filter(include).join('\n').trim().slice(0, 4096),
          stderr: stderr.trim().slice(0, 1024) }];
      } catch (error) {
        return [label, { code: error.code ?? error.name, signal: error.signal,
          output: String(error.stderr || error.stdout || error.message).trim().slice(0, 4096) }];
      }
    }));
    console.error('Audio Unit registration diagnostics:', JSON.stringify({ architecture: process.arch,
      uid: account.uid, accountHome: account.homedir, testHome: homedir(), installed, createdComponentsDirectory,
      ...Object.fromEntries(results) }, null, 2));
  }

  async function waitForRegistration(present) {
    const deadline = performance.now() + 45_000;
    let visible;
    do {
      if (present && interruption.signal.aborted) throw interruption.signal.reason;
      visible = new Set((await registry()).map(unit => unit.cid));
      if (ids.every(cid => visible.has(cid) === present)) return;
      await delay(600);
    } while (performance.now() < deadline);
    if (present) {
      await reportRegistrationFailure().catch(error => console.error('Audio Unit diagnostics failed:', error.message));
    }
    assert.fail(`Audio Unit ${present ? 'registration' : 'removal'} did not reach the system registry: ${
      ids.filter(cid => visible.has(cid) !== present).join(', ')}`);
  }

  const components = join(homedir(), 'Library', 'Audio', 'Plug-Ins', 'Components');
  const createdComponentsDirectory = Boolean(await mkdir(components, { recursive: true }));
  const hosted = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted';
  // A registrar started before Components existed can keep an incomplete directory watch.
  const refreshed = createdComponentsDirectory && hosted && await refreshNewHostedRegistry().catch(error => {
    console.warn('Audio Unit registrar refresh:', error.message);
    return false;
  });
  let before = await registry();
  if (refreshed) {
    const deadline = performance.now() + 12_000;
    while (!before.some(unit => unit.cid === appleAuClasses.delay) && performance.now() < deadline) {
      await delay(250);
      before = await registry();
    }
  }
  assert.ok(before.some(unit => unit.cid === appleAuClasses.delay), 'Apple AUDelay must be registered.');
  assert.ok(ids.every(cid => !before.some(unit => unit.cid === cid)), 'A component with a test class ID is already registered.');
  const temporary = await realpath(await mkdtemp(join(tmpdir(), 'effetune-au-')));
  const staged = join(temporary, 'fixture.component');
  const installed = join(components, `${basename(temporary)}.component`);
  let registered = false;
  const interruption = new AbortController();
  let child;
  function onSignal(signal) {
    interruption.abort(new Error('Audio Unit testing interrupted.'));
    child?.kill(signal);
  }
  const handlers = new Map([['SIGINT', () => onSignal('SIGINT')], ['SIGTERM', () => onSignal('SIGTERM')]]);
  for (const [signal, handler] of handlers) process.on(signal, handler);
  try {
    await cp(bundle, staged, { recursive: true });
    await rename(staged, installed);
    registered = true;
    const installedAt = new Date();
    await utimes(components, installedAt, installedAt);
    await waitForRegistration(true);
    interruption.signal.throwIfAborted();
    if (!external) {
      const processTest = findBuiltFixture('vst3-process-tests');
      assert.ok(processTest, 'Build the native audio engine tests first.');
      const result = await exec(processTest, [host, '--au'], { timeout: 60_000, signal: interruption.signal });
      process.stdout.write(result.stdout);
    }
    const tests = ['native-plugin-host', 'native-plugin-host-midi', 'native-plugin-host-offline'];
    const run = { classes, external };
    if (values.electron) {
      tests.push('native-plugin-host-electron-browser');
      run.windowProbe = join(temporary, 'au-window-probe');
      await exec('clang++', ['-std=c++17', '-framework', 'AudioToolbox', '-framework', 'CoreGraphics', '-framework', 'CoreFoundation',
        join(root, 'tests/helpers/au-window-probe.cpp'), '-o', run.windowProbe],
      { timeout: 30_000, signal: interruption.signal });
      if (!external) {
        const { stdout } = await exec(run.windowProbe, ['--apple-cocoa'], { timeout: 15_000, signal: interruption.signal });
        const cocoaEditors = stdout.split('\n').filter(line => /^[0-9A-F]{24}$/.test(line));
        run.appleEditor = cocoaEditors.includes(appleAuClasses.delay) ? appleAuClasses.delay : cocoaEditors[0];
      }
    }
    interruption.signal.throwIfAborted();
    child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...tests.map(name => `tests/esm/${name}.test.mjs`)], {
      cwd: root,
      stdio: 'inherit',
      env: { ...process.env, [requireExecutableEnv]: '1', EFFETUNE_TEST_AU_CLASSES: JSON.stringify(run) },
    });
    process.exitCode = await new Promise((resolveResult, reject) => {
      child.once('error', reject);
      child.once('close', code => resolveResult(code ?? 1));
    });
    interruption.signal.throwIfAborted();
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
}

try {
  const { stdout } = await exec(launchctl, ['managername'], { timeout: 10_000 });
  const session = stdout.trim();
  if (session === 'Aqua') {
    await runTests();
  } else {
    assert.ok(!loginResult, 'The Audio Unit test could not enter the macOS login session.');
    console.log(`Running Audio Unit tests in the macOS login session (current session: ${session}).`);
    process.exitCode = await runInLoginSession();
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (loginResult) {
    const pending = `${loginResult}.new`;
    await writeFile(pending, String(process.exitCode ?? 0));
    await rename(pending, loginResult);
  }
}
