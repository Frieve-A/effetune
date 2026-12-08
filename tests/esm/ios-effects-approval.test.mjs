import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Swift Keychain registration policy restores only the approved target and TLS identity', async t => {
  const compiler = spawnSync('swiftc', ['--version'], { encoding: 'utf8' });
  if (compiler.error?.code === 'ENOENT') return t.skip('Swift compiler unavailable');
  assert.equal(compiler.status, 0, compiler.stderr);
  const directory = await mkdtemp(path.join(tmpdir(), 'effetune-effects-approval-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  const executable = path.join(directory, process.platform === 'win32' ? 'approval.exe' : 'approval');
  const inputs = ['../../ios/EffeTune/IOSEffectsApproval.swift', '../fixtures/ios-effects-approval.swift']
    .map(file => fileURLToPath(new URL(file, import.meta.url)));
  const build = spawnSync('swiftc', [...inputs, '-o', executable], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  const run = spawnSync(executable, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
});
