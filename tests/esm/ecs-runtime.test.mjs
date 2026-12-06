import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getEcsRuntime, verifyEcsArchive } from '../../scripts/prepare-ecs.mjs';

test('ECS packaging rejects an archive that differs from the pinned official release', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'effetune-ecs-archive-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const archive = path.join(root, 'runtime.zip');
  await writeFile(archive, 'A different runtime must not be packaged.');
  for (const [platform, architecture] of [['win32', 'x64'], ['linux', 'x64'], ['darwin', 'x64'], ['darwin', 'arm64']]) {
    await assert.rejects(verifyEcsArchive(archive, platform, architecture), /does not match the official ECS.*SHA-256/);
  }
});

test('ECS runtime selection is pinned to the four supported release hosts', () => {
  for (const [platform, architecture, sha256] of [
    ['win32', 'x64', '395da63f026e8327dee5dde28f493290ffd8ef6fa7b428dc46fbcd5ab9913dc5'],
    ['linux', 'x64', 'e935b347a661ad4f12714fae91bdc63d3be650bc2742d20485114f13a600914f'],
    ['darwin', 'x64', '6e864854a9690ff4f21af9592f70ba7fa87ac9e1e9110bffa6eab18ace78ab3f'],
    ['darwin', 'arm64', '5c711801edb571493a88c7810496b7c0fbf7b17d190abfc473fd60ca19e6134e'],
  ]) {
    const runtime = getEcsRuntime(platform, architecture);
    assert.equal(runtime.sha256, sha256);
    assert.equal(path.basename(runtime.archive), `electron-v45.5.0+wvcus-${platform}-${architecture}.zip`);
    assert.equal(path.basename(runtime.directory), `${platform}-${architecture}`);
    assert.equal(runtime.url, `https://github.com/castlabs/electron-releases/releases/download/v45.5.0%2Bwvcus/electron-v45.5.0+wvcus-${platform}-${architecture}.zip`);
  }
  for (const [platform, architecture] of [['linux', 'arm64'], ['win32', 'arm64'], ['darwin', 'universal'], ['freebsd', 'x64']]) {
    assert.throws(() => getEcsRuntime(platform, architecture), /Unsupported ECS runtime target/);
  }
});
