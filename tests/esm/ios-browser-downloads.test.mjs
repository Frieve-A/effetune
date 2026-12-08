import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PlaybackSessionStore } from '../../js/ui/audio-player/playback-session.js';
import { AudioPlayer } from '../../js/ui/audio-player.js';
import { CatalogSequence } from '../../js/ui/audio-player/playback-sequence.js';
import { accessPlaybackSession } from '../../js/library/repository/playback-session.js';
import { AndroidDocumentFile } from '../../js/android/library-io.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

const folder = suffix => `00000000-0000-4000-8000-00000000000${suffix}`;
const uri = suffix => `content://effetune-ios/tree/${folder(suffix)}`;

function catalogFixture(t) {
    const database = new DatabaseSync(':memory:');
    t.after(() => database.close());
    database.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE playback_sessions(profile_key TEXT PRIMARY KEY, state_json TEXT);
        CREATE TABLE playback_session_items(profile_key TEXT REFERENCES playback_sessions(profile_key) ON DELETE CASCADE,
            ordinal INTEGER, original_ordinal INTEGER, track_uid TEXT, file_json TEXT);
        CREATE TABLE session_builds(profile_key TEXT PRIMARY KEY, state_json TEXT);
        CREATE TABLE session_build_items(profile_key TEXT REFERENCES session_builds(profile_key) ON DELETE CASCADE,
            ordinal INTEGER, original_ordinal INTEGER, track_uid TEXT, file_json TEXT);
        CREATE TABLE session_restore_items(profile_key TEXT);
        CREATE TABLE playback_sequences(id TEXT, state TEXT, item_count INTEGER);
        CREATE TABLE playback_sequence_items(sequence_id TEXT, ordinal INTEGER, track_uid TEXT);
        INSERT INTO playback_sequences VALUES ('bulk', 'active', 1);
        INSERT INTO playback_sequence_items VALUES ('bulk', 0, 'catalog-track');
    `);
    const transaction = operation => {
        database.exec('BEGIN');
        try {
            const result = operation();
            database.exec('COMMIT');
            return result;
        } catch (error) { database.exec('ROLLBACK'); throw error; }
    };
    const reference = (request, profileKey = 'local') =>
        accessPlaybackSession({ database }, transaction, { ...request, profileKey });
    const makeStore = () => new PlaybackSessionStore({
        getBridge: () => ({ runtime: 'electron', requestPlaybackSession: reference }),
        writeMarker() {}
    });
    const commit = (paths, profile = 'local') => {
        const state = { kind: 'materialized', currentOrdinal: 0, itemCount: paths.length };
        reference({ action: 'begin', state }, profile);
        reference({ action: 'append', rows: paths.map((path, ordinal) => ({ ordinal, track: { path } })) }, profile);
        reference({ action: 'commit' }, profile);
    };
    return { reference, commit, makeStore };
}

function managedBrowser() {
    const media = new Map(), imports = new Map(), discarded = [];
    return {
        media, imports, discarded,
        async request(command, { tokens, candidates, after, uri, offset, length }) {
            if (command === 'documents.finishBrowserDownloadImports') {
                for (const token of tokens) imports.delete(token);
            } else if (command === 'documents.browserDownloadCandidates') {
                const pinned = new Set(imports.values());
                return { candidates: [...media.values()].filter(item => item.id > after && !pinned.has(item.id)) };
            } else if (command === 'documents.discardBrowserDownloads') {
                for (const { id, version } of candidates) {
                    if (media.get(id)?.version !== version) continue;
                    assert.ok(![...imports.values()].includes(id));
                    media.delete(id);
                    discarded.push(id);
                }
            } else if (command === 'documents.read') {
                const item = [...media.values()].find(file => file.uris.includes(uri));
                if (!item?.data) throw new Error('Document was removed');
                return { data: item.data.subarray(offset, offset + length).toString('base64') };
            } else assert.fail(command);
        }
    };
}

test('startup keeps browser files in saved queues, including legacy grants and another profile', async t => {
    const { commit, reference, makeStore } = catalogFixture(t);
    const browser = managedBrowser();
    browser.media.set(folder('1'), { id: folder('1'), version: '0', uris: [uri('1'), uri('8')] });
    browser.media.set(folder('2'), { id: folder('2'), version: '0', uris: [uri('2')] });
    browser.media.set(folder('3'), { id: folder('3'), version: '0', uris: [uri('3')] });
    commit([uri('8')]);
    commit([uri('3')], 'another');
    await makeStore().finishBrowserDownloadImports(browser, []);
    assert.deepEqual(browser.discarded, [folder('2')]);
    await makeStore().remove();
    const reopenedStore = makeStore();
    await reopenedStore.finishBrowserDownloadImports(browser, []);
    assert.deepEqual(browser.discarded, [folder('2'), folder('1')]);
    assert.deepEqual(reference({ action: 'browserDownloadReferences', paths: [uri('3')] }), [uri('3')]);
});

test('a Library Play replacement retains its browser file for Undo until the queue commits or is discarded', { timeout: 15000 }, async t => {
    for (const action of ['undo', 'discard']) await t.test(action, async t => {
        const { reference, makeStore } = catalogFixture(t);
        const browser = managedBrowser(), id = folder('1');
        const data = Buffer.from('browser download test bytes');
        browser.media.set(id, { id, version: '0', uris: [uri('1')], data });
        const window = { location: new URL('http://127.0.0.1:18765/effetune.html'),
            webkit: { messageHandlers: { effetuneIOS: {
                postMessage: ({ command, payload }) => browser.request(command, payload)
            } } } };
        await withGlobals({ window, document: { addEventListener() {}, removeEventListener() {} } }, async () => {
            const store = makeStore();
            const player = new AudioPlayer({ audioContext: {} }, { playbackSession: store });
            const manager = player.playbackManager;
            const context = player.contextManager;
            try {
                await player.stateRestored;
                const file = new AndroidDocumentFile({ uri: uri('1'), name: 'Recording.m4a', size: data.length });
                const track = { name: 'Recording', file };
                manager.installPlaybackSession({ playlist: [track], originalPlaylist: [track], currentOrdinal: 0,
                    position: 1, duration: 5, repeatMode: 'OFF', shuffleMode: false });
                await store.finishBrowserDownloadImports(browser, [], manager);
                manager.savePlaybackSession(true, { committed: true });
                await store.tail;
                assert.deepEqual(reference({ action: 'browserDownloadReferences', paths: [uri('1')] }), [uri('1')]);

                context.seamlessTransition = async track => {
                    context.updateState({ currentTrack: track, isPlaying: true, isPaused: false, isStopped: false });
                    return true;
                };
                const sequence = new CatalogSequence({ sequenceId: 'bulk', itemCount: 1,
                    readPage: () => [{ trackUid: 'catalog-track', entryInstanceId: 'bulk:0', title: 'Catalog' }],
                    resolveSource: () => ({ path: '/catalog.m4a' }) });
                await manager.installBulkPlayProvisional({
                    receipt: { operationId: 'bulk', provisionalEntry: await sequence.getEntry(0) },
                    resolveSource: async () => ({ path: '/catalog.m4a' })
                });
                await manager.publishBulkPlaySequence({ operationId: 'bulk', sequence });
                await store.tail;
                assert.equal(manager.canUndoSessionTransport(), true);
                assert.deepEqual(reference({ action: 'browserDownloadReferences', paths: [uri('1')] }), []);
                assert.equal(browser.media.has(id), true);

                if (action === 'undo') {
                    context.stop = async () => {
                        await store.finishBrowserDownloadImports(browser, [], manager);
                        assert.equal(browser.media.has(id), true, 'the file survives an asynchronous Undo');
                    };
                    assert.deepEqual(await manager.undoSessionTransport(), { kind: 'published' });
                    const restored = manager.playlist[0].file;
                    assert.deepEqual(Buffer.from(await restored.arrayBuffer()), data);
                    await store.tail;
                    assert.deepEqual(reference({ action: 'browserDownloadReferences', paths: [uri('1')] }), [uri('1')]);
                }
                manager.clear();
                await store.tail;
                assert.equal(manager.canUndoSessionTransport(), false);
                assert.deepEqual(browser.discarded, [id]);
            } finally {
                manager.dispose();
                await store.tail;
            }
        });
    });
});

test('blocked imports stay pinned until their queue commits and repeated entries protect one shared copy', async t => {
    const { makeStore } = catalogFixture(t);
    const browser = managedBrowser();
    const id = folder('1');
    browser.media.set(id, { id, version: '1', uris: [uri('1')] });
    browser.imports.set('first', id);
    browser.imports.set('repeated', id);
    const store = makeStore();
    let blocked = true;
    let count = 2;
    const player = { playbackManager: {
        isPlaybackSessionWriteBlocked: () => blocked,
        capturePlaybackSession: () => ({
            state: { kind: 'materialized', itemCount: count, currentOrdinal: 0 },
            queue: Array.from({ length: count }, (_, ordinal) => ({ ordinal, track: { path: uri('1') } }))
        })
    } };
    store.request(player, { full: true });
    await store.finishBrowserDownloadImports(browser, ['first', 'repeated']);
    assert.equal(browser.imports.size, 2);
    assert.equal(browser.discarded.length, 0);
    blocked = false;
    store.resume();
    await store.tail;
    assert.equal(browser.imports.size, 0);
    assert.equal(browser.media.size, 1);
    count = 1;
    store.request(player, { full: true });
    await store.tail;
    assert.equal(browser.media.size, 1);
    await store.remove();
    assert.deepEqual(browser.discarded, [id]);

    const rejectedId = folder('2');
    browser.media.set(rejectedId, { id: rejectedId, version: '1', uris: [uri('2')] });
    browser.imports.set('not-queued', rejectedId);
    await store.finishBrowserDownloadImports(browser, ['not-queued']);
    assert.deepEqual(browser.discarded, [id, rejectedId]);
});
