import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { retryAcquisition } from './retry-acquisition.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const ECS_VERSION = '45.5.0';
const archiveHashes = Object.freeze({
  'win32-x64': '395da63f026e8327dee5dde28f493290ffd8ef6fa7b428dc46fbcd5ab9913dc5',
  'linux-x64': 'e935b347a661ad4f12714fae91bdc63d3be650bc2742d20485114f13a600914f',
  'darwin-x64': '6e864854a9690ff4f21af9592f70ba7fa87ac9e1e9110bffa6eab18ace78ab3f',
  'darwin-arm64': '5c711801edb571493a88c7810496b7c0fbf7b17d190abfc473fd60ca19e6134e',
});

export function getEcsRuntime(platform = process.platform, architecture = process.arch) {
  const target = `${platform}-${architecture}`;
  if (!Object.hasOwn(archiveHashes, target)) {
    throw new Error(`Unsupported ECS runtime target: ${target}.`);
  }
  const archiveName = `electron-v${ECS_VERSION}+wvcus-${target}.zip`;
  return {
    target,
    sha256: archiveHashes[target],
    url: `https://github.com/castlabs/electron-releases/releases/download/v${ECS_VERSION}%2Bwvcus/${archiveName}`,
    archive: join(root, 'out', 'ecs', 'runtime', archiveName),
    directory: join(root, 'out', 'ecs', 'runtime', target),
  };
}

export async function verifyEcsArchive(archive, platform = process.platform, architecture = process.arch) {
  const runtime = getEcsRuntime(platform, architecture);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== runtime.sha256) {
    throw new Error(`The runtime ZIP does not match the official ECS ${ECS_VERSION}+wvcus ${runtime.target} SHA-256.`);
  }
}

async function prepareEcsRuntime(archive) {
  const runtime = getEcsRuntime();
  if (!archive && !existsSync(runtime.archive)) {
    await mkdir(dirname(runtime.archive), { recursive: true });
    const temporary = `${runtime.archive}.download`;
    try {
      await retryAcquisition(async () => {
        const response = await fetch(runtime.url, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok) {
          await response.body?.cancel();
          throw Object.assign(new Error(`ECS download failed with HTTP ${response.status}.`), { status: response.status });
        }
        await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
      });
      await verifyEcsArchive(temporary);
      await rename(temporary, runtime.archive);
    } finally { await rm(temporary, { force: true }); }
  }
  const runtimeZip = archive ? resolve(archive) : runtime.archive;
  await verifyEcsArchive(runtimeZip);
  await mkdir(runtime.directory, { recursive: true });
  const command = process.platform === 'win32' ? 'tar.exe' : process.platform === 'darwin' ? 'ditto' : 'unzip';
  const args = process.platform === 'win32' ? ['-xf', runtimeZip, '-C', runtime.directory]
    : process.platform === 'darwin' ? ['-x', '-k', runtimeZip, runtime.directory]
      : ['-q', '-o', runtimeZip, '-d', runtime.directory];
  const result = spawnSync(command, args, {
    stdio: 'inherit', windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Could not extract the ECS runtime ZIP.');
  console.log(`Official ECS runtime ready: ${runtime.directory}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { 'runtime-zip': { type: 'string' } } });
  await prepareEcsRuntime(values['runtime-zip']);
}
