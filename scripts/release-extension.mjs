import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { retryAcquisition } from './retry-acquisition.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const execute = promisify(execFile);
const tokenUrl = 'https://oauth2.googleapis.com/token';
const chromeApi = 'https://chromewebstore.googleapis.com';
const edgeApi = 'https://api.addons.microsoftedge.microsoft.com';
const repository = 'Frieve-A/effetune';
const workflow = '.github/workflows/extension-release.yml';
const recoveryJob = 'Recover an Edge submission';
const edgeJob = 'Upload to Microsoft Edge Add-ons';
const edgeListing = 'kjpcfdidpphaclfkfdahchhibgjcngdk';

function required(env, name) {
  if (!env[name]?.trim()) throw new Error(`Missing ${name}. See extension/RELEASING.md.`);
  return env[name].trim();
}

function checkVersion(version) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
      version.split('.').some(part => Number(part) > 65535) || version === '0.0.0') {
    throw new Error('The app version must be a valid three-part extension version.');
  }
}

export function checkRelease(version, env = process.env) {
  checkVersion(version);
  const releaseTag = env.GITHUB_REF_TYPE === 'tag' && env.GITHUB_REF_NAME === `v${version}`;
  const mainDraft = env.GITHUB_EVENT_NAME === 'workflow_dispatch' && env.EXTENSION_SUBMIT === 'false' &&
    env.GITHUB_REF_TYPE === 'branch' && env.GITHUB_REF_NAME === 'main';
  if (env.GITHUB_REPOSITORY !== repository || (!releaseTag && !mainDraft)) {
    throw new Error(`Extension releases require Frieve-A/effetune at the exact tag v${version}; main permits manual drafts only.`);
  }
}

export function checkEdgeRecovery(version, env = process.env) {
  checkVersion(version);
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== repository ||
      env.GITHUB_WORKFLOW_REF !== `${repository}/${workflow}@refs/heads/main` ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_REF_PROTECTED !== 'true' || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.EXTENSION_STORE !== 'edge' || env.EXTENSION_SUBMIT !== 'true') {
    throw new Error('Edge recovery requires a new Edge-only submit dispatch from protected main.');
  }
  const sourceRun = env.EDGE_RECOVERY_SOURCE_RUN;
  const digest = env.EDGE_RECOVERY_ZIP_SHA256?.toLowerCase();
  if (!/^[1-9]\d{0,15}$/.test(sourceRun ?? '') || !/^[0-9a-f]{64}$/.test(digest ?? '')) {
    throw new Error('Edge recovery requires the original run ID and the verified ZIP SHA-256.');
  }
  return { tag: `v${version}`, sourceRun, digest, recoveryRun: env.GITHUB_RUN_ID };
}

export async function edgeRecoveryArtifact({ tag, sourceRun, recoveryRun }, token, fetcher = fetch) {
  const read = async endpoint => {
    const response = await request(fetcher, 'GitHub Edge recovery check', `https://api.github.com/repos/${repository}/${endpoint}`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } });
    return response.json();
  };
  const readJobs = async id => {
    const { total_count: count, jobs } = await read(`actions/runs/${id}/jobs?filter=all&per_page=100`);
    if (count !== jobs.length) throw new Error('Incomplete GitHub recovery job history.');
    return jobs;
  };
  const run = await read(`actions/runs/${sourceRun}`);
  const { sha } = await read(`commits/${encodeURIComponent(`refs/tags/${tag}`)}`);
  if (!/^[0-9a-f]{40}$/.test(sha) || run.head_sha !== sha || run.head_branch !== tag || run.path !== workflow ||
      run.head_repository?.full_name !== repository || run.event !== 'push' || run.status !== 'completed' ||
      run.conclusion !== 'failure' || run.run_attempt !== 1 || String(run.id) !== sourceRun) {
    throw new Error('Edge recovery source must be the failed first run for the canonical release tag.');
  }
  const jobs = await readJobs(sourceRun);
  if (!jobs.some(job => job.name === 'Verify and package extension' && job.conclusion === 'success') ||
      !jobs.some(job => job.name === edgeJob && job.conclusion === 'failure' &&
        job.steps?.some(step => step.name === 'Upload ZIP and optionally submit for review' && step.conclusion === 'failure'))) {
    throw new Error('Edge recovery requires a verified source package and a failed original Edge upload or submission step.');
  }
  const runs = 'actions/workflows/extension-release.yml/runs?per_page=100&';
  const sourceHistory = await read(`${runs}head_sha=${sha}`);
  const recoveryHistory = await read(`${runs}event=workflow_dispatch&branch=main&created=${encodeURIComponent(`>=${run.created_at}`)}`);
  const candidates = [
    ...sourceHistory.workflow_runs.filter(item => item.head_branch === tag && String(item.id) !== sourceRun),
    ...recoveryHistory.workflow_runs.filter(item => item.display_title === `Edge recovery from run ${sourceRun}` &&
      String(item.id) !== recoveryRun)
  ];
  if ([sourceHistory, recoveryHistory].some(history => history.total_count !== history.workflow_runs.length)) {
    throw new Error('Incomplete GitHub Edge release history.');
  }
  for (const candidate of candidates) {
    const previous = await readJobs(candidate.id);
    if (previous.some(job => [edgeJob, recoveryJob].includes(job.name) &&
        (job.conclusion === 'success' || job.steps?.some(step => step.conclusion === 'success' &&
          ['Upload ZIP and optionally submit for review', 'Upload verified ZIP and submit the Edge update'].includes(step.name))))) {
      throw new Error('A previous Edge job for this release has already succeeded.');
    }
  }
  const { artifacts } = await read(`actions/runs/${sourceRun}/artifacts?name=extension-package`);
  const [artifact] = artifacts;
  if (artifacts.length !== 1 || artifact.name !== 'extension-package' || artifact.expired !== false ||
      !Number.isSafeInteger(artifact.id) || artifact.id < 1 || artifact.workflow_run?.id !== run.id ||
      artifact.workflow_run.head_sha !== sha || artifact.workflow_run.head_branch !== tag ||
      artifact.workflow_run.repository_id !== run.head_repository.id) {
    throw new Error('Original verified extension artifact is missing, expired, or mismatched.');
  }
  return artifact.id;
}

export async function checkEdgePublicVersion(version, fetcher = fetch) {
  const feed = new URL('https://edge.microsoft.com/extensionwebstorebase/v1/crx');
  feed.search = new URLSearchParams({
    response: 'updatecheck', prodversion: '131.0.2903.70', x: `id=${edgeListing}&v=0.0.0.0&uc`
  });
  const response = await request(fetcher, 'Edge public version check', feed, { headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0'
  } });
  const app = (await response.text()).match(new RegExp(`<app\\b[^>]*\\bappid="${edgeListing}"[^>]*>([\\s\\S]*?)</app>`));
  const update = app?.[1].match(/<updatecheck\b[^>]*>/)?.[0];
  const current = update?.match(/\bversion="(\d{1,5}(?:\.\d{1,5}){2,3})"/)?.[1];
  if (!current || !/\bstatus="ok"/.test(update)) throw new Error('Could not verify the current public Edge version.');
  const [published, target] = [current, version].map(value => value.split('.').map(Number));
  const difference = [0, 1, 2, 3].map(index => (published[index] ?? 0) - (target[index] ?? 0)).find(Boolean) ?? 0;
  if (difference >= 0) throw new Error(`Edge already distributes version ${current}.`);
}

export function verifyEdgeRecoveryDigest(bytes, expected) {
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('The Edge recovery ZIP differs from the verified release artifact.');
  }
}

export async function signExtension({
  directory, output, privateKey, chrome = 'google-chrome', pack = execute,
  tempDirectory = os.tmpdir()
}) {
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== 'rsa') throw new Error('The CRX upload key must be an RSA private key.');
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(tempDirectory, 'effetune-crx-')));
  try {
    const source = path.join(temporary, 'extension');
    const keyPath = path.join(temporary, 'upload.pem');
    await fs.cp(directory, source, { recursive: true });
    await fs.writeFile(keyPath, privateKey, { mode: 0o600 });
    // The key is beside the extension, never inside the directory being packaged.
    const childEnv = { ...process.env };
    delete childEnv.CHROME_CRX_PRIVATE_KEY;
    await pack(chrome, [
      '--headless', '--no-message-box',
      `--user-data-dir=${path.join(temporary, 'profile')}`,
      `--pack-extension=${source}`, `--pack-extension-key=${keyPath}`
    ], { timeout: 60_000, windowsHide: true, env: childEnv });
    const crx = await fs.readFile(`${source}.crx`);
    if (crx.length < 12 || crx.toString('ascii', 0, 4) !== 'Cr24' || crx.readUInt32LE(4) !== 3) {
      throw new Error('Chrome did not produce a CRX3 package.');
    }
    await fs.copyFile(`${source}.crx`, output);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function request(fetcher, label, url, options = {}) {
  const response = await fetcher(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(60_000)
  });
  if (!response.ok) {
    // Never print authentication responses, request headers, or credential bodies.
    await response.body?.cancel();
    throw Object.assign(new Error(`${label} failed (HTTP ${response.status}). Check the store dashboard and API credentials.`),
      { status: response.status });
  }
  return response;
}

async function poll(readState, pending, success, label, wait) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const state = await retryAcquisition(readState, { wait });
    if (state === success) return;
    if (state !== pending) throw new Error(`${label} failed. Check the store dashboard for validation errors.`);
    if (attempt < 59) await wait(10_000);
  }
  throw new Error(`${label} timed out. Check the store dashboard before retrying; the operation may still finish.`);
}

export async function chromeAccessToken(credentials, fetcher = fetch) {
  let account;
  try {
    account = JSON.parse(credentials);
  } catch {
    throw new Error('CHROME_WEB_STORE_SERVICE_ACCOUNT must contain valid service account JSON.');
  }
  if (account?.type !== 'service_account' || !account.client_email || !account.private_key) {
    throw new Error('CHROME_WEB_STORE_SERVICE_ACCOUNT must contain the service account JSON key.');
  }
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const claims = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iss: account.client_email, scope: 'https://www.googleapis.com/auth/chromewebstore',
    aud: tokenUrl, iat: now, exp: now + 3600
  })}`;
  const assertion = `${claims}.${sign('RSA-SHA256', Buffer.from(claims), account.private_key).toString('base64url')}`;
  const response = await request(fetcher, 'Google authentication', tokenUrl, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  const result = await response.json();
  if (!result.access_token) throw new Error('Google authentication did not return an access token.');
  return result.access_token;
}

export async function uploadChrome({
  bytes, filename, publisherId, extensionId, token, submit = false, fetcher = fetch, wait = delay
}) {
  const item = `publishers/${encodeURIComponent(publisherId)}/items/${encodeURIComponent(extensionId)}`;
  const headers = { Authorization: `Bearer ${token}` };
  const response = await request(fetcher, 'Chrome upload', `${chromeApi}/upload/v2/${item}:upload`, {
    method: 'POST',
    headers: {
      ...headers, 'Content-Type': 'application/octet-stream',
      'X-Goog-Upload-Protocol': 'raw', 'X-Goog-Upload-File-Name': filename
    },
    body: bytes
  });
  let { uploadState } = await response.json();
  await poll(async () => {
    if (uploadState === 'IN_PROGRESS') {
      const status = await request(fetcher, 'Chrome upload status', `${chromeApi}/v2/${item}:fetchStatus`, { headers });
      uploadState = (await status.json()).lastAsyncUploadState;
    }
    return uploadState;
  }, 'IN_PROGRESS', 'SUCCEEDED', 'Chrome upload', wait);
  if (!submit) return 'Chrome: draft uploaded; not submitted for review.';
  const published = await request(fetcher, 'Chrome submission', `${chromeApi}/v2/${item}:publish`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH', skipReview: false, blockOnWarnings: true })
  });
  const { state } = await published.json();
  if (!['PENDING_REVIEW', 'STAGED', 'PUBLISHED', 'PUBLISHED_TO_TESTERS'].includes(state)) {
    throw new Error('Chrome did not accept the submission. Check the Developer Dashboard.');
  }
  return `Chrome: submission accepted (${state}). Store approval and publication are separate from upload.`;
}

export function edgeOperationUrl(location, operationBase) {
  if (!location) throw new Error('Edge did not return an operation ID.');
  const prefix = `${operationBase}/operations/`;
  // The API documents an ID; also accept an absolute/relative Location on this exact endpoint.
  const candidate = /^[a-zA-Z0-9-]{1,128}$/.test(location) ? `${prefix}${location}` :
    new URL(location, edgeApi).href;
  const url = new URL(candidate);
  if (!candidate.startsWith(prefix) || url.origin !== edgeApi || url.search || url.hash ||
      !/^[a-zA-Z0-9-]{1,128}$/.test(candidate.slice(prefix.length))) {
    throw new Error('Edge returned an unexpected operation URL.');
  }
  return candidate;
}

const edgeErrorCodes = new Set([
  'BadRequest', 'CreateNotAllowed', 'InProgressSubmission', 'InvalidPackage', 'ModuleStateUnPublishable',
  'NoModulesUpdated', 'SubmissionValidationError', 'UnpublishInProgress'
]);

export async function uploadEdge({
  bytes, productId, clientId, apiKey, submit = false, fetcher = fetch, wait = delay
}) {
  const base = `${edgeApi}/v1/products/${encodeURIComponent(productId)}/submissions`;
  const headers = { Authorization: `ApiKey ${apiKey}`, 'X-ClientID': clientId };
  async function operation(url, options, label) {
    const response = await request(fetcher, label, url, {
      method: 'POST', ...options, headers: { ...headers, ...options.headers }
    });
    if (response.status !== 202) throw new Error(`${label} did not return an accepted operation.`);
    const statusUrl = edgeOperationUrl(response.headers.get('location'), url);
    const operationId = new URL(statusUrl).pathname.split('/').at(-1);
    const correlation = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(operationId)
      ? `, operation=${operationId}` : '';
    let state = 'Unknown';
    let code = '';
    try {
      await poll(async () => {
        const status = await request(fetcher, `${label} status`, statusUrl, { headers });
        const result = await status.json().catch(() => null);
        state = ['InProgress', 'Succeeded', 'Failed'].includes(result?.status) ? result.status : 'Unknown';
        code = edgeErrorCodes.has(result?.errorCode) ? `, code=${result.errorCode}` : '';
        return state;
      }, 'InProgress', 'Succeeded', label, wait);
    } catch (error) {
      throw new Error(`${error.message} (status=${state}${code}${correlation})`, { cause: error });
    }
  }
  await operation(`${base}/draft/package`, {
    headers: { 'Content-Type': 'application/zip' }, body: bytes
  }, 'Edge upload');
  if (!submit) return 'Edge: draft uploaded; not submitted for review.';
  await operation(base, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes: 'Automated release of the EffeTune browser extension.' })
  }, 'Edge submission');
  return 'Edge: submission created. Certification and publication are still handled by the store.';
}

async function main() {
  const [command, ...extra] = process.argv.slice(2);
  if (extra.length || !['check', 'sign', 'chrome', 'edge', 'edge-recovery-check', 'edge-recovery'].includes(command)) {
    throw new Error('Usage: node scripts/release-extension.mjs check|sign|chrome|edge|edge-recovery-check|edge-recovery');
  }
  const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  checkVersion(version);
  const recovery = command.startsWith('edge-recovery') ? checkEdgeRecovery(version) : null;
  if (!recovery && (process.env.GITHUB_ACTIONS === 'true' || command === 'check')) checkRelease(version);
  if (command === 'check') return;
  if (command === 'edge-recovery-check') {
    const artifactId = await edgeRecoveryArtifact(recovery, required(process.env, 'GITHUB_TOKEN'));
    await fs.appendFile(required(process.env, 'GITHUB_OUTPUT'), `artifact-id=${artifactId}\n`);
    return;
  }
  const stem = path.join(root, 'out', `effetune-extension-${version}`);
  let result;
  if (command === 'sign') {
    const directory = path.join(root, 'out', 'extension');
    const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8'));
    if (manifest.version !== version) throw new Error('Build the extension for the current app version before signing.');
    await signExtension({
      directory, output: `${stem}.crx`,
      privateKey: required(process.env, 'CHROME_CRX_PRIVATE_KEY'),
      chrome: process.env.CHROME_PATH || 'google-chrome'
    });
    result = `Signed CRX: ${path.basename(stem)}.crx`;
  } else {
    if (!['true', 'false', undefined].includes(process.env.EXTENSION_SUBMIT)) {
      throw new Error('EXTENSION_SUBMIT must be true or false.');
    }
    const submit = process.env.EXTENSION_SUBMIT === 'true';
    if (command === 'chrome') {
      const publisherId = required(process.env, 'CHROME_WEB_STORE_PUBLISHER_ID');
      const extensionId = required(process.env, 'CHROME_WEB_STORE_EXTENSION_ID');
      const bytes = await fs.readFile(`${stem}.crx`);
      const token = await chromeAccessToken(required(process.env, 'CHROME_WEB_STORE_SERVICE_ACCOUNT'));
      result = await uploadChrome({ bytes, filename: `${path.basename(stem)}.crx`, publisherId, extensionId, token, submit });
    } else {
      const productId = required(process.env, 'EDGE_ADDONS_PRODUCT_ID');
      const clientId = required(process.env, 'EDGE_ADDONS_CLIENT_ID');
      const apiKey = required(process.env, 'EDGE_ADDONS_API_KEY');
      if (recovery) await checkEdgePublicVersion(version);
      const bytes = await fs.readFile(`${stem}.zip`);
      if (recovery) verifyEdgeRecoveryDigest(bytes, recovery.digest);
      result = await uploadEdge({ bytes, productId, clientId, apiKey, submit });
    }
  }
  console.log(result);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `${result}\n\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
