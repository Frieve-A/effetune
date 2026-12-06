import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  advanceSubmission, checkCredentialExpiry, compareVersions, parseStatus, releaseVersion,
  requestJson, selectEvidenceBuild, updateListing, uploadWithStoreCli, verifyEvidence
} from '../../scripts/publish-msstore.mjs';

const identity = { name: 'Example.EffeTune', publisher: 'CN=Example', productId: '9EXAMPLE0001' };
const payload = { version: '2.15.0.0', packageVersion: '2.15.0', tag: 'v2.15.0', identity };
const templates = { 'en-us': 'Version {version}: {releaseUrl}', 'ja-jp': '{version}: {releaseUrl}' };
const listing = {
  id: '20', status: 'PendingCommit', pricing: { priceId: 'Free', marketSpecificPricings: { JP: 'Free' } },
  listings: {
    'en-us': { baseListing: { description: 'Preserved', images: [{ id: 'image1' }], releaseNotes: '' } },
    'ja-jp': { baseListing: { description: '保持する説明', releaseNotes: '' } }
  },
  applicationPackages: [{ fileName: 'EffeTune-2.15.0-Store-x64.msix', fileStatus: 'PendingUpload' }]
};

function harness({ pending, status = 'PendingCommit', publishedVersion = '2.14.0.0', uploadError } = {}) {
  let currentPending = pending;
  let submission = { ...structuredClone(listing), status };
  const calls = [];
  const records = [];
  const store = async (suffix = '', method = 'GET', body) => {
    calls.push({ suffix, method, body });
    if (!suffix) return {
      id: identity.productId, packageIdentityName: identity.name, publisherName: identity.publisher,
      lastPublishedApplicationSubmission: { id: '10' },
      ...(currentPending ? { pendingApplicationSubmission: { id: currentPending } } : {})
    };
    if (suffix === '/submissions/10') return {
      id: '10', status: 'Published', applicationPackages: [{ version: publishedVersion, fileStatus: 'Uploaded' }]
    };
    if (method === 'PUT') { submission = body; return body; }
    if (suffix === '/submissions/20/commit') { submission.status = 'CommitStarted'; return { status: 'CommitStarted' }; }
    if (suffix === '/submissions/20') return structuredClone(submission);
    throw new Error(`Unexpected fixture call: ${suffix}`);
  };
  const run = (previous = { phase: 'queued' }) => advanceSubmission({
    payload, previous, store, templates,
    record: async (phase, submissionId, state) => records.push({ phase, submissionId, state }),
    upload: async () => {
      calls.push({ upload: true });
      assert.equal(records.at(-1).phase, 'upload-started');
      currentPending = '20';
      if (uploadError) throw new Error('Unknown upload outcome');
    }
  });
  return { run, calls, records };
}

test('only stable published desktop releases have Store versions', () => {
  assert.equal(releaseVersion({ tag_name: 'v2.15.0', draft: false, prerelease: false }), '2.15.0');
  for (const tag of ['dsp-v2.15.0', 'v2.15.0-beta.1', 'v65536.1.0', 'v01.2.3', 'v0.0.0']) {
    assert.throws(() => releaseVersion({ tag_name: tag, draft: false, prerelease: false }));
  }
  assert.throws(() => releaseVersion({ tag_name: 'v2.15.0', draft: true, prerelease: false }));
  assert.throws(() => releaseVersion({ tag_name: 'v2.15.0', draft: false, prerelease: true }));
  assert.equal(compareVersions('2.15.0.0', '2.9.0.0'), 1);
});

test('MSIX evidence checks the exact source, real identity and hash without an installed report', () => {
  const bytes = Buffer.from('verified fixture package');
  const metadata = {
    ...payload, commit: 'a'.repeat(40),
    sha256: createHash('sha256').update(bytes).digest('hex')
  };
  const evidence = { metadata, identity, tag: payload.tag, commit: metadata.commit, bytes };
  verifyEvidence(evidence);
  for (const patch of [{ testIdentity: true }, { testOnly: true }, { commit: 'b'.repeat(40) },
    { sha256: '0'.repeat(64) }, { identity: { ...identity, productId: 'other' } },
    { identity: { ...identity, name: 'Other.App' } }, { identity: { ...identity, publisher: 'CN=Other' } },
    { tag: 'v2.14.0' }, { packageVersion: '2.14.0' }, { version: '2.14.0.0' }]) {
    assert.throws(() => verifyEvidence({ ...evidence, metadata: { ...metadata, ...patch } }));
  }
  assert.throws(() => verifyEvidence({ ...evidence, bytes: Buffer.from('changed package') }));
});

function evidenceBuildFixture() {
  const tag = 'v2.21.0';
  const commit = 'a'.repeat(40);
  const official = { id: 91, full_name: 'Frieve-A/effetune' };
  const manual = {
    id: 202, run_attempt: 2, event: 'workflow_dispatch', conclusion: 'success',
    path: '.github/workflows/desktop-release.yml', head_branch: 'main', head_sha: 'b'.repeat(40),
    display_title: `Desktop packages ${tag}`, repository: official, head_repository: official
  };
  const direct = { id: 201, head_branch: tag, head_sha: commit, conclusion: 'success' };
  const producer = {
    id: manual.id, repository_id: official.id, head_repository_id: official.id,
    head_branch: 'main', head_sha: manual.head_sha
  };
  const source = { name: 'desktop-release-source-receipt', expired: false, workflow_run: producer };
  const store = { name: 'store-msix-x64', expired: false, workflow_run: producer };
  const receipt = {
    release_tag: tag, source_sha: commit, workflow_sha: manual.head_sha,
    run_id: manual.id, run_attempt: manual.run_attempt, repository: official.full_name
  };
  const windows = {
    name: 'Windows release package / Build Windows', conclusion: 'success',
    steps: [{ name: 'Upload Microsoft Store package', conclusion: 'success' }]
  };
  const release = { tag, commit };
  const fixture = { manual, direct, source, store, receipt, windows, release, calls: [] };
  const github = async endpoint => {
    fixture.calls.push(endpoint);
    if (endpoint.includes('event=push')) return { workflow_runs: [direct] };
    if (endpoint.includes('event=workflow_dispatch')) return { workflow_runs: [manual] };
    if (endpoint.startsWith(`actions/runs/${direct.id}/artifacts`)) return { artifacts: [store] };
    if (endpoint.startsWith(`actions/runs/${manual.id}/artifacts`)) return { artifacts: [source, store] };
    if (endpoint.startsWith(`actions/runs/${manual.id}/attempts/${manual.run_attempt}/jobs`)) {
      return { jobs: [windows] };
    }
    throw new Error(`Unexpected GitHub API request: ${endpoint}`);
  };
  fixture.select = input => selectEvidenceBuild(github, input || release, async artifact => {
    assert.equal(artifact, source);
    return receipt;
  });
  return fixture;
}

test('store evidence prefers a successful exact tag-push build without querying manual builds', async () => {
  const fixture = evidenceBuildFixture();
  assert.deepEqual(await fixture.select(), { runId: fixture.direct.id });
  assert.ok(fixture.calls.every(endpoint => !endpoint.includes('workflow_dispatch')));
});

test('an official manual desktop build may supply Store evidence from the exact tagged source', async () => {
  const fixture = evidenceBuildFixture();
  fixture.direct.conclusion = 'failure';
  const expected = { runId: fixture.manual.id, runAttempt: fixture.manual.run_attempt, artifact: fixture.store };
  assert.deepEqual(await fixture.select(), expected);
  await assert.rejects(fixture.select({
    ...fixture.release, buildRunId: fixture.manual.id, buildRunAttempt: fixture.manual.run_attempt + 1
  }), /No verified retained/);
  assert.deepEqual(await fixture.select({
    ...fixture.release, buildRunId: fixture.manual.id, buildRunAttempt: fixture.manual.run_attempt
  }), expected);
});

test('manual Store evidence rejects mismatched source, repository, workflow, run, or package producer', async () => {
  for (const change of [
    ({ receipt }) => { receipt.source_sha = 'c'.repeat(40); },
    ({ receipt }) => { receipt.release_tag = 'v2.20.1'; },
    ({ receipt }) => { receipt.workflow_sha = 'c'.repeat(40); },
    ({ receipt }) => { receipt.run_attempt--; },
    ({ manual }) => { manual.path = '.github/workflows/other.yml'; },
    ({ manual }) => { manual.head_repository = { id: 1, full_name: 'Fork/effetune' }; },
    ({ store }) => { store.workflow_run = { ...store.workflow_run, id: 1 }; },
    ({ source }) => { source.expired = true; },
    ({ windows }) => { windows.steps[0].conclusion = 'skipped'; }
  ]) {
    const fixture = evidenceBuildFixture();
    fixture.direct.conclusion = 'failure';
    change(fixture);
    await assert.rejects(fixture.select(), /No verified retained/);
  }
});

test('fresh metadata updates preserve pricing, listings and images', () => {
  const updated = updateListing(listing, '2.15.0', 'https://example.test/release', templates);
  assert.deepEqual(updated.pricing, listing.pricing);
  assert.deepEqual(updated.listings['en-us'].baseListing.images, listing.listings['en-us'].baseListing.images);
  assert.equal(updated.listings['en-us'].baseListing.description, 'Preserved');
  assert.equal(updated.targetPublishMode, 'Immediate');
  assert.match(updated.listings['ja-jp'].baseListing.releaseNotes, /2\.15\.0/);
  assert.equal(listing.listings['en-us'].baseListing.releaseNotes, '');
});

test('new submission uploads once, records the ID, updates metadata and commits once', async () => {
  const fixture = harness();
  assert.equal(await fixture.run(), 'review');
  assert.equal(fixture.calls.filter(call => call.upload).length, 1);
  assert.equal(fixture.calls.filter(call => call.method === 'POST').length, 1);
  assert.deepEqual(fixture.records.map(item => item.phase),
    ['upload-started', 'uploaded', 'metadata', 'commit-started', 'review']);
  assert.ok(fixture.records.slice(1).every(item => item.submissionId === '20'));
  assert.ok(fixture.records.every(item => item.state !== 'success'));
});

test('same-version or older release never uploads or replaces a published version', async () => {
  for (const publishedVersion of ['2.15.0.0', '2.16.0.0']) {
    const fixture = harness({ publishedVersion });
    assert.equal(await fixture.run(), 'published');
    assert.ok(fixture.calls.every(call => !call.upload && call.method === 'GET'));
    assert.equal(fixture.records.at(-1).state, 'success');
  }
});

test('unowned draft is preserved, including before any new upload', async () => {
  const fixture = harness({ pending: '99' });
  await assert.rejects(fixture.run(), /unowned/);
  assert.ok(fixture.calls.every(call => call.method === 'GET'));
  assert.deepEqual(fixture.records, []);
});

test('an interrupted upload records an observed ID and is never blindly retried', async () => {
  const fixture = harness({ uploadError: true });
  await assert.rejects(fixture.run(), /Unknown upload/);
  assert.deepEqual(fixture.records.at(-1), { phase: 'upload-unknown', submissionId: '20', state: undefined });
  const resumed = harness({ pending: '20' });
  await assert.rejects(resumed.run({ phase: 'upload-unknown', submissionId: '20' }), /uncertain/);
  assert.ok(resumed.calls.every(call => call.method === 'GET'));
  const missing = harness();
  await assert.rejects(missing.run({ phase: 'upload-started' }), /unknown outcome/);
});

test('a recorded successful upload resumes without reuploading', async () => {
  const fixture = harness({ pending: '20' });
  assert.equal(await fixture.run({ phase: 'uploaded', submissionId: '20' }), 'review');
  assert.ok(fixture.calls.every(call => !call.upload));
  assert.equal(fixture.calls.filter(call => call.method === 'POST').length, 1);
});

test('uncertain commit checks its recorded ID and waits for publication', async () => {
  for (const status of ['CommitStarted', 'Certification', 'Publishing', 'Published']) {
    const fixture = harness({ pending: '20', status });
    assert.equal(await fixture.run({ phase: 'commit-started', submissionId: '20' }),
      status === 'Published' ? 'published' : 'review');
    assert.ok(fixture.calls.every(call => call.method === 'GET'));
    assert.equal(fixture.records.at(-1).state, status === 'Published' ? 'success' : undefined);
  }
  const fixture = harness({ pending: '20' });
  await assert.rejects(fixture.run({ phase: 'commit-started', submissionId: '20' }), /uncertain/);
});

test('certification failure is recorded as failure with its submission ID', async () => {
  const fixture = harness({ pending: '20', status: 'CertificationFailed' });
  await assert.rejects(fixture.run({ phase: 'review', submissionId: '20' }), /20.*failed/);
  assert.deepEqual(fixture.records.at(-1), { phase: 'rejected', submissionId: '20', state: 'failure' });
  assert.deepEqual(parseStatus({ description: 'msstore:review;submission=20' }),
    { phase: 'review', submissionId: '20' });
});

test('transport retries GET only and never exposes response secrets', async () => {
  let count = 0;
  const fetcher = async () => {
    count++;
    return { ok: false, status: 503, json: async () => ({ secret: 'do not expose' }) };
  };
  await assert.rejects(requestJson('https://example.test', {}, fetcher, async () => {}), /GET request failed/);
  assert.equal(count, 3);
  count = 0;
  await assert.rejects(requestJson('https://example.test', { method: 'POST' }, fetcher), /POST request failed/);
  assert.equal(count, 1);
});

test('credential expiry can be checked without authenticating to Store', () => {
  assert.equal(checkCredentialExpiry('2026-11-01T00:00:00Z', Date.parse('2026-10-20T00:00:00Z')), 12);
  assert.throws(() => checkCredentialExpiry(''), /EXPIRES_AT/);
  assert.throws(() => checkCredentialExpiry('2020-01-01'), /expired/);
});

test('Store releases use hosted package checks without a VM job or installed report', () => {
  const read = name => readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), 'utf8');
  const build = read('build.yml');
  const desktop = read('desktop-release.yml');
  const store = read('store-release.yml');
  assert.match(desktop, /store_msix:.*MSSTORE_BUILD_ENABLED == 'true'/);
  assert.doesNotMatch(desktop, /self-hosted|store-validation|MSSTORE_VALIDATION_ENABLED|test-msix-installed|store-msix-validation/);
  for (const job of ['linux', 'windows', 'macos']) {
    assert.match(desktop, new RegExp(`  ${job}:[\\s\\S]*?needs: preflight[\\s\\S]*?uses: \\./\\.github/workflows/build\\.yml`));
  }
  assert.ok(build.indexOf('name: Package Microsoft Store MSIX') < build.indexOf('name: Package Windows release ZIPs'));
  assert.match(store, /types: \[published\]/);
  assert.match(store, /MSSTORE_AUTOPUBLISH_ENABLED == 'true'/);
  assert.match(store, /github\.event\.release\.draft == false && github\.event\.release\.prerelease == false/);
  assert.match(store, /if: needs\.prepare\.outputs\.deployment_id != ''/);
  assert.match(store, /cancel-in-progress: false/);
  assert.doesNotMatch(store.split('  submit:')[0], /MSSTORE_CLIENT_SECRET|apppublisher@/);
  assert.doesNotMatch(store, /^\s+(?:push|pull_request):/m);
});

test('Store CLI subprocess avoids interactive reset and reports safe failure stages', async () => {
  const temporary = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'store-cli-test-')));
  const fixture = path.join(temporary, 'cli.cjs');
  const calls = path.join(temporary, 'calls.jsonl');
  const secret = 'fixture-secret-never-log';
  try {
    await fs.writeFile(fixture, `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.appendFileSync(process.env.CLI_CALLS, JSON.stringify(args) + '\\n');
      if (args.includes('--reset')) process.exit(99);
      if (args[0] === process.env.CLI_FAIL) {
        process.stdout.write(process.env.MSSTORE_CLIENT_SECRET);
        process.stderr.write('https://example.test/upload?sig=' + process.env.MSSTORE_CLIENT_SECRET);
        process.exit(23);
      }
    `);
    const env = { ...process.env, CLI_CALLS: calls, MSSTORE_TENANT_ID: 'tenant',
      MSSTORE_SELLER_ID: 'seller', MSSTORE_CLIENT_ID: 'client', MSSTORE_CLIENT_SECRET: secret };
    const execute = promisify(execFile);
    const fakeCli = (command, args, options) => {
      assert.equal(command, 'msstore');
      return execute(process.execPath, [fixture, ...args], options);
    };
    const readCalls = async () => (await fs.readFile(calls, 'utf8')).trim().split('\n').map(JSON.parse);
    await uploadWithStoreCli('package.msix', identity.productId, env, fakeCli);
    assert.deepEqual((await readCalls()).map(args => args[0]), ['reconfigure', 'publish']);
    assert.deepEqual((await readCalls())[1], ['publish', 'package.msix', '--appId', identity.productId, '--noCommit']);
    for (const [command, stage, count] of [['reconfigure', 'configuration', 1], ['publish', 'package upload', 2]]) {
      await fs.writeFile(calls, '');
      await assert.rejects(uploadWithStoreCli('package.msix', identity.productId,
        { ...env, CLI_FAIL: command }, fakeCli), error => {
        assert.ok(error.message.includes(stage));
        assert.match(error.message, /exit 23/);
        assert.ok(!error.stack.includes(secret));
        assert.ok(!error.message.includes('sig='));
        assert.equal(error.cause, undefined);
        return true;
      });
      const observed = await readCalls();
      assert.equal(observed.length, count);
      assert.ok(observed.every(args => !args.includes('--reset')));
    }
  } finally {
    await fs.rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
