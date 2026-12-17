'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { Worker, threadId } = require('node:worker_threads');

const {
  LibraryCatalogHost,
  MAX_LIBRARY_CATALOG_OUTSTANDING_REQUESTS,
  MAX_LIBRARY_CATALOG_REQUEST_BYTES,
  MAX_LIBRARY_CATALOG_RESPONSE_BYTES
} = require('../../electron/library-catalog-host.cjs');

function createTempCatalog(t, { registerCleanup = true } = {}) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'effetune-catalog-')));
  if (registerCleanup) {
    t.after(() => fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100
    }));
  }
  return {
    directory,
    dbPath: path.join(directory, 'catalog.sqlite')
  };
}

async function openCatalog(t, options = {}) {
  const fixture = createTempCatalog(t, { registerCleanup: false });
  const host = await LibraryCatalogHost.open({ dbPath: fixture.dbPath, ...options });
  t.after(async () => {
    await host.close();
    await fs.promises.rm(fixture.directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100
    });
  });
  return { ...fixture, host };
}

function createTrack(index, overrides = {}) {
  const id = String(index).padStart(6, '0');
  return {
    trackUid: `track_${id}`,
    folderId: 'folder_music',
    relativePath: `Album/Track-${id}.flac`,
    fileName: `Track-${id}.flac`,
    title: `Track ${id}`,
    artist: 'Artist',
    albumArtist: 'Album Artist',
    album: 'Album',
    genre: 'Genre',
    trackNo: index,
    durationSec: 120 + index,
    addedAt: index,
    updatedAt: index,
    ...overrides
  };
}

function createFolderDirScope(folderId, directoryPath) {
  return { folderDirKey: `${folderId.length}:${folderId}${directoryPath}` };
}

function assertElectronDirectoriesMatchTracks(dbPath) {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const expected = new Map();
    for (const track of database.prepare(`
      SELECT folder_id AS folderId, relative_path AS relativePath FROM tracks
    `).all()) {
      const segments = track.relativePath.split('/');
      segments.pop();
      let parentPath = '';
      for (let index = 0; index < segments.length; index += 1) {
        const name = segments[index];
        const relativePath = parentPath === '' ? name : `${parentPath}/${name}`;
        const key = `${track.folderId}\0${relativePath}`;
        const row = expected.get(key) ?? {
          folderId: track.folderId,
          relativePath,
          parentPath,
          name,
          directTrackCount: 0,
          recursiveTrackCount: 0
        };
        row.recursiveTrackCount += 1;
        if (index === segments.length - 1) row.directTrackCount += 1;
        expected.set(key, row);
        parentPath = relativePath;
      }
    }
    const actual = database.prepare(`
      SELECT folder_id AS folderId, relative_path AS relativePath, parent_path AS parentPath,
        name, direct_track_count AS directTrackCount,
        recursive_track_count AS recursiveTrackCount
      FROM directories ORDER BY folder_id, relative_path
    `).all().map(row => ({
      ...row,
      directTrackCount: Number(row.directTrackCount),
      recursiveTrackCount: Number(row.recursiveTrackCount)
    }));
    assert.deepEqual(actual, [...expected.values()].sort((left, right) => {
      if (left.folderId !== right.folderId) return left.folderId < right.folderId ? -1 : 1;
      if (left.relativePath === right.relativePath) return 0;
      return left.relativePath < right.relativePath ? -1 : 1;
    }));
  } finally {
    database.close();
  }
}

async function seedFolder(host, directory) {
  return host.upsertFolders([{
    id: 'folder_music',
    kind: 'electron',
    displayName: 'Music',
    path: directory,
    status: 'ok',
    lifecycleVersion: 3
  }]);
}

async function publishTrackArtwork(host, trackUid, utilitySessionId, bytes = new Uint8Array([1, 2, 3, 4])) {
  const source = await host.getArtworkSource({ trackUid });
  let claimed = await host.claimArtworkSource({
    claim: { ...source, utilitySessionId }
  });
  claimed = await host.bindArtworkSourceDetails({
    claim: claimed.claim,
    fileStat: { size: source.size, mtimeMs: source.mtimeMs },
    embeddedOffset: null,
    embeddedLength: bytes.byteLength,
    mimeType: 'image/jpeg'
  });
  const cachePolicy = { mode: 'persistent', maxBytes: 1024 * 1024 };
  const admission = await host.preflightArtworkBatch({
    claim: claimed.claim,
    estimatedRawBytes: bytes.byteLength,
    estimatedThumbnailBytes: bytes.byteLength,
    cachePolicy
  });
  assert.equal(admission.ok, true, JSON.stringify(admission));
  const published = await host.publishArtwork({
    claim: claimed.claim,
    expectedSourceClaim: claimed.claim,
    cachePolicy,
    thumbnail: { bytes, width: 1, height: 1, mimeType: 'image/jpeg' }
  });
  assert.equal(published.committed, true);
  return published.artwork.artworkId;
}

function assertTrackArtworkRemoved(dbPath, trackUid, artworkId) {
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual({ ...database.prepare(`
      SELECT
        (SELECT count(*) FROM tracks WHERE track_uid = ?) AS trackCount,
        (SELECT count(*) FROM track_artwork_sources WHERE track_uid = ?) AS sourceCount,
        (SELECT count(*) FROM artwork_claims WHERE track_uid = ?) AS claimCount,
        (SELECT ref_count FROM artwork_assets WHERE id = ?) AS refCount
    `).get(trackUid, trackUid, trackUid, artworkId) }, {
      trackCount: 0,
      sourceCount: 0,
      claimCount: 0,
      refCount: 0
    });
    assert.deepEqual(database.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    database.close();
  }
}

async function collectForward(host, firstPage, limit) {
  const rows = [...firstPage.rows];
  let cursor = firstPage.nextCursor;
  while (cursor) {
    const page = await host.readContextPage({
      contextToken: firstPage.contextToken,
      cursor,
      limit
    });
    rows.push(...page.rows);
    cursor = page.nextCursor;
  }
  return rows;
}

function assertCode(code) {
  return error => {
    assert.equal(error && error.code, code);
    return true;
  };
}

const catalogRuntimeCoreSource = fs.readFileSync(path.join(__dirname, '../../js/library/repository/catalog-runtime-core.js'), 'utf8');

test('catalog host requires a caller-supplied canonical absolute database path', async () => {
  assert.throws(() => new LibraryCatalogHost(), assertCode('invalidDatabasePath'));
  assert.throws(
    () => new LibraryCatalogHost({ dbPath: path.join('.', 'relative.sqlite') }),
    assertCode('invalidDatabasePath')
  );
  assert.throws(
    () => new LibraryCatalogHost({ dbPath: `${path.resolve('catalog.sqlite')}${path.sep}.` }),
    assertCode('invalidDatabasePath')
  );
});

test('DatabaseSync is isolated in a worker with shared schema, FTS5, WAL, and bounded capabilities', async t => {
  const { host, dbPath } = await openCatalog(t);
  const capabilities = await host.getCapabilities();
  assert.equal(threadId, 0);
  assert.notEqual(capabilities.databaseSyncThreadId, threadId);
  assert.equal(capabilities.databaseSyncInWorker, true);
  assert.equal(capabilities.schemaVersion, 3);
  assert.equal(capabilities.fts5, true);
  assert.equal(capabilities.trigram, true);
  assert.equal(capabilities.shortSearchMode, 'word-prefix');
  assert.equal(capabilities.maxQueryLimit, 500);
  assert.equal(capabilities.maxWriteBatchRows, 1000);
  assert.equal(capabilities.maxRequestBytes, MAX_LIBRARY_CATALOG_REQUEST_BYTES);
  assert.equal(capabilities.maxResponseBytes, MAX_LIBRARY_CATALOG_RESPONSE_BYTES);
  assert.equal(fs.existsSync(dbPath), true);

  const workerSource = fs.readFileSync(path.join(__dirname, '../../electron/library-catalog-worker.cjs'), 'utf8') + '\n' + catalogRuntimeCoreSource;
  const hostSource = fs.readFileSync(path.join(__dirname, '../../electron/library-catalog-host.cjs'), 'utf8');
  assert.match(workerSource, /DatabaseSync/);
  assert.doesNotMatch(hostSource, /DatabaseSync|node:sqlite/);
});

test('Electron scans reparse unchanged tracks written by the previous metadata parser', async t => {
  const { host, directory } = await openCatalog(t);
  const { metadataParseEligibility } = await import('../../js/library/scan/metadata-parse-service.js');
  await seedFolder(host, directory);
  const signature = { fileIdentity: 'unchanged-file', size: 100, mtimeMs: 200 };
  await host.upsertTracks([createTrack(1, {
    ...signature,
    metadataStatus: 'ok',
    metadataParserVersion: 'catalog-metadata-v4'
  })]);
  const scan = await host.beginScanFolder({
    scanId: 'scan-parser-version-v5', folderId: 'folder_music', normalizedRoot: directory,
    expectedLifecycleVersion: 3, resume: false, rootEnumerationRequired: true,
    continuityBroken: false, sweepEligibility: 'PENDING'
  });
  const observation = {
    relativePath: 'Album/Track-000001.flac',
    path: path.join(directory, 'Album', 'Track-000001.flac'),
    ...signature
  };
  await host.commitScanSeenBatch({
    scanId: scan.scanId, folderId: scan.folderId, generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion,
    observations: [observation], maxTracks: 500, maxBytes: 4 * 1024 * 1024,
    lastCommittedBatch: 1,
    cursor: { lastRelativePath: observation.relativePath, visitedFiles: 1, committedBatches: 1 }
  });
  const candidate = (await host.listMetadataCandidates({
    scanId: scan.scanId, folderId: scan.folderId, generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion, cursor: null, limit: 10,
    parserVersion: scan.parserVersion
  })).items[0];

  assert.equal(scan.parserVersion, 'catalog-metadata-v5');
  assert.equal(candidate.storedParserVersion, 'catalog-metadata-v4');
  assert.deepEqual(candidate.storedSignature, candidate.observedSignature);
  assert.equal(metadataParseEligibility(candidate), true);
});

test('binary-identical artwork thumbnails share one persisted blob across tracks', async t => {
  const directory = fs.mkdtempSync(path.join(process.cwd(), '.effetune-artwork-test-'));
  const dbPath = path.join(directory, 'catalog.sqlite');
  const host = await LibraryCatalogHost.open({ dbPath });
  t.after(async () => {
    await host.close();
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await seedFolder(host, directory);
  await host.upsertTracks([1, 2].map(index => createTrack(index, {
    fileIdentity: `artwork-file-${index}`,
    size: 100 + index,
    mtimeMs: 200 + index
  })));
  await host.beginArtworkUtilitySession({ utilitySessionId: 'artwork-deduplication-test' });

  const artworkIds = [];
  for (const index of [1, 2]) {
    const trackUid = `track_${String(index).padStart(6, '0')}`;
    artworkIds.push(await publishTrackArtwork(host, trackUid, 'artwork-deduplication-test'));
  }

  assert.equal(artworkIds[0], artworkIds[1]);
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const assets = database.prepare(`
      SELECT count(*) AS assetCount, COALESCE(sum(ref_count), 0) AS refCount
      FROM artwork_assets
    `).get();
    const variants = database.prepare(`
      SELECT count(*) AS variantCount, COALESCE(sum(byte_length), 0) AS storedBytes
      FROM artwork_variants WHERE variant = 'thumbnail'
    `).get();
    assert.deepEqual(
      { assetCount: Number(assets.assetCount), refCount: Number(assets.refCount) },
      { assetCount: 1, refCount: 2 }
    );
    assert.deepEqual(
      { variantCount: Number(variants.variantCount), storedBytes: Number(variants.storedBytes) },
      { variantCount: 1, storedBytes: 4 }
    );
  } finally {
    database.close();
  }

  const eviction = await host.evictArtworkCache({
    mode: 'persistent',
    maxBytes: 0,
    requiredBytes: 1,
    policy: 'lru-access-time-byte-length'
  });
  assert.deepEqual(eviction, { evictedBytes: 4, cacheBytes: 0 });
  assert.equal(await host.getCachedArtwork('track_000001'), null);
  const evictedDatabase = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual({ ...evictedDatabase.prepare(`
      SELECT
        (SELECT count(*) FROM artwork_assets) AS assetCount,
        (SELECT count(*) FROM artwork_variants) AS variantCount,
        (SELECT count(*) FROM track_artwork_sources) AS sourceCount
    `).get() }, { assetCount: 1, variantCount: 0, sourceCount: 2 });
  } finally {
    evictedDatabase.close();
  }
});

test('CUE tracks accept only supported sibling image paths as external artwork claims', async t => {
  const { dbPath, host, directory } = await openCatalog(t);
  await seedFolder(host, directory);
  const scan = await host.beginScanFolder({
    scanId: 'scan-cue-external-artwork', folderId: 'folder_music', normalizedRoot: directory,
    expectedLifecycleVersion: 3, resume: false, rootEnumerationRequired: true,
    continuityBroken: false, sweepEligibility: 'PENDING'
  });
  const trackUid = 'cue-external-artwork-track';
  const entryKey = 'cue:Album/disc.cue#1';
  const metadataClaim = await host.claimMetadataParse({
    folderId: scan.folderId, trackUid, logicalStorageId: entryKey,
    lifecycleVersion: scan.lifecycleVersion, generation: scan.generation,
    relativePath: 'Album/Track-000003.flac', parserVersion: scan.parserVersion,
    signature: { fileIdentity: 'cue-audio-file', size: 100, mtimeMs: 200 },
    cueSignature: 'cue-signature', sourceKind: 'cue-track', entryKey,
    cueRelativePath: 'Album/disc.cue', startFrame: 0, endFrame: 750,
    explicitRescan: false
  });
  await host.completeMetadataParseSuccess({
    claim: metadataClaim.claim,
    metadata: {
      title: 'Track 3', artist: 'Artist', albumArtist: 'Album Artist', album: 'Album',
      genre: 'Genre', durationSec: 10
    },
    metadataStatus: 'ok', clearErrorAndRetryState: true,
    updateLastKnownGood: true, updateDerivedData: true
  });
  const utilitySessionId = 'cue-external-artwork-test';
  await host.beginArtworkUtilitySession({ utilitySessionId });
  const embedded = await host.getArtworkSource({ trackUid });
  const externalStat = { fileIdentity: 'cover-device:inode', size: 123, mtimeMs: 456 };
  const invalid = await host.claimArtworkSource({
    claim: {
      ...embedded,
      sourceKind: 'external-file',
      canonicalSourceIdentity: 'Album/poster.jpg',
      externalArtworkStat: externalStat,
      utilitySessionId
    }
  });
  assert.equal(invalid.claim, null);

  const claimed = await host.claimArtworkSource({
    claim: {
      ...embedded,
      sourceKind: 'external-file',
      canonicalSourceIdentity: 'Album/FRONT.PNG',
      externalArtworkStat: externalStat,
      utilitySessionId
    }
  });
  assert.equal(claimed.claim.sourceKind, 'external-file');
  const cachePolicy = { mode: 'persistent', maxBytes: 1024 * 1024 };
  const preflight = await host.preflightArtworkBatch({
    claim: claimed.claim,
    estimatedRawBytes: externalStat.size,
    estimatedThumbnailBytes: 3,
    cachePolicy
  });
  assert.equal(preflight.ok, true, JSON.stringify(preflight));
  const published = await host.publishArtwork({
    claim: claimed.claim,
    expectedSourceClaim: claimed.claim,
    cachePolicy,
    thumbnail: { bytes: new Uint8Array([1, 2, 3]), width: 1, height: 1, mimeType: 'image/jpeg' }
  });
  assert.equal(published.committed, true);

  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual({ ...database.prepare(`
      SELECT source_kind AS sourceKind, canonical_source_identity AS canonicalSourceIdentity,
        external_artwork_stat_json AS externalArtworkStatJson
      FROM track_artwork_sources WHERE track_uid = ?
    `).get(trackUid) }, {
      sourceKind: 'external-file',
      canonicalSourceIdentity: 'Album/FRONT.PNG',
      externalArtworkStatJson: JSON.stringify(externalStat)
    });
  } finally {
    database.close();
  }
});

test('scoped title pages use an index without a temporary sort', async t => {
  const { dbPath } = await openCatalog(t);
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const scope of ['album_key', 'artist_key', 'genre_key', 'subfolder_key']) {
      const plan = database.prepare(`
        EXPLAIN QUERY PLAN
        SELECT track_uid FROM tracks
        WHERE ${scope} = ?
        ORDER BY sort_title, track_uid
        LIMIT 10
      `).all('scope-key');
      const index = scope === 'album_key' ? 'tracks_by_album_key_title' : 'tracks_by_title';
      assert.ok(plan.some(row => String(row.detail).includes(index)), JSON.stringify(plan));
      assert.ok(plan.every(row => !String(row.detail).includes('USE TEMP B-TREE')), JSON.stringify(plan));
    }
  } finally {
    database.close();
  }
});

test('recent scope is a stable newest-500 set across count, cursors, ordinals, and lookup', async t => {
  const { directory, host } = await openCatalog(t);
  await seedFolder(host, directory);
  const tracks = Array.from({ length: 501 }, (_, index) => createTrack(index + 1));
  await host.upsertTracks(tracks.slice(0, 500));
  await host.upsertTracks(tracks.slice(500));

  for (const [query, count] of [['000001', 0], ['000002', 1]]) {
    const filtered = await host.queryTracks({ query, scope: { recent: true }, limit: 1 });
    assert.equal(filtered.rows.length, count);
    await host.releaseContext(filtered.contextToken);
  }

  const first = await host.queryTracks({
    query: '', sort: 'added', direction: 'desc', scope: { recent: true }, limit: 137
  });
  assert.equal((await host.getContextCount({ contextToken: first.contextToken })).totalCount, 500);
  const rows = await collectForward(host, first, 137);
  assert.equal(rows.length, 500);
  assert.equal(rows[0].trackUid, 'track_000501');
  assert.equal(rows.at(-1).trackUid, 'track_000002');
  assert.equal(new Set(rows.map(row => row.trackUid)).size, 500);

  const last = await host.readContextPageAtOrdinal({
    contextToken: first.contextToken, ordinal: 499, limit: 1
  });
  assert.deepEqual(last.rows.map(row => row.trackUid), ['track_000002']);
  const finalChunk = await host.readContextPageAtOrdinal({
    contextToken: first.contextToken, ordinal: 499, limit: 137
  });
  assert.equal(finalChunk.pageStartOrdinal, 411);
  assert.equal(finalChunk.rows.length, 89);
  assert.equal(finalChunk.rows.at(-1).trackUid, 'track_000002');
  const excluded = await host.resolveEntityAnchor({
    contextToken: first.contextToken,
    entityId: 'track_000001',
    mode: 'exact',
    limit: 1
  });
  assert.equal(excluded.accepted, false);
  const included = await host.resolveEntityAnchor({
    contextToken: first.contextToken,
    entityId: 'track_000002',
    mode: 'exact',
    limit: 1
  });
  assert.equal(included.ordinal, 499);

  await host.upsertTracks([createTrack(502)]);
  const retained = await host.readContextPage({
    contextToken: first.contextToken, cursor: null, limit: 1
  });
  assert.equal(retained.rows[0].trackUid, 'track_000501');
  await host.releaseContext(first.contextToken);

  const refreshed = await host.queryTracks({
    query: '', sort: 'added', direction: 'desc', scope: { recent: true }, limit: 500
  });
  assert.equal(refreshed.rows.length, 500);
  assert.equal(refreshed.rows[0].trackUid, 'track_000502');
  assert.equal(refreshed.rows.at(-1).trackUid, 'track_000003');
  await host.releaseContext(refreshed.contextToken);
});

test('bounded writes advance catalog/scope versions and page rows expose music file paths', async t => {
  const { host, directory } = await openCatalog(t);
  const sourcePath = path.join(directory, 'Album', 'Track.flac');
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, 'audio');

  const invalidations = [];
  host.on('invalidation', event => invalidations.push(event));
  const folderWrite = await seedFolder(host, directory);
  assert.equal(folderWrite.catalogVersion, 1);
  assert.deepEqual(folderWrite.changedScopes, ['folders']);
  const trackWrite = await host.upsertTracks([createTrack(1, {
    trackUid: 'track_source',
    relativePath: 'Album/Track.flac',
    fileName: 'Track.flac',
    title: 'Source Track'
  })]);
  assert.equal(trackWrite.catalogVersion, 2);
  assert.deepEqual(trackWrite.changedScopes, ['tracks']);
  assert.equal(trackWrite.scopeVersions.tracks, 1);
  assert.equal(invalidations.length, 2);

  const counts = await host.getCounts();
  assert.equal(counts.tracks, 1);
  assert.equal(counts.folders, 1);
  const page = await host.queryTracks({ query: '', sort: 'title', direction: 'asc', limit: 1 });
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].trackUid, 'track_source');
  assert.equal(page.rows[0].durationSec, 121);
  assert.equal(page.rows[0].trackNo, 1);
  for (const field of ['folderId', 'albumKey', 'artistKey', 'genreKey', 'subfolderKey']) {
    assert.equal(Object.hasOwn(page.rows[0], field), true);
  }
  assert.equal(page.rows[0].path, sourcePath);
  assert.equal(Object.hasOwn(page.rows[0], 'relativePath'), false);
  assert.equal(Object.hasOwn(page.rows[0], 'rootPath'), false);
  await host.upsertTracks([createTrack(1, {
    trackUid: 'track_source',
    relativePath: 'Album/Track.flac',
    fileName: 'Track.flac',
    title: 'Updated Track'
  })]);
  const retainedPage = await host.readContextPage({
    contextToken: page.contextToken,
    cursor: null,
    limit: 1
  });
  assert.equal(retainedPage.rows[0].title, 'Source Track');
  assert.equal(retainedPage.catalogVersion, page.catalogVersion);

  const track = await host.getTrack('track_source');
  assert.equal(track.fileName, 'Track.flac');
  assert.equal(track.relativePath, 'Album/Track.flac');
  for (const field of ['folderId', 'albumKey', 'artistKey', 'genreKey', 'subfolderKey']) {
    assert.equal(Object.hasOwn(track, field), true);
  }
  assert.equal(Object.hasOwn(track, 'path'), false);
  assert.equal(Object.hasOwn(track, 'rootPath'), false);
  const expectedExportSource = {
    kind: 'absolute-path',
    trackUid: 'track_source',
    folderId: 'folder_music',
    lifecycleVersion: 3,
    path: sourcePath,
    physicalSourceKey: 'folder_music\0Album/Track.flac',
    sourceKind: 'file',
    entryKey: null,
    cueRelativePath: null,
    startFrame: null,
    endFrame: null
  };
  assert.deepEqual(await host.resolvePlaylistExportSource('track_source'), expectedExportSource);

  fs.unlinkSync(sourcePath);
  await host.upsertFolders([{
    id: 'folder_music',
    kind: 'electron',
    displayName: 'Music',
    path: directory,
    status: 'needs-permission',
    lifecycleVersion: 3
  }]);
  assert.deepEqual(await host.resolvePlaylistExportSource('track_source'), expectedExportSource);
});

test('Electron file paths sort and page by their full absolute path', async t => {
  const { host, directory } = await openCatalog(t);
  await seedFolder(host, directory);
  await host.upsertTracks([
    createTrack(1, { relativePath: 'Z/Last.flac', title: 'First' }),
    createTrack(2, { relativePath: 'A/First.flac', title: 'Last' }),
    createTrack(3, { relativePath: 'M/Middle.flac', title: 'Middle' }),
    createTrack(4, { relativePath: 'A0.flac', title: 'Prefix' }),
    createTrack(5, { relativePath: 'A/B.flac', title: 'Nested' })
  ]);
  const expected = ['Z/Last.flac', 'A/First.flac', 'M/Middle.flac', 'A0.flac', 'A/B.flac']
    .map(relative => path.join(directory, ...relative.split('/')))
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  for (const direction of ['asc', 'desc']) {
    const request = { query: '', sort: 'path', direction, limit: 1 };
    let page = await host.queryTracks(request);
    const paths = [page.rows[0].path];
    while (page.nextCursor) {
      page = await host.queryTracks({ ...request, contextToken: page.contextToken, cursor: page.nextCursor });
      paths.push(page.rows[0].path);
    }
    assert.deepEqual(paths, direction === 'asc' ? expected : [...expected].reverse());
    const previous = await host.queryTracks({ ...request, contextToken: page.contextToken, cursor: page.previousCursor });
    assert.equal(previous.rows[0].path, paths.at(-2));
    await host.releaseContext(page.contextToken);
  }
});

test('file paths preserve CUE ordering and archive entry identity in both catalogs', async t => {
  const { initializeWebSqliteRuntime, dispatchWebSqliteCommand } = await import('../../js/library/repository/web-sqlite-runtime.js');
  for (const backend of ['Electron', 'Web']) await t.test(backend, async t => {
    const fixture = backend === 'Electron' ? await openCatalog(t) : createTempCatalog(t, { registerCleanup: false });
    let host = fixture?.host;
    if (!host) {
      await initializeWebSqliteRuntime(new DatabaseSync(fixture.dbPath));
      t.after(async () => {
        dispatchWebSqliteCommand('close', {});
        await fs.promises.rm(fixture.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      });
      host = {
        upsertFolders: folders => dispatchWebSqliteCommand('upsertFolders', { folders }),
        releaseContext: contextToken => dispatchWebSqliteCommand('releaseContext', { contextToken })
      };
      for (const command of ['beginScanFolder', 'claimMetadataParse', 'completeMetadataParseSuccess', 'queryTracks']) {
        host[command] = payload => dispatchWebSqliteCommand(command, payload);
      }
    }
    const directory = backend === 'Electron' ? fixture.directory : '/Music';
    await seedFolder(host, directory);
    const scan = await host.beginScanFolder({
      scanId: 'cue-file-order', folderId: 'folder_music', normalizedRoot: directory,
      expectedLifecycleVersion: 3, resume: false, rootEnumerationRequired: true,
      continuityBroken: false, sweepEligibility: 'INELIGIBLE'
    });
    for (const [trackUid, trackNo] of [['uid-b', 2], ['uid-a', 10], ['uid-z', 1]]) {
      const entryKey = `cue:Album/disc.cue#${trackNo}`;
      const { claim } = await host.claimMetadataParse({
        folderId: 'folder_music', trackUid, logicalStorageId: entryKey,
        lifecycleVersion: scan.lifecycleVersion, generation: scan.generation,
        relativePath: 'Album/Image.flac', parserVersion: scan.parserVersion,
        signature: { fileIdentity: 'cue-image', size: 1000, mtimeMs: 2000 },
        cueSignature: 'cue-signature', sourceKind: 'cue-track', entryKey,
        cueRelativePath: 'Album/disc.cue', startFrame: trackNo * 750, endFrame: (trackNo + 1) * 750,
        explicitRescan: false
      });
      await host.completeMetadataParseSuccess({ claim, metadata: { title: trackUid, trackNo },
        metadataStatus: 'ok', clearErrorAndRetryState: true, updateLastKnownGood: true, updateDerivedData: true });
    }
    for (const sort of ['path', 'trackNo']) {
      for (const direction of ['asc', 'desc']) {
        const request = { query: '', sort, direction, limit: 1 };
        let page = await host.queryTracks(request);
        const numbers = [page.rows[0].trackNo];
        while (page.nextCursor) {
          page = await host.queryTracks({ ...request, contextToken: page.contextToken, cursor: page.nextCursor });
          numbers.push(page.rows[0].trackNo);
        }
        assert.deepEqual(numbers, direction === 'asc' ? [1, 2, 10] : [10, 2, 1]);
        const previous = await host.queryTracks({ ...request, contextToken: page.contextToken, cursor: page.previousCursor });
        assert.equal(previous.rows[0].trackNo, 2);
        assert.equal(previous.rows[0].cueRelativePath, 'Album/disc.cue');
        await host.releaseContext(page.contextToken);
      }
    }

    const relativePath = 'Album #7/Score #🎵.zip';
    const entryKeyPrefix = `archive:${relativePath}#`;
    const entryPaths = ['Set #1/Track #🎵.mid', 'Set #2/Track #🎵.mid'];
    for (const [index, entryPath] of entryPaths.entries()) {
      const entryKey = entryKeyPrefix + entryPath;
      const { claim } = await host.claimMetadataParse({
        folderId: 'folder_music', trackUid: `archive-${index}`, logicalStorageId: entryKey,
        lifecycleVersion: scan.lifecycleVersion, generation: scan.generation, relativePath,
        parserVersion: scan.parserVersion, signature: { fileIdentity: 'archive', size: 1000, mtimeMs: 2000 },
        sourceKind: 'archive-entry', entryKey, explicitRescan: false
      });
      await host.completeMetadataParseSuccess({ claim, metadata: { title: entryPath },
        metadataStatus: 'ok', clearErrorAndRetryState: true, updateLastKnownGood: true, updateDerivedData: true });
    }
    const archivePage = await host.queryTracks({ query: '', sort: 'path', direction: 'asc', limit: 10 });
    const archiveRows = archivePage.rows.filter(row => row.sourceKind === 'archive-entry');
    assert.deepEqual(archiveRows.map(row => row.entryKey.slice(row.archiveEntryOffset)).sort(), entryPaths);
    assert.equal(new Set(archiveRows.map(row => row.path)).size, 1);
    assert.ok(archiveRows.every(row => !Object.hasOwn(row, 'relativePath') && !Object.hasOwn(row, 'cueRelativePath')));
    await host.releaseContext(archivePage.contextToken);
  });
});

test('Electron folder browsing mirrors physical hierarchy counts and direct-track scopes', async t => {
  const { host, directory, dbPath } = await openCatalog(t);
  await seedFolder(host, directory);
  await host.upsertTracks([
    createTrack(1, { trackUid: 'root', relativePath: 'Root.flac', metadataStatus: 'parsing' }),
    createTrack(2, {
      trackUid: 'a-direct', relativePath: 'A/Direct.flac', metadataStatus: 'terminal-error'
    }),
    createTrack(3, { trackUid: 'a-deep-1', relativePath: 'A/B/One.flac' }),
    createTrack(4, { trackUid: 'a-deep-2', relativePath: 'A/B/Two.flac' }),
    createTrack(5, { trackUid: 'a2-direct', relativePath: 'A2/Other.flac' }),
    createTrack(6, { trackUid: 'percent', relativePath: '%_/Track.flac' }),
    createTrack(7, { trackUid: 'cafe', relativePath: 'Cafe/Track.flac' }),
    createTrack(8, { trackUid: 'accent', relativePath: 'Café/Track.flac' }),
    createTrack(9, { trackUid: 'fullwidth', relativePath: 'A／B/Track.flac' }),
    createTrack(10, { trackUid: 'unicode', relativePath: '音楽😀/子/Track.flac' })
  ]);

  assertElectronDirectoriesMatchTracks(dbPath);
  assert.deepEqual(await host.browseFolderChildren({
    folderId: 'folder_music', path: '', limit: 20
  }), {
    children: [
      { name: '%_', segments: ['%_'], directTrackCount: 1, recursiveTrackCount: 1 },
      { name: 'A', segments: ['A'], directTrackCount: 1, recursiveTrackCount: 3 },
      { name: 'A2', segments: ['A2'], directTrackCount: 1, recursiveTrackCount: 1 },
      { name: 'A／B', segments: ['A／B'], directTrackCount: 1, recursiveTrackCount: 1 },
      { name: 'Cafe', segments: ['Cafe'], directTrackCount: 1, recursiveTrackCount: 1 },
      { name: 'Café', segments: ['Café'], directTrackCount: 1, recursiveTrackCount: 1 },
      {
        name: '音楽😀', segments: ['音楽😀', '子'],
        directTrackCount: 1, recursiveTrackCount: 1
      }
    ],
    hasMore: false,
    cursor: null,
    nodeExists: true
  });
  assert.deepEqual(await host.browseFolderChildren({
    folderId: 'folder_music', path: 'A', limit: 20
  }), {
    children: [{ name: 'B', segments: ['B'], directTrackCount: 2, recursiveTrackCount: 2 }],
    hasMore: false,
    cursor: null,
    nodeExists: true
  });
  assert.equal((await host.browseFolderChildren({
    folderId: 'folder_music', path: 'Missing/Node', limit: 20
  })).nodeExists, false);

  const rootScope = createFolderDirScope('folder_music', '');
  const nestedScope = createFolderDirScope('folder_music', 'A');
  for (const [directoryPath, expectedCount] of [['', 10], ['A', 3], ['A/B', 2]]) {
    const subtree = await host.queryTracks({
      scope: { folderSubtreeKey: createFolderDirScope('folder_music', directoryPath).folderDirKey },
      query: 'flac', limit: 20
    });
    assert.equal(subtree.rows.length, expectedCount);
    await host.releaseContext(subtree.contextToken);
  }
  assert.deepEqual((await host.queryTracks({
    query: '', sort: 'title', direction: 'asc', scope: rootScope, limit: 20
  })).rows.map(row => row.trackUid), ['root']);
  assert.deepEqual((await host.queryTracks({
    query: '', sort: 'title', direction: 'asc', scope: nestedScope, limit: 20
  })).rows.map(row => row.trackUid), ['a-direct']);
  const context = await host.createContext({
    query: '', sort: 'title', direction: 'asc', scope: nestedScope
  });
  assert.equal((await host.getContextCount({ contextToken: context.contextToken })).totalCount, 1);

  await host.upsertTracks([createTrack(3, {
    trackUid: 'a-deep-1', relativePath: 'Moved/One.flac'
  })]);
  assertElectronDirectoriesMatchTracks(dbPath);
  assert.deepEqual((await host.browseFolderChildren({
    folderId: 'folder_music', path: 'A', limit: 20
  })).children, [{ name: 'B', segments: ['B'], directTrackCount: 1, recursiveTrackCount: 1 }]);

  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rootDirectTrackPlan = database.prepare(`
      EXPLAIN QUERY PLAN
      SELECT count(*) FROM tracks INDEXED BY tracks_root_direct_by_folder
      WHERE folder_id = ? AND instr(relative_path, '/') = 0
    `).all('folder_music');
    assert.ok(rootDirectTrackPlan.some(row => (
      String(row.detail).includes('tracks_root_direct_by_folder') &&
      String(row.detail).includes('folder_id=?')
    )), JSON.stringify(rootDirectTrackPlan));
    const directoryCleanupPlan = database.prepare(`
      EXPLAIN QUERY PLAN
      DELETE FROM directories
      WHERE folder_id = ? AND relative_path = ? AND recursive_track_count = 0
    `).all('folder_music', 'A');
    assert.ok(directoryCleanupPlan.some(row => (
      String(row.detail).includes('sqlite_autoindex_directories_1') &&
      String(row.detail).includes('folder_id=? AND relative_path=?')
    )), JSON.stringify(directoryCleanupPlan));
  } finally {
    database.close();
  }
  const workerSource = fs.readFileSync(
    path.join(__dirname, '../../electron/library-catalog-worker.cjs'),
    'utf8'
  ) + '\n' + catalogRuntimeCoreSource;
  assert.match(workerSource, /DELETE FROM directories\s+WHERE folder_id = \? AND relative_path = \? AND recursive_track_count = 0/);
  assert.doesNotMatch(workerSource, /DELETE FROM directories WHERE folder_id = \? AND recursive_track_count = 0/);
  assert.match(workerSource, /folder_id = \?[\s\S]*instr\(t\.relative_path, '\/'\) = 0/);

  for (const request of [
    { folderId: 'folder_music', path: '', limit: 20, extra: true },
    { folderId: '', path: '', limit: 20 },
    { folderId: 'folder_music', path: '..', limit: 20 },
    { folderId: 'folder_music', path: 'A\\B', limit: 20 },
    { folderId: 'folder_music', path: '', cursor: 'A/B', limit: 20 },
    { folderId: 'folder_music', path: '', limit: 501 }
  ]) {
    await assert.rejects(host.browseFolderChildren(request));
  }
  await assert.rejects(host.createContext({
    query: '', sort: 'title', direction: 'asc',
    scope: { folderDirKey: '12:folder_musicA', folderKey: 'folder_music' }
  }), assertCode('invalidScope'));
});

test('Electron folder browsing compresses single-child chains without changing cursors', async t => {
  const { host, directory, dbPath } = await openCatalog(t);
  await seedFolder(host, directory);
  await host.upsertTracks([
    createTrack(1, { trackUid: 'chain-one', relativePath: 'A/B/C/One.flac' }),
    createTrack(2, { trackUid: 'chain-two', relativePath: 'A/B/C/Two.flac' }),
    createTrack(3, { trackUid: 'direct-own', relativePath: 'Direct/Stop/Own.flac' }),
    createTrack(4, { trackUid: 'direct-deep', relativePath: 'Direct/Stop/Next/Deep.flac' }),
    createTrack(5, { trackUid: 'branch-left', relativePath: 'Branch/Left/Track.flac' }),
    createTrack(6, { trackUid: 'branch-right', relativePath: 'Branch/Right/Track.flac' }),
    createTrack(7, { trackUid: 'unicode-chain', relativePath: '日本語/フォルダ/🎵/Track.flac' }),
    createTrack(8, { trackUid: 'page-a', relativePath: 'Paging/A/One/Track.flac' }),
    createTrack(9, { trackUid: 'page-b', relativePath: 'Paging/B/Two/Track.flac' })
  ]);
  const database = new DatabaseSync(dbPath);
  try {
    database.prepare(`
      INSERT INTO directories(
        folder_id, relative_path, parent_path, name, direct_track_count, recursive_track_count
      ) VALUES ('folder_music', 'Leaf', '', 'Leaf', 0, 0)
    `).run();
  } finally {
    database.close();
  }

  const children = (await host.browseFolderChildren({
    folderId: 'folder_music', path: '', limit: 20
  })).children;
  const childByName = new Map(children.map(child => [child.name, child]));
  assert.deepEqual(childByName.get('A'), {
    name: 'A', segments: ['A', 'B', 'C'], directTrackCount: 2, recursiveTrackCount: 2
  });
  assert.deepEqual(childByName.get('Direct'), {
    name: 'Direct', segments: ['Direct', 'Stop'], directTrackCount: 1, recursiveTrackCount: 2
  });
  assert.deepEqual(childByName.get('Branch'), {
    name: 'Branch', segments: ['Branch'], directTrackCount: 0, recursiveTrackCount: 2
  });
  assert.deepEqual(childByName.get('Leaf'), {
    name: 'Leaf', segments: ['Leaf'], directTrackCount: 0, recursiveTrackCount: 0
  });
  assert.deepEqual(childByName.get('日本語'), {
    name: '日本語', segments: ['日本語', 'フォルダ', '🎵'],
    directTrackCount: 1, recursiveTrackCount: 1
  });

  const firstPage = await host.browseFolderChildren({
    folderId: 'folder_music', path: 'Paging', limit: 1
  });
  assert.deepEqual(firstPage, {
    children: [{
      name: 'A', segments: ['A', 'One'], directTrackCount: 1, recursiveTrackCount: 1
    }],
    hasMore: true,
    cursor: 'A',
    nodeExists: true
  });
  assert.equal(firstPage.cursor, firstPage.children[0].segments[0]);
  const secondPage = await host.browseFolderChildren({
    folderId: 'folder_music', path: 'Paging', cursor: firstPage.cursor, limit: 1
  });
  assert.deepEqual(secondPage, {
    children: [{
      name: 'B', segments: ['B', 'Two'], directTrackCount: 1, recursiveTrackCount: 1
    }],
    hasMore: false,
    cursor: null,
    nodeExists: true
  });
  assert.deepEqual([...firstPage.children, ...secondPage.children].map(child => child.name), ['A', 'B']);
});

test('Electron folder browsing enforces chain depth, path length, and response byte limits', async t => {
  const { host, directory, dbPath } = await openCatalog(t);
  await seedFolder(host, directory);
  const depthSegments = Array.from(
    { length: 65 },
    (_, index) => `Depth-${String(index + 1).padStart(2, '0')}`
  );
  await host.upsertTracks([createTrack(1, {
    trackUid: 'depth-limit', relativePath: `${depthSegments.join('/')}/Track.flac`
  })]);

  const longName = 'x'.repeat(32768 - 'Length/'.length);
  const maximumPath = `Length/${longName}`;
  const database = new DatabaseSync(dbPath);
  try {
    const insertDirectory = database.prepare(`
      INSERT INTO directories(
        folder_id, relative_path, parent_path, name, direct_track_count, recursive_track_count
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    insertDirectory.run('folder_music', 'Length', '', 'Length', 0, 1);
    insertDirectory.run('folder_music', maximumPath, 'Length', longName, 0, 1);
    insertDirectory.run('folder_music', `${maximumPath}/Tail`, maximumPath, 'Tail', 1, 1);
  } finally {
    database.close();
  }

  const rootChildren = (await host.browseFolderChildren({
    folderId: 'folder_music', path: '', limit: 20
  })).children;
  const depthChild = rootChildren.find(child => child.name === depthSegments[0]);
  assert.equal(depthChild.segments.length, 64);
  assert.deepEqual(depthChild.segments, depthSegments.slice(0, 64));
  assert.equal(depthChild.directTrackCount, 0);
  const finalDepthPage = await host.browseFolderChildren({
    folderId: 'folder_music', path: depthSegments.slice(0, 64).join('/'), limit: 20
  });
  assert.deepEqual(finalDepthPage.children, [{
    name: depthSegments[64], segments: [depthSegments[64]],
    directTrackCount: 1, recursiveTrackCount: 1
  }]);

  const lengthChild = rootChildren.find(child => child.name === 'Length');
  assert.deepEqual(lengthChild.segments, ['Length', longName]);
  assert.equal(lengthChild.segments.join('/').length, 32768);
  assert.equal(lengthChild.directTrackCount, 0);
  assert.deepEqual((await host.browseFolderChildren({
    folderId: 'folder_music', path: maximumPath, limit: 20
  })).children, [{
    name: 'Tail', segments: ['Tail'], directTrackCount: 1, recursiveTrackCount: 1
  }]);

  const budgetRootCount = 160;
  const longSegments = Array.from({ length: 7 }, () => '音'.repeat(200));
  await host.upsertTracks(Array.from({ length: budgetRootCount }, (_, index) => {
    const root = `Budget-${String(index).padStart(3, '0')}`;
    return createTrack(index + 2, {
      trackUid: `budget-${index}`,
      relativePath: `${[root, ...longSegments].join('/')}/Track.flac`
    });
  }));
  const budgetPage = await host.browseFolderChildren({
    folderId: 'folder_music', path: '', limit: 500
  });
  assert.ok(budgetPage.children.length > 0);
  const childBytes = Buffer.byteLength(JSON.stringify(budgetPage.children[0])) + 1;
  assert.equal(budgetPage.children.length, Math.floor((512 * 1024 - 128) / childBytes));
  assert.ok(budgetPage.children.every(child => child.segments.length === 8));
  assert.equal(budgetPage.hasMore, true);
  assert.equal(budgetPage.cursor, budgetPage.children.at(-1).segments[0]);
});

test('Electron startup rebuilds directory rows when generation and watermark diverge', async t => {
  const { directory, dbPath } = createTempCatalog(t, { registerCleanup: false });
  let host = await LibraryCatalogHost.open({ dbPath });
  t.after(async () => {
    if (host) await host.close();
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100
    });
  });
  await seedFolder(host, directory);
  await host.upsertTracks([createTrack(1, {
    trackUid: 'reopen-directory-track',
    relativePath: 'Before/Track.flac'
  })]);
  await host.close();
  host = null;

  const database = new DatabaseSync(dbPath);
  try {
    database.prepare(`
      UPDATE tracks SET relative_path = 'After/Track.flac'
      WHERE track_uid = 'reopen-directory-track'
    `).run();
    const divergent = database.prepare(`
      SELECT
        (SELECT generation FROM directories_sync WHERE id = 1) AS generation,
        (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'directories_watermark') AS watermark
    `).get();
    assert.ok(divergent.generation > divergent.watermark);
  } finally {
    database.close();
  }

  host = await LibraryCatalogHost.open({ dbPath });
  assertElectronDirectoriesMatchTracks(dbPath);
  const reopenedDatabase = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const synchronized = reopenedDatabase.prepare(`
      SELECT
        (SELECT generation FROM directories_sync WHERE id = 1) AS generation,
        (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'directories_watermark') AS watermark
    `).get();
    assert.equal(synchronized.generation, synchronized.watermark);
  } finally {
    reopenedDatabase.close();
  }
});

test('canonical keyset cursors traverse duplicate sort keys forward and backward without duplicates or omissions', async t => {
  const { host, directory } = await openCatalog(t);
  await seedFolder(host, directory);
  const expected = [];
  const tracks = [];
  for (let index = 0; index < 137; index += 1) {
    const track = createTrack(index, { title: 'Same title' });
    tracks.push(track);
    expected.push(track.trackUid);
  }
  await host.upsertTracks(tracks);
  expected.sort();

  const first = await host.queryTracks({ query: '', sort: 'title', direction: 'asc', limit: 11 });
  const forward = await collectForward(host, first, 11);
  assert.deepEqual(forward.map(row => row.trackUid), expected);
  assert.equal(new Set(forward.map(row => row.trackUid)).size, expected.length);

  let page = first;
  while (page.nextCursor) {
    page = await host.readContextPage({ contextToken: first.contextToken, cursor: page.nextCursor, limit: 11 });
  }
  const backwardPages = [page.rows.map(row => row.trackUid)];
  while (page.previousCursor) {
    page = await host.readContextPage({ contextToken: first.contextToken, cursor: page.previousCursor, limit: 11 });
    backwardPages.push(page.rows.map(row => row.trackUid));
  }
  const backward = backwardPages.reverse().flat();
  assert.deepEqual(backward, expected);

  const cursorPayload = JSON.parse(Buffer.from(first.nextCursor.split('.')[1], 'base64url').toString('utf8'));
  const malformed = `c1.${Buffer.from(JSON.stringify({ ...cursorPayload, extra: true })).toString('base64url')}`;
  await assert.rejects(
    host.readContextPage({ contextToken: first.contextToken, cursor: malformed, limit: 11 }),
    assertCode('malformedCursor')
  );
});

test('trigram substring and short word-prefix searches return matches from every search field', async t => {
  const { host, directory } = await openCatalog(t);
  await seedFolder(host, directory);
  const fixtures = [
    createTrack(1, { trackUid: 'by_title', title: 'NeedleTitle' }),
    createTrack(2, { trackUid: 'by_artist', artist: 'NeedleArtist' }),
    createTrack(3, { trackUid: 'by_album_artist', albumArtist: 'QuartzCredit' }),
    createTrack(4, { trackUid: 'by_album', album: 'CobaltRecord' }),
    createTrack(5, { trackUid: 'by_genre', genre: 'NeedleGenre' }),
    createTrack(6, { trackUid: 'by_file', fileName: 'NeedleFile.flac' }),
    createTrack(7, { trackUid: 'by_path', relativePath: 'NeedlePath/Track.flac' }),
    createTrack(8, {
      trackUid: 'cross_fields',
      title: 'Crimson',
      artist: 'Voyager',
      genre: 'ロック'
    })
  ];
  await host.upsertTracks(fixtures);

  for (const [query, trackUid] of [
    ['needletitle', 'by_title'],
    ['needleartist', 'by_artist'],
    ['quartzcredit', 'by_album_artist'],
    ['cobaltrecord', 'by_album'],
    ['needlegenre', 'by_genre'],
    ['needlefile', 'by_file'],
    ['needlepath', 'by_path']
  ]) {
    const page = await host.queryTracks({ query, limit: 20 });
    assert.deepEqual(page.rows.map(row => row.trackUid), [trackUid]);
    await host.releaseContext(page.contextToken);
  }
  const cross = await host.queryTracks({ query: 'imson yage', limit: 20 });
  assert.deepEqual(cross.rows.map(row => row.trackUid), ['cross_fields']);
  await host.releaseContext(cross.contextToken);
  const shortPrefix = await host.queryTracks({ query: 'ne', limit: 20 });
  assert.deepEqual(shortPrefix.rows.map(row => row.trackUid).sort(), [
    'by_artist', 'by_file', 'by_genre', 'by_path', 'by_title'
  ]);
  await host.releaseContext(shortPrefix.contextToken);
  const shortInterior = await host.queryTracks({ query: 'dl', limit: 20 });
  assert.deepEqual(shortInterior.rows, []);
  await host.releaseContext(shortInterior.contextToken);
  const shortCjk = await host.queryTracks({ query: 'ﾛｯ', limit: 20 });
  assert.deepEqual(shortCjk.rows.map(row => row.trackUid), ['cross_fields']);
});

test('query, response, batch, context, and outstanding request boundaries fail closed', async t => {
  const { host, directory } = await openCatalog(t, { maxContexts: 2, contextTtlMs: 1000 });
  await seedFolder(host, directory);
  await assert.rejects(
    host.upsertTracks(Array.from({ length: 1001 }, (_, index) => createTrack(index))),
    assertCode('batchTooLarge')
  );
  await assert.rejects(host.queryTracks({ limit: 501 }), assertCode('invalidLimit'));
  await assert.rejects(
    host.request('getCounts', { padding: 'x'.repeat(MAX_LIBRARY_CATALOG_REQUEST_BYTES) }),
    assertCode('requestTooLarge')
  );

  const first = await host.createContext({ query: '', sort: 'title', direction: 'asc', scope: null });
  const second = await host.createContext({ query: '', sort: 'title', direction: 'asc', scope: null });
  await assert.rejects(
    host.createContext({ query: '', sort: 'title', direction: 'asc', scope: null }),
    assertCode('tooManyContexts')
  );
  assert.deepEqual(await host.releaseContext(first.contextToken), { released: true });
  await host.createContext({ query: '', sort: 'title', direction: 'asc', scope: null });
  assert.deepEqual(await host.releaseContext('unknown'), { released: false });
  assert.deepEqual(second.totalCount, { pending: true });
  assert.equal((await host.getContextCount({ contextToken: second.contextToken })).totalCount, 0);
});

test('durable scan writes prune an idle context after its WAL budget is exceeded', async t => {
  const contextWalCapBytes = 1024 * 1024;
  const { host, directory, dbPath } = await openCatalog(t, { contextWalCapBytes });
  await seedFolder(host, directory);
  const context = await host.createContext({
    query: '', sort: 'title', direction: 'asc', scope: null
  });
  const walPath = `${dbPath}-wal`;
  const initialWalBytes = fs.statSync(walPath).size;
  const scan = await host.beginScanFolder({
    scanId: 'scan-context-wal-budget',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });

  let written = 0;
  for (let batchNumber = 1; batchNumber <= 6; batchNumber += 1) {
    const observations = Array.from({ length: 500 }, (_, index) => {
      const id = `${batchNumber}-${String(index).padStart(3, '0')}`;
      return {
        relativePath: `Scan/${id}-${'x'.repeat(1536)}.flac`,
        path: null,
        fileIdentity: `identity-${id}-${'y'.repeat(512)}`,
        size: 1024,
        mtimeMs: batchNumber * 1000 + index
      };
    });
    written += observations.length;
    await host.commitScanSeenBatch({
      scanId: scan.scanId,
      folderId: scan.folderId,
      generation: scan.generation,
      expectedLifecycleVersion: scan.lifecycleVersion,
      observations,
      maxTracks: 10_000,
      maxBytes: 64 * 1024 * 1024,
      lastCommittedBatch: batchNumber,
      cursor: {
        lastRelativePath: observations.at(-1).relativePath,
        visitedFiles: written,
        committedBatches: batchNumber
      }
    });
    if (fs.statSync(walPath).size - initialWalBytes > contextWalCapBytes) break;
  }

  assert.ok(fs.statSync(walPath).size - initialWalBytes > contextWalCapBytes);
  assert.deepEqual(await host.releaseContext(context.contextToken), { released: false });
});

test('CUE directory staging is paged, resolves claims, and is removed at scan terminal state', async t => {
  const { host, directory } = await openCatalog(t);
  await seedFolder(host, directory);
  const scan = await host.beginScanFolder({
    scanId: 'scan-cue-stage',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });
  const base = {
    scanId: scan.scanId,
    folderId: scan.folderId,
    generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion,
    directoryPath: 'Album'
  };

  await host.cueDirectoryStage({ ...base, action: 'reset' });
  await host.cueDirectoryStage({
    ...base,
    action: 'append-entries',
    entries: [
      { relativePath: 'Album/disc.cue', path: null, kind: 'cue', sequence: 0 },
      { relativePath: 'Album/audio.wav', path: null, kind: 'audio', sequence: 1 }
    ]
  });
  await host.cueDirectoryStage({
    ...base,
    action: 'update-observations',
    observations: [
      { relativePath: 'Album/disc.cue', path: null, fileIdentity: 'cue-id', size: 100, mtimeMs: 1 },
      { relativePath: 'Album/audio.wav', path: null, fileIdentity: 'audio-id', size: 200, mtimeMs: 2 }
    ]
  });
  assert.deepEqual(await host.cueDirectoryStage({
    ...base,
    action: 'resolve-references',
    references: ['AUDIO.WAV']
  }), { availableRelativePaths: ['Album/audio.wav'] });

  const track = {
    trackNo: 1,
    title: 'One',
    performer: 'Artist',
    fileReference: 'audio.wav',
    index00: null,
    startFrame: 0,
    endFrame: null,
    relativePath: 'Album/audio.wav',
    entryKey: 'cue:Album/disc.cue#1',
    logicalStorageId: 'cue:Album/disc.cue#1'
  };
  const cue = {
    ok: true,
    cueRelativePath: 'Album/disc.cue',
    title: 'Disc',
    performer: 'Artist',
    date: '',
    genre: '',
    files: [],
    resolvedFiles: ['Album/audio.wav'],
    tracks: [track]
  };
  await host.cueDirectoryStage({
    ...base,
    action: 'stage-sheet',
    cue,
    cueOrderKey: '0041',
    cueSignature: 'signature'
  });
  const sources = await host.cueDirectoryStage({
    ...base, action: 'list-sources', cursor: null, limit: 8
  });
  assert.deepEqual(sources.items.map(item => item.relativePath), ['Album/audio.wav']);
  await host.cueDirectoryStage({
    ...base,
    action: 'update-source',
    relativePath: 'Album/audio.wav',
    metadataStatus: 'ok',
    metadata: { durationSec: 20, sampleRate: 48000 }
  });
  await host.cueDirectoryStage({
    ...base,
    action: 'validate-sheet',
    cueRelativePath: cue.cueRelativePath,
    valid: true,
    durations: [{ trackNo: 1, durationSec: 20 }]
  });
  assert.deepEqual(await host.cueDirectoryStage({
    ...base,
    action: 'accept-sheet',
    cueRelativePath: cue.cueRelativePath
  }), { accepted: true });
  const logical = await host.cueDirectoryStage({
    ...base,
    action: 'list-logical',
    relativePath: 'Album/audio.wav',
    cursor: null,
    limit: 8
  });
  assert.equal(logical.sheet.cueSignature, 'signature');
  assert.equal(logical.sheet.metadata.durationSec, 20);
  assert.deepEqual(logical.items.map(item => item.trackNo), [1]);
  assert.equal(logical.items[0].durationSec, 20);

  await host.completeScanFolderNoSweep({
    scanId: scan.scanId,
    folderId: scan.folderId,
    generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion,
    status: 'completed-no-sweep',
    sweepBlockReason: 'test'
  });
  const afterTerminal = await host.cueDirectoryStage({
    ...base, action: 'list-files', cursor: null, limit: 8
  });
  assert.deepEqual(afterTerminal.items, []);

  await host.cueDirectoryStage({ ...base, action: 'reset' });
  await host.cueDirectoryStage({
    ...base,
    action: 'append-entries',
    entries: [{ relativePath: 'Album/stale.cue', path: null, kind: 'cue', sequence: 0 }]
  });
  const resumed = await host.beginScanFolder({
    scanId: scan.scanId,
    folderId: scan.folderId,
    normalizedRoot: directory,
    expectedLifecycleVersion: scan.lifecycleVersion,
    resume: true,
    rootEnumerationRequired: true,
    continuityBroken: true,
    sweepEligibility: 'INELIGIBLE'
  });
  const resumedBase = {
    ...base,
    generation: resumed.generation,
    expectedLifecycleVersion: resumed.lifecycleVersion
  };
  assert.deepEqual((await host.cueDirectoryStage({
    ...resumedBase, action: 'list-files', cursor: null, limit: 8
  })).items, []);
  await host.cueDirectoryStage({ ...resumedBase, action: 'reset' });
  await host.cueDirectoryStage({
    ...resumedBase,
    action: 'append-entries',
    entries: [{ relativePath: 'Album/cancel.cue', path: null, kind: 'cue', sequence: 0 }]
  });
  await host.pauseScanFolder({
    scanId: resumed.scanId,
    folderId: resumed.folderId,
    generation: resumed.generation,
    expectedLifecycleVersion: resumed.lifecycleVersion,
    status: 'paused',
    stopReason: 'user',
    continuityBroken: true,
    sweepEligibility: 'INELIGIBLE'
  });
  assert.deepEqual((await host.cueDirectoryStage({
    ...resumedBase, action: 'list-files', cursor: null, limit: 8
  })).items, []);
});

test('startup scan recovery removes pending traversal and CUE directory staging', async t => {
  const fixture = createTempCatalog(t);
  let host = await LibraryCatalogHost.open({ dbPath: fixture.dbPath });
  try {
    await seedFolder(host, fixture.directory);
    const scan = await host.beginScanFolder({
      scanId: 'scan-cue-recovery',
      folderId: 'folder_music',
      normalizedRoot: fixture.directory,
      expectedLifecycleVersion: 3,
      resume: false,
      rootEnumerationRequired: true,
      continuityBroken: false,
      sweepEligibility: 'INELIGIBLE'
    });
    const base = {
      scanId: scan.scanId,
      folderId: scan.folderId,
      generation: scan.generation,
      expectedLifecycleVersion: scan.lifecycleVersion
    };
    await host.scanTraversalQueue({ ...base, action: 'append', directories: ['First', 'Second'] });
    await host.scanTraversalQueue({ ...base, action: 'append', directories: ['Third'] });
    assert.deepEqual(await host.scanTraversalQueue({ ...base, action: 'take', limit: 2 }), {
      directories: ['First', 'Second'], hasMore: true
    });
    await assert.rejects(host.finalizeScanEnumeration({
      ...base, rootToEnd: true, continuityBroken: false, enumerationErrorCount: 0
    }), { code: 'scanTraversalIncomplete' });
    await host.cueDirectoryStage({ ...base, directoryPath: 'Album', action: 'reset' });
    await host.cueDirectoryStage({
      ...base,
      directoryPath: 'Album',
      action: 'append-entries',
      entries: [{ relativePath: 'Album/interrupted.cue', path: null, kind: 'cue', sequence: 0 }]
    });
    await host.close();
    host = await LibraryCatalogHost.open({ dbPath: fixture.dbPath });

    const recovered = await host.cueDirectoryStage({
      ...base, directoryPath: 'Album', action: 'list-files', cursor: null, limit: 8
    });
    assert.deepEqual(recovered.items, []);
    const database = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(database.prepare('SELECT count(*) AS count FROM scan_traversal_queue').get().count, 0);
    } finally {
      database.close();
    }
  } finally {
    await host.close();
  }
});

test('Electron CUE metadata claims keep the track UID while replacing the physical source path', async t => {
  const { host, directory, dbPath } = await openCatalog(t);
  await seedFolder(host, directory);
  const scan = await host.beginScanFolder({
    scanId: 'scan-cue-path-update', folderId: 'folder_music', normalizedRoot: directory,
    expectedLifecycleVersion: 3, resume: false, rootEnumerationRequired: true,
    continuityBroken: false, sweepEligibility: 'PENDING'
  });
  const entryKey = 'cue:Album/disc.cue#1';
  const claim = relativePath => host.claimMetadataParse({
    folderId: scan.folderId, trackUid: 'cue-stable-track', logicalStorageId: entryKey,
    lifecycleVersion: scan.lifecycleVersion, generation: scan.generation,
    relativePath, parserVersion: scan.parserVersion,
    signature: { fileIdentity: 'source', size: 100, mtimeMs: 1 },
    cueSignature: 'cue-signature',
    sourceKind: 'cue-track', entryKey, cueRelativePath: 'Album/disc.cue',
    startFrame: 0, endFrame: 750, explicitRescan: false
  });
  const complete = request => host.completeMetadataParseSuccess({
    claim: request.claim,
    metadata: {
      title: 'Title', artist: 'Artist', albumArtist: 'Artist', album: 'Album',
      genre: 'Genre', durationSec: 10
    },
    metadataStatus: 'ok', clearErrorAndRetryState: true,
    updateLastKnownGood: true, updateDerivedData: true
  });

  const first = await claim('Album/Old.flac');
  await complete(first);
  const observation = {
    relativePath: 'Album/New.flac', path: path.join(directory, 'Album', 'New.flac'),
    fileIdentity: 'source', size: 100, mtimeMs: 1,
    logicalCandidates: [{
      logicalStorageId: entryKey, relativePath: 'Album/New.flac',
      path: path.join(directory, 'Album', 'New.flac'), sourceKind: 'cue-track', entryKey,
      cueRelativePath: 'Album/disc.cue', startFrame: 0, endFrame: 750,
      cueSignature: 'cue-signature',
      metadata: {
        title: 'Title', artist: 'Artist', albumArtist: 'Artist', album: 'Album',
        genre: 'Genre', durationSec: 10
      }
    }]
  };
  await host.commitScanSeenBatch({
    scanId: scan.scanId, folderId: scan.folderId, generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion,
    observations: [observation], maxTracks: 500, maxBytes: 4 * 1024 * 1024,
    lastCommittedBatch: 1,
    cursor: { lastRelativePath: observation.relativePath, visitedFiles: 1, committedBatches: 1 }
  });
  const candidate = (await host.listMetadataCandidates({
    scanId: scan.scanId, folderId: scan.folderId, generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion, cursor: null, limit: 10,
    parserVersion: scan.parserVersion
  })).items[0];
  assert.equal(candidate.relativePath, 'Album/New.flac');
  assert.equal(candidate.storedSignature, null);
  const moved = await claim('Album/New.flac');
  assert.equal(moved.claim.trackUid, 'cue-stable-track');
  await complete(moved);

  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const track = database.prepare(`
      SELECT relative_path AS relativePath, file_name AS fileName,
        normalized_basename AS normalizedBasename, search_text AS searchText,
        entry_key AS entryKey, cue_relative_path AS cueRelativePath
      FROM tracks WHERE track_uid = 'cue-stable-track'
    `).get();
    assert.deepEqual({
      relativePath: track.relativePath,
      fileName: track.fileName,
      normalizedBasename: track.normalizedBasename,
      entryKey: track.entryKey,
      cueRelativePath: track.cueRelativePath
    }, {
      relativePath: 'Album/New.flac', fileName: 'New.flac', normalizedBasename: 'new.flac',
      entryKey, cueRelativePath: 'Album/disc.cue'
    });
    assert.match(track.searchText, /new\.flac/);
    assert.doesNotMatch(track.searchText, /old\.flac/);
  } finally {
    database.close();
  }
  assertElectronDirectoriesMatchTracks(dbPath);
});

test('Electron retains CUE rows and playlists after pause, then cleans them in an eligible final sweep', async t => {
  const { host, directory, dbPath } = await openCatalog(t);
  await seedFolder(host, directory);
  const begin = scanId => host.beginScanFolder({
    scanId, folderId: 'folder_music', normalizedRoot: directory,
    expectedLifecycleVersion: 3, resume: false, rootEnumerationRequired: true,
    continuityBroken: false, sweepEligibility: 'PENDING'
  });
  const complete = request => host.completeMetadataParseSuccess({
    claim: request.claim,
    metadata: {
      title: request.claim.sourceKind === 'cue-track' ? 'CUE title' : 'Plain title',
      artist: 'Artist', albumArtist: 'Artist', album: 'Album', genre: 'Genre', durationSec: 10
    },
    metadataStatus: 'ok', clearErrorAndRetryState: true,
    updateLastKnownGood: true, updateDerivedData: true
  });

  const oldScan = await begin('scan-cue-reconcile-old');
  const entryKey = 'cue:Album/disc.cue#1';
  const cue = await host.claimMetadataParse({
    folderId: oldScan.folderId, trackUid: 'old-cue-track', logicalStorageId: entryKey,
    lifecycleVersion: oldScan.lifecycleVersion, generation: oldScan.generation,
    relativePath: 'Album/Image.flac', parserVersion: oldScan.parserVersion,
    signature: { fileIdentity: 'cue-source', size: 100, mtimeMs: 1 },
    cueSignature: 'cue-old', sourceKind: 'cue-track', entryKey,
    cueRelativePath: 'Album/disc.cue', startFrame: 0, endFrame: 750,
    explicitRescan: false
  });
  await complete(cue);
  await host.completeScanFolderNoSweep({
    scanId: oldScan.scanId, folderId: oldScan.folderId, generation: oldScan.generation,
    expectedLifecycleVersion: oldScan.lifecycleVersion, status: 'completed-no-sweep',
    sweepBlockReason: 'test'
  });
  await host.createPlaylistWithItems({
    playlistId: 'cue-reconcile-playlist', name: 'CUE reconcile', createdAt: 1,
    items: [{ trackUid: 'old-cue-track' }]
  });

  const scan = await begin('scan-cue-reconcile-plain');
  const observation = {
    relativePath: 'Album/Image.flac', path: path.join(directory, 'Album', 'Image.flac'),
    fileIdentity: 'plain-source', size: 120, mtimeMs: 2,
    logicalCandidates: [{
      logicalStorageId: 'file:Album/Image.flac', relativePath: 'Album/Image.flac',
      path: path.join(directory, 'Album', 'Image.flac'), sourceKind: 'file'
    }]
  };
  await host.commitScanSeenBatch({
    scanId: scan.scanId, folderId: scan.folderId, generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion,
    observations: [observation], maxTracks: 500, maxBytes: 4 * 1024 * 1024,
    lastCommittedBatch: 1,
    cursor: { lastRelativePath: observation.relativePath, visitedFiles: 1, committedBatches: 1 }
  });
  const plain = await host.claimMetadataParse({
    folderId: scan.folderId, trackUid: 'plain-track', logicalStorageId: 'file:Album/Image.flac',
    lifecycleVersion: scan.lifecycleVersion, generation: scan.generation,
    relativePath: observation.relativePath, parserVersion: scan.parserVersion,
    signature: { fileIdentity: 'plain-source', size: 120, mtimeMs: 2 },
    sourceKind: 'file', explicitRescan: false
  });
  await complete(plain);

  await host.pauseScanFolder({
    scanId: scan.scanId, folderId: scan.folderId, generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion, status: 'paused', stopReason: 'user',
    continuityBroken: true, sweepEligibility: 'INELIGIBLE'
  });

  assert.equal((await host.getCounts()).tracks, 2);
  const retainedTracks = await host.queryTracks({ query: '', sort: 'title', direction: 'asc', limit: 10 });
  assert.deepEqual(retainedTracks.rows.map(row => ({ trackUid: row.trackUid, sourceKind: row.sourceKind })), [
    { trackUid: 'old-cue-track', sourceKind: 'cue-track' },
    { trackUid: 'plain-track', sourceKind: 'file' }
  ]);
  await host.releaseContext(retainedTracks.contextToken);
  const retainedPlaylistItem = (await host.queryPlaylistItems({
    playlistId: 'cue-reconcile-playlist', limit: 10
  })).items[0];
  assert.equal(retainedPlaylistItem.trackUid, 'old-cue-track');

  const eligible = await begin('scan-cue-reconcile-eligible');
  await host.commitScanSeenBatch({
    scanId: eligible.scanId, folderId: eligible.folderId, generation: eligible.generation,
    expectedLifecycleVersion: eligible.lifecycleVersion,
    observations: [observation], maxTracks: 500, maxBytes: 4 * 1024 * 1024,
    lastCommittedBatch: 1,
    cursor: { lastRelativePath: observation.relativePath, visitedFiles: 1, committedBatches: 1 }
  });
  const finalized = await host.finalizeScanEnumeration({
    scanId: eligible.scanId, folderId: eligible.folderId, generation: eligible.generation,
    expectedLifecycleVersion: eligible.lifecycleVersion, rootToEnd: true,
    enumerationErrorCount: 0, continuityBroken: false, requestedSweepEligibility: 'ELIGIBLE'
  });
  assert.equal(finalized.sweepEligibility, 'ELIGIBLE');
  const sweepRequest = {
    scanId: eligible.scanId, folderId: eligible.folderId, generation: eligible.generation,
    expectedLifecycleVersion: eligible.lifecycleVersion,
    expectedSweepEligibility: 'ELIGIBLE', expectedContinuityBroken: false
  };
  await host.enqueueScanSweep(sweepRequest);
  let sweep;
  do {
    sweep = await host.runScanSweep(sweepRequest);
  } while (sweep.hasMore);
  await host.completeScanFolder({
    scanId: eligible.scanId, folderId: eligible.folderId, generation: eligible.generation,
    expectedLifecycleVersion: eligible.lifecycleVersion, status: 'completed'
  });

  assert.equal((await host.getCounts()).tracks, 1);
  const tracks = await host.queryTracks({ query: '', sort: 'title', direction: 'asc', limit: 10 });
  assert.deepEqual(tracks.rows.map(row => ({ trackUid: row.trackUid, sourceKind: row.sourceKind })), [
    { trackUid: 'plain-track', sourceKind: 'file' }
  ]);
  await host.releaseContext(tracks.contextToken);
  const repaired = (await host.queryPlaylistItems({
    playlistId: 'cue-reconcile-playlist', limit: 10
  })).items[0];
  assert.equal(repaired.trackUid, null);
  assert.deepEqual(repaired.unresolved.cueProvenance, {
    folderId: 'folder_music', entryKey, cueRelativePath: 'Album/disc.cue',
    relativePath: 'Album/Image.flac', startFrame: 0, endFrame: 750
  });
  assertElectronDirectoriesMatchTracks(dbPath);
});

test('responses over 1 MiB are rejected at the host boundary', async () => {
  class OversizedResponseWorker extends EventEmitter {
    constructor() {
      super();
      queueMicrotask(() => this.emit('message', {
        protocolVersion: 1,
        type: 'ready',
        ok: true,
        payload: {}
      }));
    }

    postMessage(request) {
      queueMicrotask(() => this.emit('message', {
        protocolVersion: 1,
        type: 'response',
        requestId: request.requestId,
        ok: true,
        payload: { text: 'x'.repeat(MAX_LIBRARY_CATALOG_RESPONSE_BYTES) }
      }));
    }

    async terminate() {
      return 0;
    }
  }

  const host = await LibraryCatalogHost.open({
    dbPath: path.resolve('oversized-response.sqlite'),
    workerFactory: () => new OversizedResponseWorker()
  });
  await assert.rejects(host.getCounts(), assertCode('responseTooLarge'));
});

test('worker failure rejects all outstanding calls and close rejects later calls', async t => {
  class FakeWorker extends EventEmitter {
    constructor() {
      super();
      queueMicrotask(() => this.emit('message', {
        protocolVersion: 1,
        type: 'ready',
        ok: true,
        payload: {}
      }));
    }

    postMessage() {}

    async terminate() {
      return 0;
    }
  }

  const worker = new FakeWorker();
  const host = await LibraryCatalogHost.open({
    dbPath: path.resolve('fake-catalog.sqlite'),
    workerFactory: () => worker
  });
  const pending = Array.from({ length: MAX_LIBRARY_CATALOG_OUTSTANDING_REQUESTS }, () => host.getCounts());
  await assert.rejects(host.getCounts(), assertCode('tooManyRequests'));
  const failure = Object.assign(new Error('worker crashed'), { code: 'workerCrashed' });
  worker.emit('error', failure);
  const results = await Promise.allSettled(pending);
  assert.ok(results.every(result => result.status === 'rejected' && result.reason === failure));

  const { host: realHost } = await openCatalog(t);
  await realHost.close();
  await assert.rejects(realHost.getCounts(), assertCode('catalogClosed'));
});

test('startup recovery marks nonterminal operations interrupted without deleting staging objects', async t => {
  const { directory, dbPath } = createTempCatalog(t);
  const first = await LibraryCatalogHost.open({ dbPath });
  await first.close();
  await runSqliteWorker(dbPath, 'seed');
  const reopened = await LibraryCatalogHost.open({ dbPath });
  await reopened.close();
  const state = await runSqliteWorker(dbPath, 'inspect');
  assert.deepEqual(state.operation, {
    phase: 'INTERRUPTED',
    terminal_kind: 'interrupted',
    terminal_code: 'service-interrupted',
    committed: 0,
    context_released: 1
  });
  assert.equal(state.snapshotCount, 1);
  assert.deepEqual(state.snapshot, { state: 'gc-pending', staging_operation_id: null });
  assert.deepEqual(state.playlist, { state: 'deleted', building_operation_id: null });
  assert.equal(state.foreignKeys, 1);
  assert.equal(state.journalMode, 'wal');
  assert.equal(fs.existsSync(directory), true);
});

test('metadata page batches use two catalog commits and one exact terminal invalidation', async t => {
  const { directory, host } = await openCatalog(t);
  await seedFolder(host, directory);
  const invalidations = [];
  host.on('invalidation', invalidation => invalidations.push(invalidation));
  const scan = await host.beginScanFolder({
    scanId: 'scan-metadata-batch',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });
  const requests = Array.from({ length: 3 }, (_, index) => ({
    folderId: 'folder_music',
    trackUid: `batch-track-${index}`,
    lifecycleVersion: scan.lifecycleVersion,
    generation: scan.generation,
    relativePath: `Batch/Track-${index}.flac`,
    parserVersion: scan.parserVersion,
    signature: { fileIdentity: `batch-file-${index}`, size: 100 + index, mtimeMs: 200 + index },
    explicitRescan: false
  }));

  const claimed = await host.claimMetadataParseBatch({ requests });
  const completed = await host.completeMetadataParseBatch({
    completions: claimed.results.map((result, index) => ({
      outcome: 'success',
      request: {
        claim: result.claim,
        metadata: {
          title: `Track ${index}`, artist: 'Batch Artist', albumArtist: 'Batch Artist',
          album: 'Batch Album', genre: 'Batch Genre', durationSec: 120
        },
        metadataStatus: 'ok',
        clearErrorAndRetryState: true,
        updateLastKnownGood: true,
        updateDerivedData: true,
        deferAggregateRecompute: false
      }
    }))
  });

  assert.equal(completed.catalogVersion, claimed.catalogVersion + 1);
  assert.deepEqual(completed.results.map(result => result.committed), [true, true, true]);
  assert.deepEqual(invalidations, []);
  await host.completeScanFolderNoSweep({
    scanId: 'scan-metadata-batch',
    folderId: 'folder_music',
    generation: scan.generation,
    expectedLifecycleVersion: 3,
    status: 'completed-no-sweep',
    sweepBlockReason: 'test-no-sweep'
  });

  assert.equal(invalidations.length, 1);
  assert.deepEqual(new Set(invalidations[0].changedScopes), new Set([
    'tracks', 'albums', 'artists', 'genres', 'subfolders'
  ]));
  assert.deepEqual(invalidations[0].counts, {
    tracks: 3, albums: 1, artists: 1, genres: 1, subfolders: 1
  });
});

test('completed folder scans durably re-resolve unique unresolved playlist items with one job', async t => {
  const { directory, dbPath, host } = await openCatalog(t);
  await seedFolder(host, directory);
  const otherRoot = path.join(directory, 'other-root');
  await host.upsertFolders([{
    id: 'folder_other',
    kind: 'electron',
    displayName: 'Other',
    path: otherRoot,
    status: 'ok',
    lifecycleVersion: 1
  }]);
  await host.upsertTracks([
    createTrack(8000, {
      trackUid: 'ambiguous-existing',
      relativePath: 'Existing/Same.flac',
      fileName: 'Same.flac',
      title: 'Ambiguous',
      artist: 'Artist',
      albumArtist: 'Artist',
      durationSec: 120
    }),
    createTrack(8001, {
      trackUid: 'same-relative-path-other-root',
      folderId: 'folder_other',
      relativePath: 'Late/Same.flac',
      fileName: 'Same.flac',
      title: 'Ambiguous',
      artist: 'Artist',
      albumArtist: 'Artist',
      durationSec: 120
    })
  ]);
  await host.createPlaylistWithItems({
    playlistId: 'late-resolution',
    name: 'Late Resolution',
    createdAt: 1,
    items: [
      { unresolved: {
        sourceLine: 'Late/Unique.flac', relativePathHint: 'Late/Unique.flac',
        basename: 'Unique.flac', title: 'Unique', artist: 'Artist', durationSec: 120
      } },
      { unresolved: {
        sourceLine: 'Same.flac', relativePathHint: 'Same.flac',
        basename: 'Same.flac', title: 'Ambiguous', artist: 'Artist', durationSec: 120
      } },
      { unresolved: {
        sourceLine: path.join(directory, 'Late', 'Same.flac'),
        relativePathHint: path.join(directory, 'Late', 'Same.flac'),
        basename: 'Same.flac', title: 'Ambiguous', artist: 'Artist', durationSec: 120
      } }
    ]
  });
  const scan = await host.beginScanFolder({
    scanId: 'scan-late-resolution',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });
  for (const [index, entry] of [
    ['unique-late', 'Late/Unique.flac', 'Unique'],
    ['ambiguous-late', 'Late/Same.flac', 'Ambiguous']
  ].entries()) {
    const [trackUid, relativePath, title] = entry;
    const claim = await host.claimMetadataParse({
      folderId: 'folder_music',
      trackUid,
      lifecycleVersion: scan.lifecycleVersion,
      generation: scan.generation,
      relativePath,
      parserVersion: scan.parserVersion,
      signature: { fileIdentity: `late-file-${index}`, size: 100, mtimeMs: 200 + index },
      explicitRescan: false
    });
    await host.completeMetadataParseSuccess({
      claim: claim.claim,
      metadata: {
        title, artist: 'Artist', albumArtist: 'Artist', album: 'Album', genre: 'Genre',
        durationSec: 120
      },
      metadataStatus: 'ok',
      clearErrorAndRetryState: true,
      updateLastKnownGood: true,
      updateDerivedData: true
    });
  }
  await host.completeScanFolderNoSweep({
    scanId: 'scan-late-resolution',
    folderId: 'folder_music',
    generation: scan.generation,
    expectedLifecycleVersion: 3,
    status: 'completed-no-sweep',
    sweepBlockReason: 'test-no-sweep'
  });

  let playlist;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    playlist = await host.queryPlaylistItems({ playlistId: 'late-resolution', limit: 20 });
    if (playlist.items[0].trackUid === 'unique-late' && playlist.items[2].trackUid === 'ambiguous-late') break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(playlist.items[0].trackUid, 'unique-late');
  assert.equal(playlist.items[0].unresolved, null);
  assert.equal(playlist.items[1].trackUid, null);
  assert.equal(playlist.items[1].unresolved.basename, 'Same.flac');
  assert.equal(playlist.items[2].trackUid, 'ambiguous-late');
  assert.equal(playlist.items[2].unresolved, null);
  assert.equal(playlist.playlist.version, 1);
  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual({ ...database.prepare(`
      SELECT job_id AS jobId, state, folder_id AS folderId,
        lifecycle_version AS lifecycleVersion, track_uid AS trackUid
      FROM deletion_jobs WHERE kind = 'playlist-resolve'
    `).get() }, {
      jobId: 'playlist-resolve:3:folder_music',
      state: 'completed',
      folderId: 'folder_music',
      lifecycleVersion: 3,
      trackUid: null
    });
  } finally {
    database.close();
  }
});

test('Electron playlist resolution keeps plain imports separate and restores CUE items by provenance', async t => {
  const { directory, host } = await openCatalog(t);
  await seedFolder(host, directory);
  await host.upsertFolders([{
    id: 'folder_other', kind: 'electron', displayName: 'Other', path: path.join(directory, 'other'),
    status: 'ok', lifecycleVersion: 1
  }]);
  const scan = await host.beginScanFolder({
    scanId: 'scan-cue-playlist-resolution', folderId: 'folder_music', normalizedRoot: directory,
    expectedLifecycleVersion: 3, resume: false, rootEnumerationRequired: true,
    continuityBroken: false, sweepEligibility: 'INELIGIBLE'
  });
  const otherScan = await host.beginScanFolder({
    scanId: 'scan-cue-playlist-resolution-other', folderId: 'folder_other',
    normalizedRoot: path.join(directory, 'other'), expectedLifecycleVersion: 1,
    resume: false, rootEnumerationRequired: true,
    continuityBroken: false, sweepEligibility: 'INELIGIBLE'
  });

  const cueTracks = [];
  for (const [trackUid, trackNo, title, startFrame] of [
    ['cue-first', 1, 'First Cue', 0],
    ['cue-second', 2, 'Second Cue', 750]
  ]) {
    const entryKey = `cue:Album/disc.cue#${trackNo}`;
    const claimed = await host.claimMetadataParse({
      folderId: 'folder_music', trackUid, logicalStorageId: entryKey,
      lifecycleVersion: scan.lifecycleVersion, generation: scan.generation,
      relativePath: 'Album/Image.flac', parserVersion: scan.parserVersion,
      signature: { fileIdentity: 'cue-image', size: 1000, mtimeMs: 2000 },
      cueSignature: 'cue-signature', sourceKind: 'cue-track', entryKey,
      cueRelativePath: 'Album/disc.cue', startFrame, endFrame: startFrame + 750,
      explicitRescan: false
    });
    assert.ok(claimed.claim);
    await host.completeMetadataParseSuccess({
      claim: claimed.claim,
      metadata: {
        title, artist: 'Cue Artist', albumArtist: 'Cue Artist', album: 'Cue Album',
        genre: 'Genre', durationSec: 10
      },
      metadataStatus: 'ok', clearErrorAndRetryState: true, updateLastKnownGood: true,
      updateDerivedData: true
    });
    cueTracks.push({ trackUid, entryKey, title });
  }

  const otherClaimed = await host.claimMetadataParse({
    folderId: 'folder_other', trackUid: 'cue-second-other',
    logicalStorageId: cueTracks[1].entryKey,
    lifecycleVersion: otherScan.lifecycleVersion, generation: otherScan.generation,
    relativePath: 'Album/Image.flac', parserVersion: otherScan.parserVersion,
    signature: { fileIdentity: 'cue-image-other', size: 1000, mtimeMs: 2000 },
    cueSignature: 'cue-signature', sourceKind: 'cue-track', entryKey: cueTracks[1].entryKey,
    cueRelativePath: 'Album/disc.cue', startFrame: 750, endFrame: 1500,
    explicitRescan: false
  });
  assert.ok(otherClaimed.claim);
  await host.completeMetadataParseSuccess({
    claim: otherClaimed.claim,
    metadata: {
      title: 'Second Cue', artist: 'Cue Artist', albumArtist: 'Cue Artist', album: 'Cue Album',
      genre: 'Genre', durationSec: 10
    },
    metadataStatus: 'ok', clearErrorAndRetryState: true, updateLastKnownGood: true,
    updateDerivedData: true
  });
  await host.completeScanFolderNoSweep({
    scanId: otherScan.scanId, folderId: otherScan.folderId, generation: otherScan.generation,
    expectedLifecycleVersion: otherScan.lifecycleVersion,
    status: 'completed-no-sweep', sweepBlockReason: 'test-no-sweep'
  });
  await host.createPlaylistWithItems({
    playlistId: 'cue-source-removal', name: 'CUE source removal', createdAt: Date.now(),
    items: [{ trackUid: 'cue-second-other' }]
  });

  const directPlaylistId = 'direct-plain-cue-separation';
  const received = await host.receiveOperation({
    clientRequestId: 'direct-plain-cue-separation', requestDigest: 'direct-plain-cue-separation',
    canonicalRequestVersion: 1, operationKind: 'previewPlaylistImport',
    target: { playlistId: directPlaylistId }, expectedTargetVersion: 0,
    sourceContextToken: null, sourceSequenceIds: [], sourceSequenceItemCount: 0,
    buildDeadlineAt: Date.now() + 60_000, receivedAt: Date.now()
  });
  await host.createPlaylist({
    playlistId: directPlaylistId, name: 'Direct plain', operationId: received.operationId,
    createdAt: Date.now()
  });
  await host.appendPlaylistImportRecords({
    origin: null, playlistId: directPlaylistId, operationId: received.operationId,
    records: [{ type: 'entry', entry: { path: 'Album/Image.flac' } }]
  });
  const direct = await host.finalizePlaylistImportPage({
    playlistId: directPlaylistId, operationId: received.operationId, afterPosition: 0, limit: 10
  });
  assert.equal(direct.resolvedCount, 0);
  assert.equal(direct.keptCount, 1);

  await host.createPlaylistWithItems({
    playlistId: 'cue-provenance-resolution', name: 'CUE provenance', createdAt: Date.now(),
    items: [
      { unresolved: {
        sourceKind: 'cue-track', entryKey: cueTracks[1].entryKey,
        cueProvenance: { folderId: 'folder_music', entryKey: cueTracks[1].entryKey },
        basename: 'Image.flac', title: cueTracks[1].title, artist: 'Cue Artist', durationSec: 10
      } },
      { unresolved: {
        sourceKind: 'cue-track', entryKey: 'cue:Old/disc.cue#9',
        cueProvenance: { entryKey: 'cue:Old/disc.cue#9' },
        basename: 'Image.flac', title: cueTracks[0].title, artist: 'Cue Artist', durationSec: 10
      } },
      { unresolved: {
        sourceKind: 'cue-track', entryKey: cueTracks[0].entryKey,
        cueProvenance: {
          folderId: 'folder_before_reregistration', entryKey: cueTracks[0].entryKey
        },
        basename: 'Image.flac', title: cueTracks[0].title, artist: 'Cue Artist', durationSec: 10
      } },
      { unresolved: {
        sourceLine: 'Album/Image.flac', relativePathHint: 'Album/Image.flac',
        basename: 'Image.flac', title: cueTracks[0].title, artist: 'Cue Artist', durationSec: 10
      } }
    ]
  });
  await host.completeScanFolderNoSweep({
    scanId: 'scan-cue-playlist-resolution', folderId: 'folder_music', generation: scan.generation,
    expectedLifecycleVersion: 3, status: 'completed-no-sweep', sweepBlockReason: 'test-no-sweep'
  });

  let playlist;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    playlist = await host.queryPlaylistItems({ playlistId: 'cue-provenance-resolution', limit: 10 });
    if (playlist.items[0].trackUid && playlist.items[1].trackUid && playlist.items[2].trackUid) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(playlist.items[0].trackUid, 'cue-second');
  assert.equal(playlist.items[1].trackUid, 'cue-first');
  assert.equal(playlist.items[2].trackUid, 'cue-first');
  assert.equal(playlist.items[3].trackUid, null);
  assert.equal(playlist.items[3].unresolved.basename, 'Image.flac');

  assert.deepEqual(await host.removeScanFolder({
    folderId: 'folder_other', expectedLifecycleVersion: 1
  }), {
    folderId: 'folder_other', lifecycleVersion: 2, deleted: 1, hasMore: false
  });
  const removed = await host.queryPlaylistItems({ playlistId: 'cue-source-removal', limit: 10 });
  assert.equal(removed.items[0].trackUid, null);
  assert.equal(removed.items[0].unresolved.reason, 'source-removed');
  assert.deepEqual(removed.items[0].unresolved.cueProvenance, {
    folderId: 'folder_other',
    entryKey: cueTracks[1].entryKey,
    cueRelativePath: 'Album/disc.cue',
    relativePath: 'Album/Image.flac',
    startFrame: 750,
    endFrame: 1500
  });
});

test('metadata commits without unresolved playlists create no playlist resolution jobs', async t => {
  const { directory, dbPath, host } = await openCatalog(t);
  await seedFolder(host, directory);
  const scan = await host.beginScanFolder({
    scanId: 'scan-without-playlists',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });
  for (let index = 0; index < 4; index += 1) {
    const relativePath = `No Playlist/Track-${index}.flac`;
    const claim = await host.claimMetadataParse({
      folderId: 'folder_music',
      trackUid: `no-playlist-${index}`,
      lifecycleVersion: scan.lifecycleVersion,
      generation: scan.generation,
      relativePath,
      parserVersion: scan.parserVersion,
      signature: { fileIdentity: `no-playlist-file-${index}`, size: 100, mtimeMs: 200 + index },
      explicitRescan: false
    });
    await host.completeMetadataParseSuccess({
      claim: claim.claim,
      metadata: {
        title: `Track ${index}`, artist: 'Artist', albumArtist: 'Artist',
        album: 'Album', genre: 'Genre', durationSec: 120
      },
      metadataStatus: 'ok',
      clearErrorAndRetryState: true,
      updateLastKnownGood: true,
      updateDerivedData: true
    });
  }
  await host.completeScanFolderNoSweep({
    scanId: 'scan-without-playlists',
    folderId: 'folder_music',
    generation: scan.generation,
    expectedLifecycleVersion: 3,
    status: 'completed-no-sweep',
    sweepBlockReason: 'test-no-sweep'
  });

  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(database.prepare(`
      SELECT COUNT(*) AS count FROM deletion_jobs WHERE kind = 'playlist-resolve'
    `).get().count, 0);
  } finally {
    database.close();
  }
});

test('scan metadata defers entity aggregates until one durable post-scan job', async t => {
  const { directory, dbPath, host } = await openCatalog(t);
  await seedFolder(host, directory);
  const scan = await host.beginScanFolder({
    scanId: 'scan-deferred-aggregates',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });
  for (let index = 0; index < 2; index += 1) {
    const relativePath = `Shared/Track-${index}.flac`;
    const claim = await host.claimMetadataParse({
      folderId: 'folder_music',
      trackUid: `deferred-${index}`,
      lifecycleVersion: scan.lifecycleVersion,
      generation: scan.generation,
      relativePath,
      parserVersion: scan.parserVersion,
      signature: { fileIdentity: `deferred-file-${index}`, size: 100, mtimeMs: 200 + index },
      explicitRescan: false
    });
    await host.completeMetadataParseSuccess({
      claim: claim.claim,
      metadata: {
        title: `Track ${index}`, artist: 'Shared Artist', albumArtist: 'Shared Artist',
        album: 'Shared Album', genre: 'Shared Genre', durationSec: 90
      },
      metadataStatus: 'ok',
      clearErrorAndRetryState: true,
      updateLastKnownGood: true,
      updateDerivedData: true,
      deferAggregateRecompute: true
    });
  }

  const pendingDatabase = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(pendingDatabase.prepare(`
      SELECT track_count AS trackCount FROM albums WHERE name = 'Shared Album'
    `).get().trackCount, 0);
    assert.equal(pendingDatabase.prepare(`
      SELECT state FROM deletion_jobs
      WHERE job_id = 'entity-aggregate:scan-deferred-aggregates:folder_music'
    `).get().state, 'pending-scan');
  } finally {
    pendingDatabase.close();
  }

  await host.completeScanFolderNoSweep({
    scanId: 'scan-deferred-aggregates',
    folderId: 'folder_music',
    generation: scan.generation,
    expectedLifecycleVersion: 3,
    status: 'completed-no-sweep',
    sweepBlockReason: 'test-no-sweep'
  });

  const database = new DatabaseSync(dbPath, { readOnly: true });
  let job;
  const deadline = Date.now() + 5000;
  try {
    do {
      job = database.prepare(`
        SELECT state, cursor_key AS cursorKey FROM deletion_jobs
        WHERE job_id = 'entity-aggregate:scan-deferred-aggregates:folder_music'
      `).get();
      if (job?.state !== 'completed') await new Promise(resolve => setTimeout(resolve, 10));
    } while (job?.state !== 'completed' && Date.now() < deadline);
    assert.equal(job.state, 'completed');
    assert.equal(job.cursorKey, 4);
  } finally {
    database.close();
  }
  const page = await host.queryEntities({
    type: 'album', query: '', sort: 'name', direction: 'asc', limit: 10
  });
  assert.equal(page.rows[0].trackCount, 2);
  assert.equal(page.rows[0].totalDurationSec, 180);
  await host.releaseContext(page.contextToken);
});

test('folder deletion tombstones unavailable Electron folders', async t => {
  const { directory, host } = await openCatalog(t);
  const folders = ['missing', 'needs-permission'].map((status, index) => ({
    id: `folder_${status}`,
    kind: 'electron',
    displayName: status,
    path: path.join(directory, status),
    status: 'ok',
    lifecycleVersion: 3,
    addedAt: index + 1
  }));
  await host.upsertFolders(folders);
  await host.upsertTracks(folders.map((folder, index) => createTrack(index + 1, {
    trackUid: `track_${folder.id}`,
    folderId: folder.id,
    relativePath: `Track-${index + 1}.flac`,
    fileName: `Track-${index + 1}.flac`
  })));
  await host.upsertFolders(folders.map(folder => ({
    ...folder,
    status: folder.id.slice('folder_'.length)
  })));

  for (const folder of folders) {
    const deleted = await host.removeScanFolder({
      folderId: folder.id,
      expectedLifecycleVersion: 3
    });
    assert.equal(deleted.deleted, 1);
    assert.equal(deleted.hasMore, false);
  }
  const removed = await host.listScanFolders({
    folderIds: folders.map(folder => folder.id),
    includeRemoved: true
  });
  assert.deepEqual(removed.folders.map(folder => ({
    id: folder.id,
    status: folder.status,
    lifecycleVersion: folder.lifecycleVersion,
    path: folder.path
  })), folders.map(folder => ({
    id: folder.id,
    status: 'removed',
    lifecycleVersion: 4,
    path: null
  })));

  assert.deepEqual(await host.removeScanFolder({
    folderId: folders[0].id,
    expectedLifecycleVersion: 3
  }), {
    folderId: folders[0].id,
    lifecycleVersion: 4,
    deleted: 0,
    hasMore: false
  });
  await assert.rejects(
    host.removeScanFolder({
      folderId: folders[0].id,
      expectedLifecycleVersion: 4
    }),
    error => error?.code === 'staleFolderLifecycle'
  );
});

test('folder deletion removes published artwork references before deleting the track', async t => {
  const { directory, dbPath, host } = await openCatalog(t);
  await seedFolder(host, directory);
  const trackUid = 'track_000001';
  await host.upsertTracks([createTrack(1, {
    fileIdentity: 'folder-delete-artwork-file',
    size: 128,
    mtimeMs: 200
  })]);
  await host.beginArtworkUtilitySession({ utilitySessionId: 'folder-delete-artwork-publish' });
  const artworkId = await publishTrackArtwork(host, trackUid, 'folder-delete-artwork-publish');
  await host.beginArtworkUtilitySession({ utilitySessionId: 'folder-delete-artwork-pending' });
  const source = await host.getArtworkSource({ trackUid });
  const pending = await host.claimArtworkSource({
    claim: { ...source, utilitySessionId: 'folder-delete-artwork-pending' }
  });
  assert.ok(pending.claim);

  const deleted = await host.removeScanFolder({
    folderId: 'folder_music',
    expectedLifecycleVersion: 3
  });
  assert.equal(deleted.deleted, 1);
  assert.equal(deleted.hasMore, false);
  assert.equal((await host.getCounts()).tracks, 0);
  assertTrackArtworkRemoved(dbPath, trackUid, artworkId);
  assertElectronDirectoriesMatchTracks(dbPath);
});

test('scan sweep removes published artwork references for a missing track', async t => {
  const { directory, dbPath, host } = await openCatalog(t);
  await seedFolder(host, directory);
  const trackUid = 'track_000001';
  await host.upsertTracks([createTrack(1, {
    fileIdentity: 'scan-sweep-artwork-file',
    size: 128,
    mtimeMs: 200
  })]);
  await host.beginArtworkUtilitySession({ utilitySessionId: 'scan-sweep-artwork-publish' });
  const artworkId = await publishTrackArtwork(host, trackUid, 'scan-sweep-artwork-publish');
  await host.beginArtworkUtilitySession({ utilitySessionId: 'scan-sweep-artwork-pending' });
  const source = await host.getArtworkSource({ trackUid });
  const pending = await host.claimArtworkSource({
    claim: { ...source, utilitySessionId: 'scan-sweep-artwork-pending' }
  });
  assert.ok(pending.claim);

  const scan = await host.beginScanFolder({
    scanId: 'scan-sweep-artwork',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });
  const identity = {
    scanId: 'scan-sweep-artwork',
    folderId: 'folder_music',
    generation: scan.generation,
    expectedLifecycleVersion: 3
  };
  await host.finalizeScanEnumeration({
    ...identity,
    rootToEnd: true,
    continuityBroken: false,
    enumerationErrorCount: 0
  });
  assert.deepEqual(await host.enqueueScanSweep(identity), { enqueued: 1 });
  const swept = await host.runScanSweep(identity);
  assert.equal(swept.deleted, 1);
  assert.equal((await host.getCounts()).tracks, 0);
  assertTrackArtworkRemoved(dbPath, trackUid, artworkId);
  assertElectronDirectoriesMatchTracks(dbPath);
});

test('scan sweep deletes one bounded track page per catalog transaction', async t => {
  const { directory, host } = await openCatalog(t);
  await seedFolder(host, directory);
  await host.upsertTracks(Array.from({ length: 205 }, (_, index) => createTrack(index + 1)));
  const scan = await host.beginScanFolder({
    scanId: 'scan-sweep-batch',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'INELIGIBLE'
  });
  const identity = {
    scanId: 'scan-sweep-batch',
    folderId: 'folder_music',
    generation: scan.generation,
    expectedLifecycleVersion: 3
  };
  await host.finalizeScanEnumeration({
    ...identity,
    rootToEnd: true,
    continuityBroken: false,
    enumerationErrorCount: 0
  });
  assert.deepEqual(await host.enqueueScanSweep(identity), { enqueued: 205 });

  assert.equal((await host.runScanSweep(identity)).deleted, 100);
  assert.equal((await host.runScanSweep(identity)).deleted, 100);
  assert.equal((await host.runScanSweep(identity)).deleted, 5);
  assert.deepEqual(await host.runScanSweep(identity), { deleted: 0, hasMore: false });
  await host.completeScanFolder({ ...identity, status: 'completed' });
  assert.equal((await host.getCounts()).tracks, 0);
});

test('startup recovery finishes an eligible sweep before an immediate newer generation', async t => {
  const { directory, dbPath } = createTempCatalog(t);
  let host = await LibraryCatalogHost.open({ dbPath });
  t.after(() => host?.close());
  await seedFolder(host, directory);
  const tracks = Array.from({ length: 206 }, (_, index) => createTrack(index + 1));
  await host.upsertTracks(tracks);
  await host.createPlaylistWithItems({
    playlistId: 'scan-sweep-recovery-playlist',
    name: 'Scan sweep recovery',
    items: [{ trackUid: tracks[0].trackUid }],
    createdAt: 1
  });

  const scan = await host.beginScanFolder({
    scanId: 'scan-sweep-recovery',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'PENDING'
  });
  const identity = {
    scanId: scan.scanId,
    folderId: scan.folderId,
    generation: scan.generation,
    expectedLifecycleVersion: scan.lifecycleVersion
  };
  const keep = tracks.at(-1);
  const observation = {
    relativePath: keep.relativePath,
    path: path.join(directory, keep.relativePath),
    fileIdentity: 'keep-file',
    size: 123,
    mtimeMs: 456,
    logicalCandidates: [{
      logicalStorageId: `file:${keep.relativePath}`,
      relativePath: keep.relativePath,
      path: path.join(directory, keep.relativePath),
      sourceKind: 'file'
    }]
  };
  await host.commitScanSeenBatch({
    ...identity,
    observations: [observation],
    maxTracks: 500,
    maxBytes: 4 * 1024 * 1024,
    lastCommittedBatch: 1,
    cursor: { lastRelativePath: keep.relativePath, visitedFiles: 1, committedBatches: 1 }
  });
  await host.finalizeScanEnumeration({
    ...identity,
    rootToEnd: true,
    continuityBroken: false,
    enumerationErrorCount: 0,
    requestedSweepEligibility: 'ELIGIBLE'
  });
  assert.deepEqual(await host.enqueueScanSweep(identity), { enqueued: 205 });
  const firstChunk = await host.runScanSweep(identity);
  assert.equal(firstChunk.deleted, 100);
  assert.equal(firstChunk.hasMore, true);
  assert.deepEqual(await host.pauseScanFolder({
    ...identity,
    status: 'paused',
    stopReason: 'user',
    continuityBroken: true,
    sweepEligibility: 'INELIGIBLE'
  }), { status: 'sweeping', destructiveCommitRetained: true });
  assert.equal((await host.getCounts()).tracks, 106);
  await host.close();

  host = await LibraryCatalogHost.open({ dbPath });
  const nextScan = await host.beginScanFolder({
    scanId: 'scan-after-sweep-recovery',
    folderId: 'folder_music',
    normalizedRoot: directory,
    expectedLifecycleVersion: 3,
    resume: false,
    rootEnumerationRequired: true,
    continuityBroken: false,
    sweepEligibility: 'PENDING'
  });

  assert.equal(nextScan.generation, scan.generation + 1);
  assert.equal((await host.getCounts()).tracks, 1);
  assert.ok(await host.getTrack(keep.trackUid));
  const playlist = await host.queryPlaylistItems({
    playlistId: 'scan-sweep-recovery-playlist',
    limit: 10
  });
  assert.equal(playlist.items[0].trackUid, null);
  assert.equal(playlist.items[0].unresolved.reason, 'source-removed');
  assert.equal(playlist.playlist.version, 1);

  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual({ ...database.prepare(`
      SELECT status, sweep_eligibility AS sweepEligibility,
        continuity_broken AS continuityBroken
      FROM scan_run_folders WHERE scan_id = ? AND folder_id = ?
    `).get(identity.scanId, identity.folderId) }, {
      status: 'completed',
      sweepEligibility: 'ELIGIBLE',
      continuityBroken: 0
    });
    assert.deepEqual({ ...database.prepare(`
      SELECT status, generation FROM scan_run_folders
      WHERE scan_id = ? AND folder_id = ?
    `).get(nextScan.scanId, nextScan.folderId) }, {
      status: 'enumerating',
      generation: nextScan.generation
    });
    assert.equal(database.prepare(`
      SELECT count(*) AS count FROM deletion_jobs
      WHERE kind = 'scan-sweep' AND state <> 'completed'
    `).get().count, 0);
    assert.equal(database.prepare('SELECT count(*) AS count FROM deletion_repair_items').get().count, 0);
  } finally {
    database.close();
  }
  await host.close();
});

test('folder deletion receipt resumes bounded playlist repair after worker restart', async t => {
  const { directory, dbPath } = createTempCatalog(t);
  let host = await LibraryCatalogHost.open({ dbPath });
  t.after(() => host?.close());
  await seedFolder(host, directory);
  await host.upsertTracks([createTrack(1)]);
  await host.createPlaylistWithItems({
    playlistId: 'delete-playlist',
    name: 'Delete playlist',
    operationId: null,
    items: Array.from({ length: 101 }, () => ({ trackUid: 'track_000001' })),
    createdAt: 1
  });
  const firstChunk = await host.removeScanFolder({
    folderId: 'folder_music',
    expectedLifecycleVersion: 3
  });
  assert.equal(firstChunk.folderId, 'folder_music');
  assert.equal(firstChunk.lifecycleVersion, 4);
  assert.equal(firstChunk.deleted, 0);
  assert.equal(firstChunk.hasMore, true);
  await host.close();

  host = await LibraryCatalogHost.open({ dbPath });
  const page = await host.queryPlaylistItems({ playlistId: 'delete-playlist', limit: 200 });
  assert.equal((await host.getCounts()).tracks, 0);
  assert.equal(page.items.length, 101);
  assert.ok(page.items.every(item => item.trackUid === null && item.unresolved?.reason === 'source-removed'));
  await host.close();
});

test('startup deletion maintenance leaves normal catalog reads responsive', async t => {
  const { directory, dbPath } = createTempCatalog(t);
  let host = await LibraryCatalogHost.open({ dbPath });
  t.after(() => host?.close());
  await host.upsertFolders([{
    id: 'folder_music', kind: 'electron', displayName: 'Removed', path: directory,
    status: 'ok', lifecycleVersion: 3
  }, {
    id: 'folder_keep', kind: 'electron', displayName: 'Kept', path: path.join(directory, 'kept'),
    status: 'ok', lifecycleVersion: 1
  }]);
  await host.upsertTracks(Array.from({ length: 1000 }, (_, index) => createTrack(index + 1)));
  await host.upsertTracks([createTrack(1001, {
    trackUid: 'track_keep', folderId: 'folder_keep', relativePath: 'Keep.flac',
    fileName: 'Keep.flac', title: 'Keep'
  })]);
  const firstChunk = await host.removeScanFolder({
    folderId: 'folder_music', expectedLifecycleVersion: 3
  });
  assert.equal(firstChunk.deleted, 100);
  assert.equal(firstChunk.hasMore, true);
  await host.close();

  host = await LibraryCatalogHost.open({ dbPath });
  const invalidations = [];
  host.on('invalidation', event => invalidations.push(event));
  const counts = await host.getCounts();
  const page = await host.queryTracks({ query: '', sort: 'title', direction: 'asc', limit: 10 });
  const remaining = await host.getScanFolderTrackCount({ folderId: 'folder_music' });
  assert.equal(counts.tracks, 1);
  assert.deepEqual(page.rows.map(row => row.trackUid), ['track_keep']);
  assert.ok(remaining.trackCount > 0, 'catalog reads must complete before background deletion finishes');
  const deadline = Date.now() + 5_000;
  let cleanup = remaining;
  do {
    await new Promise(resolve => setTimeout(resolve, 10));
    cleanup = await host.getScanFolderTrackCount({ folderId: 'folder_music' });
  } while (cleanup.trackCount > 0 && Date.now() < deadline);
  assert.equal(cleanup.trackCount, 0);
  assert.deepEqual(invalidations, [], 'logically invisible cleanup must not refresh Library pages');
  await host.close();
});

test('startup maintenance rebinds playlist survivors from interrupted scan deletion repair items', async t => {
  const { directory, dbPath } = createTempCatalog(t);
  let host = await LibraryCatalogHost.open({ dbPath });
  t.after(() => host?.close());
  await seedFolder(host, directory);
  await host.upsertTracks([createTrack(1)]);
  await host.createPlaylistWithItems({
    playlistId: 'repair-playlist',
    name: 'Repair playlist',
    operationId: null,
    items: Array.from({ length: 101 }, () => ({ trackUid: 'track_000001' })),
    createdAt: 1
  });
  await host.close();
  await runSqliteWorker(dbPath, 'seed-deletion-repair');

  host = await LibraryCatalogHost.open({ dbPath });
  const deadline = Date.now() + 5_000;
  let page;
  do {
    page = await host.queryPlaylistItems({ playlistId: 'repair-playlist', limit: 200 });
    if (page.items.every(item => item.trackUid === 'track_000001')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  assert.equal(page.items.length, 101);
  assert.ok(page.items.every(item => item.trackUid === 'track_000001' && item.unresolved == null));
  assert.ok(await host.getTrack('track_000001'));
  await host.close();
});

function runSqliteWorker(dbPath, mode) {
  const source = `
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const database = new DatabaseSync(workerData.dbPath);
    database.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
    if (workerData.mode === 'seed') {
      database.prepare(\`
        INSERT INTO operation_jobs(
          operation_id, client_request_id, request_digest, canonical_request_version,
          operation_kind, phase, heavy, committed, source_context_token, created_at, updated_at
        ) VALUES ('op', 'request', 'digest', 1, 'bulk', 'READY', 1, 0, 'context', 1, 1)
      \`).run();
      database.prepare(\`
        INSERT INTO snapshot_objects(
          snapshot_id, snapshot_kind, state, staging_operation_id, owner_ref_count, created_at
        ) VALUES ('snapshot', 'selection', 'staging', 'op', 0, 1)
      \`).run();
      database.prepare(\`
        INSERT INTO playlists(id, name, sort_name, state, building_operation_id, version, created_at, updated_at)
        VALUES ('playlist', 'Playlist', 'playlist', 'building', 'op', 0, 1, 1)
      \`).run();
      parentPort.postMessage({ ok: true });
    } else if (workerData.mode === 'seed-deletion-repair') {
      database.prepare(\`
        INSERT INTO deletion_jobs(
          job_id, kind, state, cursor_key, folder_id, lifecycle_version, track_uid, scan_id,
          created_at, updated_at
        ) VALUES ('scan-sweep:interrupted', 'scan-sweep', 'blocked-interrupted', NULL,
          'folder_music', 3, 'track_000001', 'interrupted-scan', 1, 1)
      \`).run();
      database.prepare(\`
        INSERT INTO deletion_repair_items(job_id, item_key, original_track_uid, state)
        SELECT 'scan-sweep:interrupted', item_key, 'track_000001', 'downgraded'
        FROM playlist_items WHERE playlist_id = 'repair-playlist'
        ORDER BY item_key LIMIT 100
      \`).run();
      database.prepare(\`
        UPDATE playlist_items SET track_uid = NULL,
          unresolved_json = '{"version":1,"reason":"source-removed"}'
        WHERE item_key IN (
          SELECT item_key FROM deletion_repair_items WHERE job_id = 'scan-sweep:interrupted'
        )
      \`).run();
      parentPort.postMessage({ ok: true });
    } else {
      parentPort.postMessage({
        operation: database.prepare(\`
          SELECT phase, terminal_kind, terminal_code, committed, context_released
          FROM operation_jobs WHERE operation_id = 'op'
        \`).get(),
        snapshotCount: Number(database.prepare(\`
          SELECT count(*) AS count FROM snapshot_objects
        \`).get().count),
        snapshot: database.prepare(\`
          SELECT state, staging_operation_id FROM snapshot_objects WHERE snapshot_id = 'snapshot'
        \`).get(),
        playlist: database.prepare(\`
          SELECT state, building_operation_id FROM playlists WHERE id = 'playlist'
        \`).get(),
        foreignKeys: Number(database.prepare('PRAGMA foreign_keys').get().foreign_keys),
        journalMode: database.prepare('PRAGMA journal_mode').get().journal_mode
      });
    }
    database.close();
  `;
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData: { dbPath, mode } });
    let payload;
    worker.once('message', value => { payload = value; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code !== 0) {
        reject(new Error(`SQLite fixture worker exited with code ${code}`));
      } else if (payload === undefined) {
        reject(new Error('SQLite fixture worker exited without a result'));
      } else {
        resolve(payload);
      }
    });
  });
}


test('score tracks accept only the supported sibling JPEG artwork claims', async t => {
  const { host, directory } = await openCatalog(t);
  await seedFolder(host, directory);
  await host.upsertTracks([createTrack(1, { relativePath: 'Album/song.mid', fileName: 'song.mid',
    fileIdentity: 'score-file', size: 20, mtimeMs: 1 })]);
  const utilitySessionId = 'score-cover-test';
  await host.beginArtworkUtilitySession({ utilitySessionId });
  const source = await host.getArtworkSource({ trackUid: 'track_000001' });
  for (const [name, allowed] of [['Album/cover.jpg', true], ['Album/FOLDER.JPG', true],
    ['Other/cover.jpg', false], ['Album/front.jpg', false], ['Album/cover.png', false]]) {
    const result = await host.claimArtworkSource({ claim: { ...source, sourceKind: 'external-file',
      canonicalSourceIdentity: name, utilitySessionId,
      externalArtworkStat: { fileIdentity: name, size: 2, mtimeMs: 3 } } });
    assert.equal(Boolean(result.claim), allowed, name);
  }
});

test('Electron catalog retains current loudness and rejects stale track and album readings', async t => {
  const { host, dbPath } = await openCatalog(t);
  const database = new DatabaseSync(dbPath);
  try {
    const { verifyLoudnessCatalog } = await import('../helpers/loudness-catalog.mjs');
    const { readLoudnessTagCandidates } = require('../../electron/library-catalog-host.cjs');
    await verifyLoudnessCatalog(database, host.request.bind(host), () => readLoudnessTagCandidates(host));
  } finally {
    database.close();
  }
});
