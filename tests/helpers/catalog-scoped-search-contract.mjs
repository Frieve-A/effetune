import assert from 'node:assert/strict';

export async function verifyScopedCatalogSearch(request, scan) {
  for (const [trackUid, title, albumArtist, album, genre, relativePath] of [
    ['hit', 'Hayneedle AXle', 'First; Second', 'Match Album', 'Jazz', 'Disc/one.flac'],
    ['miss', 'Wax', 'Third', 'Other Album', 'Folk', 'Other/two.flac']
  ]) {
    const { claim } = await request('claimMetadataParse', {
      folderId: scan.folderId, trackUid, relativePath, lifecycleVersion: scan.lifecycleVersion,
      generation: scan.generation, parserVersion: scan.parserVersion,
      signature: { fileIdentity: trackUid, size: 10, mtimeMs: 1 }, explicitRescan: false
    });
    await request('completeMetadataParseSuccess', {
      claim, metadata: { title, artist: albumArtist, albumArtist, album, genre, durationSec: 10 },
      metadataStatus: 'ok', clearErrorAndRetryState: true, updateLastKnownGood: true, updateDerivedData: true
    });
  }
  const missing = { unresolved: { basename: 'Needle AX.flac' } };
  await request('setTrackFavorite', { trackUid: 'hit', favorite: true });
  for (const [playlistId, name, items] of [
    ['by-track', 'My mix', [{ trackUid: 'miss' }, { trackUid: 'hit' }, missing]],
    ['by-name', 'AX Needle List', [{ trackUid: 'miss' }, missing]],
    ['unresolved', 'Missing files', [missing]]
  ]) {
    await request('createPlaylistWithItems', { playlistId, name, items, createdAt: 1 });
  }
  const rows = async (command, query) => {
    const page = await request(command, { ...query, limit: 20 });
    await request('releaseContext', { contextToken: page.contextToken });
    return page.rows;
  };
  for (const trackQuery of ['needle', 'ax', 'needle ax']) {
    assert.deepEqual((await rows('queryTracks', { query: trackQuery })).map(row => row.trackUid), ['hit']);
    for (const [type, field, expected] of [
      ['album', 'name', ['Match Album']], ['artist', 'name', ['First', 'Second']],
      ['genre', 'name', ['Jazz']], ['subfolder', 'name', ['Disc']], ['folder', 'id', [scan.folderId]],
      ['playlist', 'id', ['by-name', 'by-track']]
    ]) {
      const found = await rows('queryEntities', { type, trackQuery });
      assert.deepEqual(found.map(row => row[field]), expected, `${type} matching ${trackQuery}`);
    }
  }
  assert.deepEqual(await rows('queryEntities', { type: 'folder', trackQuery: 'no such recording' }), []);
  assert.deepEqual(await rows('queryEntities', { type: 'playlist', trackQuery: 'needle nowhere' }), []);
  assert.deepEqual(await rows('queryEntities', { type: 'album', query: 'needle' }), []);
  assert.deepEqual((await rows('queryEntities', { type: 'playlist', query: 'needle ax' })).map(row => row.id), ['by-name']);
  assert.deepEqual(await rows('queryEntities', { type: 'playlist', trackQuery: 'favorites' }), []);
  assert.deepEqual((await rows('queryEntities', {
    type: 'playlist', trackQuery: 'favorites', includeSystemPlaylists: true
  })).map(row => row.id), ['system_favorites']);
  for (const [playlistId, expected] of [['by-name', ['miss', null]], ['by-track', ['hit']], ['unresolved', []]]) {
    const found = await rows('queryTracks', { scope: { playlistId }, query: 'needle ax' });
    assert.deepEqual(found.map(row => row.trackUid), expected);
  }
  const first = await request('queryEntities', { type: 'artist', trackQuery: 'ax', limit: 1 });
  const { contextToken } = first;
  assert.equal((await request('getContextCount', { contextToken })).totalCount, 2);
  assert.deepEqual(first.rows.map(row => row.name), ['First']);
  const second = await request('queryEntities', {
    type: 'artist', trackQuery: 'ax', contextToken, cursor: first.nextCursor, limit: 1
  });
  assert.deepEqual(second.rows.map(row => row.name), ['Second']);
  const atOrdinal = await request('readContextPageAtOrdinal', { contextToken, ordinal: 1, limit: 1 });
  assert.deepEqual(atOrdinal.rows.map(row => row.name), ['Second']);
  await assert.rejects(async () => request('queryEntities', {
    type: 'artist', trackQuery: 'other', contextToken, limit: 1
  }), { code: 'contextQueryMismatch' });
  await request('releaseContext', { contextToken });
  await assert.rejects(async () => request('queryEntities', {
    type: 'artist', trackQuery: Array.from({ length: 17 }, (_, index) => `word${index}`).join(' '), limit: 1
  }), { code: 'invalidQuery' });
}
