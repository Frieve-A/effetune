import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { get as httpsGet } from 'node:https';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { retryAcquisition } from './retry-acquisition.mjs';

export function sha256(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function assertInside(parent, candidate) {
  const child = relative(resolve(parent), resolve(candidate));
  if (child === '' || child.startsWith('..') || child.includes(':')) {
    throw new Error(`Refusing to modify a path outside ${parent}.`);
  }
}

async function download(url, destination, redirects = 0) {
  if (redirects > 5) {
    throw new Error('Dependency download exceeded the redirect limit.');
  }
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new Error('Dependency downloads must use HTTPS.');
  }

  const response = await new Promise((resolveResponse, rejectResponse) => {
    const request = httpsGet(parsed, {
      headers: { 'User-Agent': 'effetune-build' }, signal: AbortSignal.timeout(300_000)
    }, resolveResponse);
    request.setTimeout(60_000, () => request.destroy(
      Object.assign(new Error('Dependency download timed out.'), { code: 'ETIMEDOUT' })));
    request.on('error', rejectResponse);
  });
  if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
    response.destroy();
    return download(new URL(response.headers.location, parsed), destination, redirects + 1);
  }
  if (response.statusCode !== 200) {
    response.destroy();
    throw Object.assign(new Error(`Dependency download returned HTTP ${response.statusCode}.`),
      { status: response.statusCode });
  }
  await pipeline(response, createWriteStream(destination, { flags: 'wx' }));
}

// Downloads the archive when it is missing and always checks it against the locked hash.
export async function ensureArchive(entry, archivePath, lockPath) {
  if (!existsSync(archivePath)) {
    const partialPath = `${archivePath}.partial-${process.pid}`;
    mkdirSync(dirname(archivePath), { recursive: true });
    console.log(`Downloading ${basename(archivePath, '.zip')}...`);
    await retryAcquisition(async () => {
      try {
        await download(entry.url, partialPath);
        renameSync(partialPath, archivePath);
      } finally {
        rmSync(partialPath, { force: true });
      }
    });
  }

  if (sha256(archivePath) !== entry.sha256.toLowerCase()) {
    throw new Error(`${entry.name} archive SHA-256 does not match ${basename(lockPath)}.`);
  }
}

export function extractArchive(archivePath, destination, topLevelDirectory = basename(destination)) {
  if (existsSync(destination)) return;

  const root = dirname(destination);
  const temporaryRoot = join(root, `.extract-${basename(destination)}-${process.pid}`);
  assertInside(root, temporaryRoot);
  rmSync(temporaryRoot, { recursive: true, force: true });
  mkdirSync(temporaryRoot, { recursive: true });
  try {
    const result = spawnSync('cmake', ['-E', 'tar', 'xf', archivePath], {
      cwd: temporaryRoot, stdio: 'inherit', windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`cmake exited with code ${result.status}.`);
    const extracted = join(temporaryRoot, topLevelDirectory);
    if (!existsSync(extracted)) {
      throw new Error(`${basename(archivePath)} has an unexpected top-level directory.`);
    }
    renameSync(extracted, destination);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
}
