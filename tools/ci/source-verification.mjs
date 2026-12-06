import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = 'Frieve-A/effetune';
const api = `https://api.github.com/repos/${repository}/`;
const workflow = '.github/workflows/ci.yml';
const runPageSize = 20;
const commitPageSize = 100;
const shaPattern = /^[0-9a-f]{40}$/;
const allowedFiles = new Set([
  '.github/workflows/ci.yml',
  '.github/workflows/desktop-release.yml',
  '.github/workflows/extension-release.yml',
  'scripts/publish-msstore.mjs',
  'scripts/release-extension.mjs',
  'tests/esm/ci-release-trigger-contract.test.mjs',
  'tests/esm/desktop-sources.test.mjs',
  'tests/esm/openhome-windows-workflow-contract.test.mjs',
  'tests/esm/msstore-release.test.mjs',
  'tests/esm/extension-release.test.mjs',
  'tools/ci/source-verification.mjs',
  'tests/esm/ci-source-verification.test.mjs',
]);

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function succeeded(item) {
  return item?.status === 'completed' && item.conclusion === 'success';
}

function officialRun(run) {
  return succeeded(run) && run.path === workflow && run.event === 'push' && run.head_branch === 'main' &&
    run.repository?.full_name === repository && run.head_repository?.full_name === repository &&
    shaPattern.test(run.head_sha) && positiveInteger(run.id) && positiveInteger(run.run_attempt);
}

async function fullVerification(read, listed) {
  // Read the current run before looking at jobs so a previous attempt can't provide the proof.
  const { data: run } = await read(`actions/runs/${listed.id}`);
  if (!officialRun(run) || run.id !== listed.id || run.head_sha !== listed.head_sha ||
      run.run_attempt < listed.run_attempt) return null;
  const { data, paginated } = await read(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=1`);
  if (paginated || !Array.isArray(data.jobs) || data.total_count !== data.jobs.length) return null;
  const common = data.jobs.filter(job => job.name === 'Static and common verification');
  const [job] = common;
  if (common.length !== 1 || !succeeded(job) || job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
      job.head_sha !== run.head_sha || job.head_branch !== 'main' || job.workflow_name !== 'CI' ||
      !Array.isArray(job.steps)) return null;
  const full = job.steps.filter(step => step.name === 'Verify source and tests');
  if (full.length !== 1 || !succeeded(full[0]) || !Number.isFinite(Date.parse(full[0].completed_at))) return null;
  return { sha: run.head_sha, runId: run.id, attempt: run.run_attempt };
}

async function contractDelta(read, baseline, sha) {
  const endpoint = `compare/${baseline}...${sha}?per_page=${commitPageSize}&page=1`;
  const { data, paginated } = await read(endpoint);
  // GitHub exposes the complete changed-file list only on page one, capped at 300.
  // Also verify that the returned commit page proves the requested comparison endpoints.
  if (paginated || data.status !== 'ahead' || data.behind_by !== 0 ||
      data.base_commit?.sha !== baseline || data.merge_base_commit?.sha !== baseline ||
      !Array.isArray(data.commits) || !positiveInteger(data.ahead_by) || data.ahead_by !== data.total_commits ||
      data.commits.length !== data.ahead_by || data.commits.at(-1)?.sha !== sha ||
      !Array.isArray(data.files) || data.files.length === 0 || data.files.length >= 300) return null;
  const unique = new Set();
  for (const file of data.files) {
    if (!['added', 'modified', 'removed', 'renamed'].includes(file?.status) ||
        !allowedFiles.has(file.filename) || unique.has(file.filename) ||
        (file.status === 'renamed' && !allowedFiles.has(file.previous_filename)) ||
        (file.previous_filename != null && !allowedFiles.has(file.previous_filename))) return null;
    unique.add(file.filename);
  }
  return unique.size;
}

export async function sourceVerification(mode, sha, { token, fetcher = fetch } = {}) {
  if (!['reuse', 'contracts'].includes(mode) || !shaPattern.test(sha) || !token?.trim()) return null;
  const read = async endpoint => {
    const response = await fetcher(`${api}${endpoint}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' }
    });
    if (!response.ok) throw new Error('GitHub verification metadata unavailable');
    const link = response.headers.get('link');
    // GitHub may emit a lone first-page link even when the comparison fits on one page.
    const paginated = link !== null && !/^<[^>]+>; rel="first"$/.test(link);
    return { data: await response.json(), paginated };
  };
  try {
    const query = new URLSearchParams({ branch: 'main', event: 'push', status: 'success', per_page: String(runPageSize) });
    if (mode === 'reuse') query.set('head_sha', sha);
    const { data } = await read(`actions/workflows/ci.yml/runs?${query}`);
    if (!Array.isArray(data.workflow_runs) || data.workflow_runs.length > runPageSize ||
        !Number.isSafeInteger(data.total_count) || data.total_count < data.workflow_runs.length) return null;
    for (const run of data.workflow_runs) {
      if (!officialRun(run) || (mode === 'reuse' ? run.head_sha !== sha : run.head_sha === sha)) continue;
      const proof = await fullVerification(read, run);
      if (!proof) continue;
      if (mode === 'reuse') return proof;
      const files = await contractDelta(read, proof.sha, sha);
      return files === null ? null : { ...proof, files };
    }
  } catch {
    // The caller runs full verification when metadata is missing, invalid, or unreachable.
  }
  return null;
}

async function main() {
  const [mode, sha, ...extra] = process.argv.slice(2);
  let proof;
  if (!extra.length && ['reuse', 'contracts'].includes(mode) && shaPattern.test(sha)) {
    try {
      const checkout = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
      }).trim();
      if (checkout === sha) {
        proof = await sourceVerification(mode, sha, { token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN });
      }
    } catch {
      // No verified checkout also falls back to the full verification command.
    }
  }
  if (!proof) {
    console.log('No reusable full source verification proof. Run full verification.');
    process.exitCode = 1;
    return;
  }
  const run = `https://github.com/${repository}/actions/runs/${proof.runId}/attempts/${proof.attempt}`;
  console.log(mode === 'reuse' ? `Full source verification passed for ${sha}: ${run}` :
    `Release contracts cover ${proof.files} changed file(s) from verified ${proof.sha} to ${sha}: ${run}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
