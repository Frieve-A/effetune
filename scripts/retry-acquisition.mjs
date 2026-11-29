import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const networkErrors = new Set([
  'ABORT_ERR', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'
]);

function transientFailure(error) {
  const status = error.status ?? error.response?.status;
  return [408, 429, 500, 502, 503, 504].includes(status) || error.name === 'TimeoutError' ||
    networkErrors.has(error.code) || networkErrors.has(error.cause?.code);
}

export async function retryAcquisition(acquire, { shouldRetry = transientFailure, wait = delay } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await acquire();
    } catch (error) {
      if (attempt === 4 || !shouldRetry(error)) throw error;
      const seconds = 10 * 2 ** (attempt - 1);
      console.warn(`Acquisition attempt ${attempt}/4 failed. Retrying in ${seconds}s.`);
      await wait(seconds * 1000);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  await retryAcquisition(() => execFileSync(command, args, {
    stdio: 'inherit', timeout: 600_000, windowsHide: true
  }), { shouldRetry: error => error.status > 0 || error.code === 'ETIMEDOUT' });
}
