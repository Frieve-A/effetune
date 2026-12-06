import { zip } from '../helpers/archive-fixtures.mjs';
import { createBlobSource } from '../../js/library/archive/archive-reader.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BoundedScanService,
  DEFAULT_SCAN_SERVICE_CONFIG,
  ScanServiceError
} from '../../js/library/scan/bounded-scan-service.js';
import {
  MetadataParseService,
  classifyMetadataParseError,
  metadataParseEligibility
} from '../../js/library/scan/metadata-parse-service.js';
import { createCueDirectoryStageHandler } from '../helpers/cue-directory-stage-repository.mjs';

function createRepository(options = {}) {
  const calls = [];
  let preflightCalls = 0;
  const repository = {
    calls,
    async beginScanFolder(input) {
      calls.push(['begin', input]);
      return {
        scanId: input.scanId,
        folderId: input.folderId,
        generation: options.generation ?? 7,
        lifecycleVersion: input.expectedLifecycleVersion,
        parserVersion: 'parser-1',
        continuityBroken: input.resume,
        sweepEligibility: input.resume ? 'INELIGIBLE' : 'PENDING',
        visitedFiles: input.resume ? (options.visitedFiles ?? 0) : 0,
        committedBatches: input.resume ? (options.committedBatches ?? 0) : 0,
        metadataCursor: input.resume ? (options.metadataCursor ?? null) : null
      };
    },
    async preflightScanBatch(input) {
      calls.push(['preflight', input]);
      preflightCalls += 1;
      if (options.preflightFailsAt === preflightCalls) {
        return { ok: false, availableBytes: 10, requiredAvailableBytes: 30, shortfallBytes: 20 };
      }
      return { ok: true };
    },
    async commitScanSeenBatch(input) {
      calls.push(['commit', input]);
      if (options.commitError) throw options.commitError;
      return { committed: true };
    },
    async scanTraversalQueue() {
      assert.fail('unexpected traversal spill');
    },
    async listMetadataCandidates() {
      return { items: [], nextCursor: null };
    },
    async advanceScanMetadataCursor(input) {
      calls.push(['metadata-cursor', input]);
      return { cursor: input.cursor };
    },
    async markScanEnumerationIneligible(input) {
      calls.push(['ineligible', input]);
    },
    async recordScanErrors(input) {
      calls.push(['errors', input]);
    },
    async finalizeScanEnumeration(input) {
      calls.push(['finalize', input]);
      const eligible = !input.continuityBroken && input.enumerationErrorCount === 0;
      return {
        sweepEligibility: eligible ? 'ELIGIBLE' : 'INELIGIBLE',
        continuityBroken: input.continuityBroken,
        enumerationErrorCount: input.enumerationErrorCount,
        sweepBlockReason: eligible ? null : 'not-clean'
      };
    },
    async enqueueScanSweep(input) {
      calls.push(['enqueue-sweep', input]);
    },
    async runScanSweep(input) {
      calls.push(['run-sweep', input]);
    },
    async completeScanFolder(input) {
      calls.push(['complete', input]);
    },
    async completeScanFolderNoSweep(input) {
      calls.push(['complete-no-sweep', input]);
    },
    async pauseScanFolder(input) {
      calls.push(['pause', input]);
    },
    async claimMetadataParse(input) {
      calls.push(['metadata-claim', input]);
      return { claim: { ...input } };
    },
    async completeMetadataParseSuccess(input) {
      calls.push(['metadata-success', input]);
      return { committed: true };
    },
    async completeMetadataParseFailure(input) {
      calls.push(['metadata-failure', input]);
      return { committed: true };
    },
    async requeueLatestMetadata(input) {
      calls.push(['metadata-requeue', input]);
    },
    async recoverInterruptedMetadataClaims(input) {
      calls.push(['metadata-recover', input]);
      return { changed: 1 };
    }
  };
  repository.cueDirectoryStage = createCueDirectoryStageHandler(repository);
  return repository;
}

function createFilesystem(count, options = {}) {
  const enumerated = [];
  return {
    enumerated,
    async *enumerateDirectory({ relativeDirectory }) {
      enumerated.push(relativeDirectory);
      if (relativeDirectory !== '') return;
      for (let index = 0; index < count; index += 1) {
        if (options.errorEvery && index % options.errorEvery === 0) {
          yield { kind: 'error', name: `bad-${index}`, error: { code: 'EACCES' }, phase: 'directory-open' };
        } else {
          yield { kind: 'file', name: `Track-${index}.flac`, path: `D:/Music/Track-${index}.flac` };
        }
      }
    },
    async statFile({ entry }) {
      const index = Number.parseInt((entry.name ?? entry.relativePath).match(/\d+/)?.[0] ?? '0', 10);
      return { fileIdentity: `file-${index}`, size: 1000 + index, mtimeMs: 2000 + index };
    }
  };
}

function createService({ repository, filesystem, progress = [], now } = {}) {
  return new BoundedScanService({
    repository,
    filesystem,
    metadataParser: { async parse() { return {}; } },
    onProgress: value => progress.push(value),
    now,
    config: { maxBatchDelayMs: 10000 }
  });
}

const folder = { id: 'folder-1', path: 'D:/Music', normalizedRoot: 'd:/music', lifecycleVersion: 3 };

test('bounded scan commits first-of capped batches without knownFiles or all-path input', async () => {
  const repository = createRepository();
  const filesystem = createFilesystem(1201);
  const progress = [];
  let clock = 0;
  const service = createService({ repository, filesystem, progress, now: () => (clock += 10) });

  const result = await service.runFolder({ scanId: 'scan-1', folder });
  const commits = repository.calls.filter(([name]) => name === 'commit').map(([, input]) => input);

  assert.equal(result.status, 'completed');
  assert.equal(result.counts.found, 1201);
  assert.deepEqual(commits.map(commit => commit.observations.length), [500, 500, 201]);
  assert.ok(commits.every(commit => commit.maxTracks === 500 && commit.maxBytes === 4 * 1024 * 1024));
  assert.equal(repository.calls.filter(([name]) => name === 'preflight').length, commits.length + 1);
  assert.deepEqual(filesystem.enumerated, ['']);
  assert.equal(progress[0].counts.enumerated, 0);
  assert.ok(progress.some(event => event.counts.enumerated > 0 && event.counts.enumerated < 1201));
  assert.equal(progress.at(-1).counts.enumerated, 1201);
  assert.equal(repository.calls.filter(([name]) => name === 'enqueue-sweep').length, 1);
  assert.ok(progress.length <= Math.ceil(result.durationMs / 250) + 2);
  assert.equal(DEFAULT_SCAN_SERVICE_CONFIG.maxQueuedDirectories, 10000);
  assert.equal(DEFAULT_SCAN_SERVICE_CONFIG.maxQueuedDirectoryBytes, 32 * 1024 * 1024);
  assert.equal(repository.cueStageMaxPageRows, 8);
  assert.equal(repository.cueStageClearCount, 1);
});

test('resume re-enumerates from root and remains upsert-only even after a clean pass', async () => {
  const repository = createRepository({
    generation: 9,
    visitedFiles: 501,
    committedBatches: 2,
    metadataCursor: 500
  });
  const filesystem = createFilesystem(3);
  const service = createService({ repository, filesystem });

  const result = await service.runFolder({ scanId: 'scan-resume', folder, resume: true });

  assert.deepEqual(filesystem.enumerated, ['']);
  assert.equal(result.status, 'completed-no-sweep');
  assert.equal(result.generation, 9);
  assert.equal(result.counts.found, 504);
  const commit = repository.calls.find(([name]) => name === 'commit')?.[1];
  assert.equal(commit.lastCommittedBatch, 3);
  assert.deepEqual(commit.cursor, {
    lastRelativePath: 'Track-2.flac',
    visitedFiles: 504,
    committedBatches: 3
  });
  assert.equal(repository.calls.some(([name]) => name === 'enqueue-sweep'), false);
  assert.equal(repository.calls.filter(([name]) => name === 'complete-no-sweep').length, 1);
});

test('enumeration errors durably block the whole sweep while samples remain capped', async () => {
  const repository = createRepository();
  const filesystem = createFilesystem(150, { errorEvery: 1 });
  const service = createService({ repository, filesystem });

  const result = await service.runFolder({ scanId: 'scan-errors', folder });
  const errorWrites = repository.calls.filter(([name]) => name === 'errors');
  const sampleCount = errorWrites.reduce((sum, [, input]) => sum + input.samples.length, 0);

  assert.equal(result.status, 'completed-no-sweep');
  assert.equal(result.counts.enumerationErrors, 150);
  assert.equal(repository.calls.filter(([name]) => name === 'ineligible').length, 1);
  assert.ok(sampleCount <= 100);
  assert.equal(repository.calls.some(([name]) => name === 'enqueue-sweep'), false);
});

test('wide traversal spills while enumerating and visits every directory before sweeping', async () => {
  const repository = createRepository();
  const visited = [];
  const pending = [];
  const children = Array.from({ length: 140 }, (_, index) => `directory-${index}`);
  repository.scanTraversalQueue = async ({ action, directories, limit }) => {
    if (action === 'append') {
      pending.push(...directories);
      return;
    }
    assert.equal(action, 'take');
    const next = pending.splice(0, limit);
    return { directories: next, hasMore: pending.length > 0 };
  };
  const filesystem = {
    async *enumerateDirectory({ relativeDirectory }) {
      visited.push(relativeDirectory);
      if (relativeDirectory === children[0]) yield { kind: 'directory', name: 'nested' };
      if (relativeDirectory) {
        yield { kind: 'file', name: 'track.mp3' };
        return;
      }
      for (const name of children) yield { kind: 'directory', name };
      assert.ok(pending.length > 0, 'overflow must spill before directory enumeration completes');
    },
    async statFile({ entry }) {
      return { fileIdentity: entry.relativePath, size: 1024, mtimeMs: 1000 };
    }
  };
  const service = new BoundedScanService({
    repository,
    filesystem,
    metadataParser: { async parse() { return {}; } },
    config: { maxQueuedDirectories: 2, maxBatchDelayMs: 10000 }
  });

  const result = await service.runFolder({ scanId: 'scan-queue', folder });

  assert.equal(result.status, 'completed');
  assert.equal(result.counts.found, children.length + 1);
  assert.equal(result.queueHighWater.items, 2);
  assert.deepEqual(visited, ['', ...children, `${children[0]}/nested`]);
  assert.deepEqual(pending, []);
  assert.equal(repository.calls.filter(([name]) => name === 'enqueue-sweep').length, 1);
});

test('preflight shortfall pauses without entering read-only diagnostic mode', async () => {
  const repository = createRepository({ preflightFailsAt: 2 });
  const service = createService({ repository, filesystem: createFilesystem(1) });

  await assert.rejects(
    () => service.runFolder({ scanId: 'scan-storage', folder }),
    error => error instanceof ScanServiceError && error.code === 'insufficientStorage'
  );
  const pause = repository.calls.find(([name]) => name === 'pause')?.[1];
  assert.equal(pause.stopReason, 'storage');
  assert.equal(pause.sweepEligibility, 'INELIGIBLE');
  assert.equal(repository.calls.some(([name]) => name === 'read-only'), false);
});

test('actual storage write failure stays scoped to the current scan attempt', async () => {
  const failure = Object.assign(new Error('disk full at private path'), { code: 'SQLITE_FULL' });
  const repository = createRepository({ commitError: failure });
  const service = createService({ repository, filesystem: createFilesystem(1) });

  await assert.rejects(
    () => service.runFolder({ scanId: 'scan-full', folder }),
    error => error === failure
  );
  assert.equal(repository.calls.some(([name]) => name === 'read-only'), false);
  await assert.rejects(
    () => service.runFolder({ scanId: 'scan-after-full', folder }),
    error => error === failure
  );
});

test('metadata policy classifies stable errors and explicit rescan never resets the attempt counter', async () => {
  const signature = { fileIdentity: 'file-1', size: 10, mtimeMs: 20 };
  const candidate = {
    folderId: 'folder-1',
    lifecycleVersion: 3,
    generation: 8,
    relativePath: 'Track.flac',
    path: 'D:/Music/Track.flac',
    parserVersion: 'parser-1',
    storedParserVersion: 'parser-1',
    storedSignature: signature,
    observedSignature: { ...signature },
    metadataStatus: 'retryable-error',
    attemptsForSignature: 6,
    attemptedGeneration: 7
  };

  assert.equal(metadataParseEligibility(candidate), false);
  assert.equal(metadataParseEligibility(candidate, { scanReason: 'explicit-rescan' }), true);
  assert.equal(metadataParseEligibility({ ...candidate, attemptedGeneration: 8 }, { scanReason: 'explicit-rescan' }), false);
  assert.deepEqual(classifyMetadataParseError({ code: 'corrupt-container' }), {
    metadataStatus: 'terminal-error', errorCode: 'corrupt-container', retryable: false
  });
  assert.deepEqual(classifyMetadataParseError({ code: 'transport-surprise' }), {
    metadataStatus: 'retryable-error', errorCode: 'unknown-internal', retryable: true
  });
});

test('metadata claim precedes dispatch, failure preserves LKG, and stale completion is requeued', async () => {
  const repository = createRepository();
  let parseStartedAfterClaim = false;
  const parser = {
    async parse({ skipCovers }) {
      parseStartedAfterClaim = repository.calls.some(([name]) => name === 'metadata-claim');
      assert.equal(skipCovers, true);
      throw Object.assign(new Error('bad media'), { code: 'unsupported-container' });
    }
  };
  const service = new MetadataParseService({ repository, parser });
  const signature = { fileIdentity: 'file-2', size: 11, mtimeMs: 22 };
  const candidate = {
    folderId: 'folder-1', lifecycleVersion: 3, generation: 8,
    relativePath: 'Bad.flac', path: 'D:/Music/Bad.flac',
    parserVersion: 'parser-1', storedParserVersion: null,
    storedSignature: null, observedSignature: signature,
    metadataStatus: 'retryable-error', attemptsForSignature: 0, attemptedGeneration: null
  };

  const result = await service.process(candidate);
  const failure = repository.calls.find(([name]) => name === 'metadata-failure')?.[1];

  assert.equal(parseStartedAfterClaim, true);
  assert.equal(result.metadataStatus, 'terminal-error');
  assert.equal(failure.preserveLastKnownGood, true);
  assert.equal(failure.updateDerivedData, false);
  assert.equal(failure.createMinimalRecordIfNoLastKnownGood, true);

  repository.completeMetadataParseSuccess = async input => {
    repository.calls.push(['metadata-success-stale', input]);
    return { committed: false };
  };
  service.parser = { async parse() { return { title: 'New' }; } };
  const stale = await service.process({ ...candidate, metadataStatus: 'retryable-error' });
  assert.equal(stale.status, 'discarded-stale');
  assert.equal(
    repository.calls.find(([name]) => name === 'metadata-success-stale')?.[1].deferAggregateRecompute,
    true
  );
  assert.equal(repository.calls.filter(([name]) => name === 'metadata-requeue').length, 1);

  await service.recoverInterruptedClaims();
  assert.equal(repository.calls.find(([name]) => name === 'metadata-recover')?.[1].errorCode, 'service-interrupted');
});

test('metadata pages batch claims and completions around bounded concurrent parsing', async () => {
  let parsed = 0;
  const repository = createRepository();
  repository.claimMetadataParseBatch = async input => {
    repository.calls.push(['metadata-claim-batch', input]);
    return { results: input.requests.map(request => ({ claim: { ...request } })) };
  };
  repository.completeMetadataParseBatch = async input => {
    assert.equal(parsed, 6);
    repository.calls.push(['metadata-completion-batch', input]);
    return { results: input.completions.map(() => ({ committed: true })) };
  };
  let activeParsers = 0;
  let highWaterParsers = 0;
  const service = new MetadataParseService({
    repository,
    parser: {
      async parse({ relativePath }) {
        activeParsers += 1;
        highWaterParsers = Math.max(highWaterParsers, activeParsers);
        await new Promise(resolve => setTimeout(resolve, 0));
        activeParsers -= 1;
        return { title: relativePath };
      }
    }
  });
  const candidates = Array.from({ length: 6 }, (_, index) => ({
    folderId: 'folder-1', trackUid: `track-${index}`, lifecycleVersion: 3, generation: 8,
    relativePath: `Track-${index}.flac`, path: `D:/Music/Track-${index}.flac`,
    parserVersion: 'parser-1', storedParserVersion: null, storedSignature: null,
    observedSignature: { fileIdentity: `file-${index}`, size: 11 + index, mtimeMs: 22 + index },
    metadataStatus: 'retryable-error', attemptsForSignature: 0, attemptedGeneration: null
  }));

  const results = await service.processBatch(candidates, { concurrency: 2, onParsed: () => { parsed += 1; } });

  assert.deepEqual(results.map(result => result.status), Array(6).fill('committed'));
  assert.equal(highWaterParsers, 2);
  assert.equal(repository.calls.filter(([name]) => name === 'metadata-claim-batch').length, 1);
  assert.equal(repository.calls.filter(([name]) => name === 'metadata-completion-batch').length, 1);
  assert.equal(repository.calls.some(([name]) => name === 'metadata-claim'), false);
  const completions = repository.calls.find(([name]) => name === 'metadata-completion-batch')[1].completions;
  assert.ok(completions.every(completion =>
    completion.outcome === 'success' && completion.request.deferAggregateRecompute === true));
});

test('metadata batch cancellation completes every claim as retryable before aborting', async () => {
  const repository = createRepository();
  repository.claimMetadataParseBatch = async input => ({
    results: input.requests.map(request => ({ claim: { ...request } }))
  });
  let completionBatch;
  repository.completeMetadataParseBatch = async input => {
    completionBatch = input;
    return { results: input.completions.map(() => ({ committed: true })) };
  };
  const controller = new AbortController();
  const abort = Object.assign(new Error('cancel metadata page'), { name: 'AbortError' });
  const service = new MetadataParseService({
    repository,
    parser: {
      async parse() {
        controller.abort(abort);
        return {};
      }
    }
  });
  const candidates = Array.from({ length: 2 }, (_, index) => ({
    folderId: 'folder-1', trackUid: `cancel-track-${index}`, lifecycleVersion: 3, generation: 8,
    relativePath: `Cancel-${index}.flac`, path: `D:/Music/Cancel-${index}.flac`,
    parserVersion: 'parser-1', storedParserVersion: null, storedSignature: null,
    observedSignature: { fileIdentity: `cancel-file-${index}`, size: 11, mtimeMs: 22 },
    metadataStatus: 'retryable-error', attemptsForSignature: 0, attemptedGeneration: null
  }));

  await assert.rejects(
    service.processBatch(candidates, { signal: controller.signal, concurrency: 2 }),
    error => error === abort
  );
  assert.equal(completionBatch.completions.length, 2);
  assert.ok(completionBatch.completions.every(completion =>
    completion.outcome === 'failure' &&
    completion.request.metadataStatus === 'retryable-error' &&
    completion.request.errorCode === 'service-interrupted'));
});

test('metadata cancellation avoids new claims and restores a claimed item as retryable', async () => {
  const candidate = {
    folderId: 'folder-1', trackUid: 'track-1', lifecycleVersion: 3, generation: 8,
    relativePath: 'Cancel.flac', path: 'D:/Music/Cancel.flac',
    parserVersion: 'parser-1', storedParserVersion: null,
    storedSignature: null, observedSignature: { fileIdentity: 'file-1', size: 11, mtimeMs: 22 },
    metadataStatus: 'retryable-error', attemptsForSignature: 0, attemptedGeneration: null
  };

  const preClaimRepository = createRepository();
  const preClaimController = new AbortController();
  const preClaimAbort = Object.assign(new Error('cancel before claim'), { name: 'AbortError' });
  preClaimController.abort(preClaimAbort);
  const preClaimService = new MetadataParseService({
    repository: preClaimRepository,
    parser: { async parse() { throw new Error('parser must not run'); } }
  });
  await assert.rejects(
    preClaimService.process(candidate, { signal: preClaimController.signal }),
    error => error === preClaimAbort
  );
  assert.equal(preClaimRepository.calls.some(([name]) => name === 'metadata-claim'), false);

  const claimedRepository = createRepository();
  const claimedController = new AbortController();
  const claimedAbort = Object.assign(new Error('cancel after claim'), { name: 'AbortError' });
  const claimedService = new MetadataParseService({
    repository: claimedRepository,
    parser: {
      async parse() {
        claimedController.abort(claimedAbort);
        return { title: 'must not commit' };
      }
    }
  });
  await assert.rejects(
    claimedService.process(candidate, { signal: claimedController.signal }),
    error => error === claimedAbort
  );
  const failure = claimedRepository.calls.find(([name]) => name === 'metadata-failure')?.[1];
  assert.deepEqual({
    metadataStatus: failure.metadataStatus,
    errorCode: failure.errorCode,
    retryable: failure.retryable,
    preserveLastKnownGood: failure.preserveLastKnownGood,
    updateDerivedData: failure.updateDerivedData
  }, {
    metadataStatus: 'retryable-error',
    errorCode: 'service-interrupted',
    retryable: true,
    preserveLastKnownGood: true,
    updateDerivedData: false
  });
  assert.equal(claimedRepository.calls.some(([name]) => name === 'metadata-success'), false);
});

test('archive scan bounds logical tracks and blocks sweeping when storage fails', async () => {
  const repository = createRepository();
  const filesystem = createFilesystem(0);
  const scores = Array.from({ length: 501 }, (_, index) => ['scores/' + index + '.mid', 'midi']);
  const files = new Map([
    ['many.zip', zip([['__MACOSX/private.mid', ''], ['notes.txt', ''], ...scores, scores[0]], 0)],
    ['empty.zip', zip([['readme.txt', '']])],
    ['broken.zip', Buffer.from('incomplete')]
  ]);
  filesystem.enumerateDirectory = async function* () {
    for (const name of [...files.keys(), 'unavailable.zip']) yield { kind: 'file', name };
  };
  let closed = 0;
  filesystem.openFileSource = async ({ relativePath }) => {
    if (!files.has(relativePath)) throw Object.assign(new Error('offline'), { code: 'EIO' });
    return { ...createBlobSource(new Blob([files.get(relativePath)])), close() { closed++; } };
  };
  const result = await createService({ repository, filesystem }).runFolder({ scanId: 'archives', folder });
  assert.equal(result.status, 'completed-no-sweep');
  assert.equal(closed, 3);
  const observations = repository.calls.filter(([type]) => type === 'commit').flatMap(([, batch]) => batch.observations);
  assert.deepEqual(observations.map(item => item.logicalCandidates.length), [500, 0, 0]);
  assert.equal(observations[0].logicalCandidates[499].entryKey, 'archive:many.zip#scores/499.mid');
});

test('an archive rewritten during listing prevents the scan from sweeping existing tracks', async () => {
  const repository = createRepository();
  const filesystem = createFilesystem(0);
  const archive = zip([['song.mid', 'midi']]);
  let mtimeMs = 1;
  filesystem.enumerateDirectory = async function* () { yield { kind: 'file', name: 'set.zip' }; };
  filesystem.statFile = async () => ({ fileIdentity: 'archive', size: archive.length, mtimeMs });
  filesystem.openFileSource = async () => ({ size: archive.length, async read(_offset, length) {
    mtimeMs = 2;
    return new Uint8Array(length);
  }, close() {} });

  const result = await createService({ repository, filesystem }).runFolder({ scanId: 'rewritten', folder });
  assert.equal(result.status, 'completed-no-sweep');
  assert.equal(repository.calls.some(([type]) => type === 'commit' || type === 'enqueue-sweep'), false);
  assert.deepEqual(repository.calls.find(([type]) => type === 'ineligible')?.[1].sample, {
    category: 'enumeration', code: 'transient-io', path: 'set.zip', phase: 'stat', retryable: true
  });
});

test('archive scan cancellation aborts instead of recording an enumeration error', async () => {
  const repository = createRepository();
  const filesystem = createFilesystem(0);
  filesystem.enumerateDirectory = async function* () { yield { kind: 'file', name: 'set.zip' }; };
  const controller = new AbortController();
  const abort = Object.assign(new Error('cancel archive scan'), { name: 'AbortError' });
  filesystem.openFileSource = async () => {
    controller.abort(abort);
    return { ...createBlobSource(new Blob([zip([['song.mid', 'midi']])])), close() {} };
  };
  await assert.rejects(createService({ repository, filesystem }).runFolder({ scanId: 'cancel', folder, signal: controller.signal }),
    error => error === abort);
  assert.equal(repository.calls.some(([type]) => type === 'ineligible' || type === 'errors'), false);
});

test('archive admission and adjacent observations fit the serialized scan request at the 4 MiB boundary', async () => {
  const limit = 4 * 1024 * 1024;
  const name = '楽譜.zip';
  const path = 'D:/Music/' + '記録/'.repeat(30) + name;
  const observation = { relativePath: name, path, fileIdentity: 'archive', size: 1, mtimeMs: 1, logicalCandidates: [] };
  const entryName = (index, length) => 'nested/' + 'x'.repeat(length) + index + '.mid';
  const candidate = entry => {
    const entryKey = 'archive:' + name + '#' + entry;
    return { sourceKind: 'archive-entry', relativePath: name, entryKey, logicalStorageId: entryKey };
  };
  const entries = Array.from({ length: 499 }, (_, i) => entryName(i, 4100));
  const rawBytes = Buffer.byteLength(JSON.stringify([{ ...observation,
    logicalCandidates: [...entries.map(candidate), candidate(entryName(499, 0))] }]));
  const padding = Math.floor((limit - 8 - rawBytes) / 2);
  assert.ok(padding > 0 && padding < 32768);
  entries.push(entryName(499, padding));
  // The 500 rows fit in the observations array by 8–9 bytes, before the request envelope.
  const scores = zip(entries.map(entry => [entry, 'midi']), 0);
  const repository = createRepository();
  const neighbor = 'deep/'.repeat(900) + 'next.mid';
  const filesystem = {
    async *enumerateDirectory() {
      yield { kind: 'file', name, relativePath: name, path };
      yield { kind: 'file', name: 'next.mid', relativePath: neighbor, path: 'D:/Music/' + neighbor };
    },
    async statFile() { return { fileIdentity: 'archive', size: 1, mtimeMs: 1 }; },
    async openFileSource() { return { ...createBlobSource(new Blob([scores])), close() {} }; }
  };
  const result = await createService({ repository, filesystem }).runFolder({ scanId: 'boundary', folder });
  assert.equal(result.status, 'completed');
  const commits = repository.calls.filter(([type]) => type === 'commit').map(([, payload]) => payload);
  assert.deepEqual(commits.map(payload => payload.observations[0].logicalCandidates.length), [499, 1]);
  for (const payload of commits) {
    const message = { protocolVersion: 1, requestId: Number.MAX_SAFE_INTEGER, command: 'commitScanSeenBatch', payload };
    assert.ok(Buffer.byteLength(JSON.stringify(message)) <= limit);
  }
});
