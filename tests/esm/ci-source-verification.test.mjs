import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceVerification } from '../../tools/ci/source-verification.mjs';

const repository = { full_name: 'Frieve-A/effetune' };
const checkedOut = 'b'.repeat(40);
const baseline = 'a'.repeat(40);
const fast = 'c'.repeat(40);
const workflow = '.github/workflows/ci.yml';
const script = 'scripts/release-extension.mjs';
const helper = 'tools/ci/source-verification.mjs';
const step = {
  name: 'Verify source and tests', status: 'completed', conclusion: 'success', completed_at: '2026-12-04T10:54:49Z'
};

function run(id, sha, overrides = {}) {
  return {
    id, run_attempt: 1, path: workflow, event: 'push', head_branch: 'main', head_sha: sha,
    repository, head_repository: repository, status: 'completed', conclusion: 'success', ...overrides
  };
}

function jobs(entry, steps = [step], overrides = {}) {
  return {
    total_count: 1,
    jobs: [{
      name: 'Static and common verification', workflow_name: 'CI',
      run_id: entry.id, run_attempt: entry.run_attempt, head_sha: entry.head_sha, head_branch: 'main',
      status: 'completed', conclusion: 'success', steps, ...overrides
    }]
  };
}

function runs(...entries) {
  return { total_count: entries.length, workflow_runs: entries };
}

function comparison(overrides = {}) {
  return {
    status: 'ahead', ahead_by: 2, behind_by: 0, total_commits: 2,
    base_commit: { sha: baseline }, merge_base_commit: { sha: baseline },
    commits: [{ sha: fast }, { sha: checkedOut }],
    files: [{ status: 'modified', filename: workflow }, { status: 'renamed', filename: script, previous_filename: helper }],
    ...overrides,
  };
}

function simulate(...replies) {
  const calls = [];
  const fetcher = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin, 'https://api.github.com');
    assert.ok(url.pathname.startsWith('/repos/Frieve-A/effetune/'));
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer read-token');
    assert.equal(options.method ?? 'GET', 'GET');
    calls.push(url);
    assert.ok(replies.length, `Unexpected GitHub request: ${url}`);
    const result = replies.shift();
    if (result instanceof Error) throw result;
    return result instanceof Response ? result : Response.json(result);
  };
  return { calls, check: (mode, sha = checkedOut) => sourceVerification(mode, sha, { token: 'read-token', fetcher }) };
}

test('reuse verifies exact official main SHA and reads the latest attempt for the full step', async () => {
  const listed = run(100, checkedOut);
  const latest = { ...listed, run_attempt: 2 };
  const fixture = simulate(runs(listed), latest, jobs(latest));
  assert.deepEqual(await fixture.check('reuse'), { sha: checkedOut, runId: 100, attempt: 2 });
  const [listing, metadata, attempt] = fixture.calls;
  assert.equal(listing.pathname, '/repos/Frieve-A/effetune/actions/workflows/ci.yml/runs');
  assert.equal(listing.searchParams.get('head_sha'), checkedOut);
  assert.equal(listing.searchParams.get('branch'), 'main');
  assert.equal(listing.searchParams.get('event'), 'push');
  assert.match(metadata.pathname, /\/runs\/100$/);
  assert.match(attempt.pathname, /\/runs\/100\/attempts\/2\/jobs$/);
});

test('reuse fails closed for a different source, non-full step, incomplete latest attempt or mismatched job', async () => {
  const actual = run(100, checkedOut);
  for (const changed of [
    { head_sha: baseline }, { event: 'workflow_dispatch' }, { head_branch: 'v2.21.0' },
    { path: '.github/workflows/other.yml' }, { head_repository: { full_name: 'other/effetune' } },
  ]) {
    const fixture = simulate(runs({ ...actual, ...changed }));
    assert.equal(await fixture.check('reuse'), null);
    assert.equal(fixture.calls.length, 1);
  }
  const incomplete = simulate(runs(actual), { ...actual, run_attempt: 2, status: 'in_progress', conclusion: null });
  assert.equal(await incomplete.check('reuse'), null);
  assert.equal(incomplete.calls.length, 2);
  for (const record of [
    jobs(actual, [{ ...step, conclusion: 'skipped', completed_at: null },
      { ...step, name: 'Verify release workflow contracts' }]),
    jobs(actual, [{ ...step, name: 'Verify release workflow contracts' }]),
    jobs(actual, [step], { head_sha: baseline }),
    jobs(actual, [step], { run_attempt: 2 }),
    { ...jobs(actual), total_count: 2 },
    Response.json(jobs(actual), { headers: { link: '<ignored>; rel="next"' } }),
  ]) {
    const fixture = simulate(runs(actual), actual, record);
    assert.equal(await fixture.check('reuse'), null);
    assert.equal(fixture.calls.length, 3);
  }
});

test('contracts skips lightweight and failed runs to prove the entire effective allowed delta', async () => {
  const full = run(100, baseline);
  const intermediate = run(101, fast);
  const failed = run(102, 'd'.repeat(40), { conclusion: 'failure' });
  const firstPage = `<https://api.github.com/repositories/926029975/compare/${baseline}...${checkedOut}?per_page=100&page=1>; rel="first"`;
  const fixture = simulate(runs(failed, intermediate, full), intermediate,
    jobs(intermediate, [{ ...step, name: 'Verify release workflow contracts' }]), full, jobs(full),
    Response.json(comparison(), { headers: { link: firstPage } }));
  assert.deepEqual(await fixture.check('contracts'), { sha: baseline, runId: 100, attempt: 1, files: 2 });
  assert.equal(fixture.calls[0].searchParams.has('head_sha'), false);
  assert.match(fixture.calls.at(-1).pathname, new RegExp(`/compare/${baseline}\\.\\.\\.${checkedOut}$`));
  assert.equal(fixture.calls.at(-1).searchParams.get('page'), '1');
});

test('contracts refuses incomplete comparisons, out-of-scope paths, and partly allowed renames', async () => {
  const full = run(100, baseline);
  const allowed = { status: 'modified', filename: workflow };
  const excluded = { status: 'modified', filename: '.github/workflows/build.yml' };
  for (const reply of [
    comparison({ status: 'diverged', behind_by: 1 }),
    comparison({ merge_base_commit: { sha: fast } }),
    comparison({ commits: [{ sha: fast }, { sha: baseline }] }),
    comparison({ total_commits: 3 }),
    comparison({ files: undefined }),
    comparison({ files: [] }),
    comparison({ files: Array.from({ length: 300 }, () => allowed) }),
    comparison({ files: [allowed, excluded] }),
    comparison({ files: [allowed, { status: 'modified', filename: 'package-lock.json' }] }),
    comparison({ files: [{ status: 'renamed', filename: script, previous_filename: excluded.filename }] }),
    comparison({ files: [{ status: 'renamed', filename: excluded.filename, previous_filename: script }] }),
    comparison({ files: [{ status: 'renamed', filename: script }] }),
    Response.json(comparison(), { headers: { link: '<ignored>; rel="next"' } }),
  ]) {
    const fixture = simulate(runs(full), full, jobs(full), reply);
    assert.equal(await fixture.check('contracts'), null);
    assert.equal(fixture.calls.length, 4);
  }
});

test('API errors, malformed metadata and invalid input fall back to full verification', async () => {
  const full = run(100, baseline);
  for (const reply of [() => new Error('network failed'), () => new Response('', { status: 403 }),
    () => new Response('invalid JSON')]) {
    assert.equal(await simulate(reply()).check('reuse'), null);
    assert.equal(await simulate(runs(full), full, jobs(full), reply()).check('contracts'), null);
  }
  const invalid = simulate();
  assert.equal(await invalid.check('reuse', 'not-a-sha'), null);
  assert.equal(await invalid.check('unexpected'), null);
  assert.equal(invalid.calls.length, 0);
});
