import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { extractFile } from '@electron/asar';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  executableNames, forceBaselineEnv, protocolVersion, unsupportedCpuExitCode, withAudioEngine,
} from './audio-engine-session.mjs';

const notice = 'THIRD_PARTY_NOTICES.txt';
const asioLogo = join('out', 'native', 'audio-engine', 'win32-x64', 'asio-compatible-logo.png');
const scanTimeoutMs = 15_000;
const expectedNotice = new URL(`../native/audio-engine/${notice}`, import.meta.url);

function verifyLinuxRequirements(executable, architecture) {
  const result = spawnSync('readelf', ['--wide', '--notes', '--version-info', executable], {
    encoding: 'utf8', timeout: scanTimeoutMs, env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `readelf failed for ${executable}: ${result.stderr}`);
  if (architecture === 'x64') {
    // Even the optimized engine must reach its own unsupported-CPU check.
    assert.ok(!/x86 ISA needed:[^\r\n;]*x86-64-v\d+/.test(result.stdout),
      `${executable} requires more than baseline x86-64 at load time`);
  }
  const versions = [...result.stdout.matchAll(/Name: GLIBC_([\d.]+)/g)].map(match => match[1]);
  assert.ok(versions.length, `No glibc version requirements found in ${executable}`);
  const { compare } = new Intl.Collator('en', { numeric: true });
  const required = versions.sort(compare).at(-1);
  const limit = '2.39';
  assert.ok(compare(required, limit) <= 0,
    `${executable} requires GLIBC_${required}, exceeding the AppImage limit of GLIBC_${limit}`);
}

async function verifyNullSession(executable, allowUnsupportedCpu) {
  await withAudioEngine(executable, ['--backend', 'null'], async session => {
    const hello = await session.readFrame();
    if (hello === null && allowUnsupportedCpu) {
      const { code, signal, diagnostics } = await session.finish();
      assert.equal(signal, null, diagnostics);
      assert.equal(code, unsupportedCpuExitCode, diagnostics);
      return;
    }
    assert.ok(hello && hello.kind === 1 && hello.message.type === 'hello');
    assert.equal(hello.message.version, protocolVersion);
    assert.ok(hello.message.backends.includes('null'));
    await session.send({ type: 'hello', version: protocolVersion });
    await session.send({ type: 'openSession', sampleRate: 48000, outputChannels: 2, periodFrames: 128 });
    const { message } = await session.receive('sessionState');
    assert.equal(message.state, 'open', JSON.stringify(message));
    await session.send({ type: 'closeSession' });
    await session.receive('sessionState', state => state.state === 'closed');
    const { code, signal, diagnostics } = await session.finish();
    assert.equal(signal, null, diagnostics);
    assert.equal(code, 0, diagnostics);
  });
}

// An engine built without ASIO rejects the backend, while one with it succeeds even when no driver is installed.
function verifyAsioBackend(executable, allowUnsupportedCpu) {
  const result = spawnSync(executable, ['--list-devices', '--backend', 'asio'], {
    encoding: 'utf8', timeout: scanTimeoutMs, windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null, result.stderr);
  if (allowUnsupportedCpu && result.status === unsupportedCpuExitCode) return;
  assert.equal(result.status, 0, `${executable} must include the ASIO backend: ${result.stderr}`);
}

// Starts the VST 3 host in scan mode on a module that does not exist, so no real plug-in is loaded.
function verifyHostScan(host, directory) {
  const result = spawnSync(host, ['--scan', join(directory, 'missing.vst3')], {
    encoding: 'utf8', timeout: scanTimeoutMs, windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, reason: 'load' });
  if (process.platform === 'darwin') {
    const scan = spawnSync(host, ['--scan-au'], { encoding: 'utf8', timeout: scanTimeoutMs });
    if (scan.error) throw scan.error;
    assert.equal(scan.signal, null, scan.stderr);
    assert.equal(scan.status, 0, scan.stderr);
    const registry = JSON.parse(scan.stdout);
    assert.equal(registry.ok, true);
    assert.equal(registry.source, 'registry');
    assert.ok(Array.isArray(registry.classes));
  }
}

export async function verifyAudioEngineResources(resources, platform, architecture,
  { verifySignature = false, requireAsio = false } = {}) {
  const directory = join(resources, 'audio-engine');
  assert.ok(lstatSync(directory).isDirectory(), `${directory} must be a resource directory`);
  const { baseline, v3 } = executableNames(platform, architecture);
  const host = `effetune-plugin-host${platform === 'win32' ? '.exe' : ''}`;
  const names = [baseline, ...(v3 ? [v3] : []), host];
  assert.deepEqual(readdirSync(directory).sort(), [...names, notice].sort(),
    `${directory} must contain only the engine executable(s), the plug-in host and third-party notices`);
  for (const name of [...names, notice]) {
    const entry = lstatSync(join(directory, name));
    assert.ok(entry.isFile() && entry.size > 0, `Missing or empty audio engine resource: ${name}`);
  }
  assert.deepEqual(readFileSync(join(directory, notice)), readFileSync(expectedNotice));

  if (platform === 'darwin' && process.platform === 'darwin') {
    const contents = resolve(resources, '..');
    for (const key of ['NSAudioCaptureUsageDescription', 'NSMicrophoneUsageDescription']) {
      const plist = spawnSync('plutil', ['-extract', key, 'raw', '-expect', 'string', '-o', '-',
        join(contents, 'Info.plist')], { encoding: 'utf8', timeout: 15_000 });
      if (plist.error) throw plist.error;
      assert.equal(plist.status, 0, plist.stderr);
      assert.ok(plist.stdout.trim(), `The packaged app must describe its use of ${key}.`);
    }
    if (verifySignature) {
      for (const target of [resolve(contents, '..'), ...names.map(name => join(directory, name))]) {
        const result = spawnSync('codesign', ['--verify', '--strict', target], {
          encoding: 'utf8', timeout: 15_000,
        });
        if (result.error) throw result.error;
        assert.equal(result.status, 0, result.stderr);
      }
    }
  }
  if (platform !== process.platform || architecture !== process.arch) return;
  if (platform === 'linux') {
    for (const name of names) verifyLinuxRequirements(join(directory, name), architecture);
  }
  await verifyNullSession(join(directory, baseline), false);
  if (requireAsio) {
    assert.ok(extractFile(join(resources, 'app.asar'), asioLogo).length > 0, 'The ASIO logo must not be empty.');
    verifyAsioBackend(join(directory, baseline), false);
    if (v3) verifyAsioBackend(join(directory, v3), true);
  }
  verifyHostScan(join(directory, host), directory);
  if (v3) {
    const optimized = join(directory, v3);
    await verifyNullSession(optimized, true);
    await withAudioEngine(optimized, ['--backend', 'null'], async session => {
      assert.equal(await session.readFrame(), null);
      const { code, signal, diagnostics } = await session.finish();
      assert.equal(signal, null, diagnostics);
      assert.equal(code, unsupportedCpuExitCode, diagnostics);
    }, { env: { ...process.env, [forceBaselineEnv]: '1' } });
  }
}

export async function verifyAudioEnginePackage(directory, options = {}) {
  const paths = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = join(directory, entry.name);
    const windowsOrLinux = /^(win|linux)(?:-x64)?-unpacked$/.exec(entry.name);
    if (windowsOrLinux) {
      paths.push([join(root, 'resources'), windowsOrLinux[1] === 'win' ? 'win32' : 'linux', 'x64']);
    } else if (/^mac(?:-x64|-arm64)?$/.test(entry.name)) {
      const app = readdirSync(root, { withFileTypes: true })
        .filter(child => child.isDirectory() && child.name.endsWith('.app'));
      assert.equal(app.length, 1, `${root} must contain one app bundle`);
      paths.push([join(root, app[0].name, 'Contents', 'Resources'), 'darwin',
        entry.name.endsWith('-arm64') ? 'arm64' : 'x64']);
    }
  }
  assert.ok(paths.length > 0, `No unpacked desktop package found in ${directory}`);
  for (const [resources, platform, architecture] of paths) {
    await verifyAudioEngineResources(resources, platform, architecture, options);
    console.log(`Native audio engine package passed (${platform}-${architecture}).`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await verifyAudioEnginePackage(resolve(process.argv[2] ?? 'dist'), {
    verifySignature: process.argv.includes('--verify-signature'),
    requireAsio: process.argv.includes('--require-asio'),
  });
}
