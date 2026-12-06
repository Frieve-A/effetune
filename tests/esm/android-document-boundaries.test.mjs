import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { ANDROID_ORIGIN, bytesToBase64, getAndroidBridge, holdAndroidScreenOn,
    withAndroidScreenOn } from '../../js/android/bridge.js';
import { AndroidDocumentFile, requestAndroidDocument, receiveAndroidDocumentReply,
    forwardAndroidDocumentRequest } from '../../js/android/library-io.js';
import { AndroidLibraryFilesystem } from '../../js/android/library-filesystem.js';
import { WebFileSystemScanAdapter } from '../../js/library/scan/web-file-system-adapter.js';
import { AndroidDocuments } from '../../js/android/documents.js';
import { selectAndroidFolderFiles } from '../../js/android/folder-import.js';
import { installAndroidFileDownloads } from '../../js/android/file-downloads.js';
import { UIManager } from '../../js/ui-manager.js';
import { getArtworkFiles, getLyricsFiles } from '../../js/ui/audio-player/lyrics-file-links.js';
import { gzip, tar, zip } from '../helpers/archive-fixtures.mjs';

let respond;
const transport = { postMessage(raw) {
    const request = JSON.parse(raw);
    Promise.resolve().then(() => respond(request)).then(
        result => transport.onmessage({ data: JSON.stringify({ version: 1, id: request.id, ok: true, result }) }),
        error => transport.onmessage({ data: JSON.stringify({ version: 1, id: request.id, ok: false,
            error: { code: error.name === 'AbortError' ? 'cancelled' : error.code ?? 'failed' } }) })
    );
} };
const host = { location: { origin: ANDROID_ORIGIN, href: `${ANDROID_ORIGIN}/assets/effetune.html` },
    effetuneAndroid: transport };
let bridge;
async function withDocuments(handler, callback) {
    respond = handler;
    await withGlobals({ window: host }, async () => {
        bridge = getAndroidBridge();
        await callback();
    });
}
after(() => bridge?.close());

test('Android screen stays on until the last overlapping operation exits, including failure', async () => {
    const requests = [];
    await withDocuments(({ command, payload }) => {
        assert.equal(command, 'window.keepScreenOn');
        requests.push(payload.enabled);
        return {};
    }, async () => {
        const release = holdAndroidScreenOn();
        await assert.rejects(withAndroidScreenOn(() => { throw new Error('work failed'); }), /work failed/);
        assert.deepEqual(requests, [true]);
        release();
        release();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(requests, [true, false]);
    });
});

test('Android scan reuses listing metadata and playback stats only the saved document URI', async () => {
    const tree = 'content://test/tree/music';
    const existing = { uri: tree + '/document/existing', name: 'track.flac', size: 42, lastModified: 123 };
    const requests = [];
    await withDocuments(({ command, payload }) => {
        requests.push([command, payload.uri ?? payload.relativePath]);
        if (command === 'documents.list') return { entries: [existing] };
        if (command === 'documents.stat') return payload.uri === existing.uri ? existing : {};
        if (command === 'documents.resolve') return existing;
        if (command === 'documents.read') return { data: bytesToBase64(Uint8Array.of(11, 22)) };
        assert.fail(command);
    }, async () => {
        const adapter = new AndroidLibraryFilesystem({ rootHandle: { androidUri: tree } });
        const [entry] = await Array.fromAsync(adapter.enumerateDirectory());
        assert.deepEqual(await adapter.statFile({ entry }), { fileIdentity: existing.uri, size: 42, mtimeMs: 123 });
        assert.deepEqual(requests, [['documents.list', tree]]);
        assert.equal((await adapter.getFile(entry.relativePath, undefined, existing.uri)).androidUri, existing.uri);
        assert.deepEqual(requests.splice(1), [['documents.stat', existing.uri]]);
        const stale = tree + '/document/missing';
        assert.equal((await adapter.getFile(entry.relativePath, undefined, stale)).androidUri, existing.uri);
        assert.deepEqual(requests.slice(1), [['documents.stat', stale], ['documents.resolve', entry.relativePath]]);
        const source = await adapter.openFileSource({ relativePath: entry.relativePath, fileIdentity: existing.uri });
        assert.equal(source.size, 42);
        assert.deepEqual(await source.read(4, 2), Uint8Array.of(11, 22));
        assert.deepEqual(requests.at(-1), ['documents.read', existing.uri]);
    });
});

test('SAF worker replies correlate concurrent reads and release rejected operations', async () => {
    const requests = [];
    await withGlobals({ window: undefined, location: { origin: ANDROID_ORIGIN },
        postMessage: message => requests.push(message) }, async () => {
        const first = requestAndroidDocument('documents.stat', { uri: 'content://first' });
        const second = requestAndroidDocument('documents.stat', { uri: 'content://second' });
        const failure = assert.rejects(second, /document access failed/);
        assert.notEqual(requests[0].id, requests[1].id);
        assert.equal(receiveAndroidDocumentReply({ type: 'unrelated' }), false);
        receiveAndroidDocumentReply({ type: 'android-document-reply', id: requests[1].id, ok: false });
        receiveAndroidDocumentReply({ type: 'android-document-reply', id: requests[0].id, ok: true, result: { size: 12 } });
        assert.deepEqual(await first, { size: 12 });
        await failure;
        assert.equal(receiveAndroidDocumentReply({ type: 'android-document-reply', id: requests[1].id, ok: true }), true);
        await assert.rejects(requestAndroidDocument('documents.pick', {}), /Unsupported/);
        assert.equal(requests.length, 2);
    });
    await withDocuments(request => {
        if (request.payload.uri === 'content://denied') throw new Error('private provider diagnostic');
        if (request.payload.uri === 'content://missing') throw Object.assign(new Error('private document path'), { code: 'document-not-found' });
        return { size: 12 };
    }, async () => {
        const replies = [];
        const worker = { postMessage: message => replies.push(message) };
        for (const [id, uri] of [['allowed', 'content://first'], ['denied', 'content://denied'], ['missing', 'content://missing']]) {
            assert.equal(forwardAndroidDocumentRequest(worker,
                { type: 'android-document-request', command: 'documents.stat', id, payload: { uri } }), true);
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(replies, [
            { protocolVersion: 1, type: 'android-document-reply', id: 'allowed', ok: true, result: { size: 12 } },
            { protocolVersion: 1, type: 'android-document-reply', id: 'denied', ok: false },
            { protocolVersion: 1, type: 'android-document-reply', id: 'missing', ok: false, code: 'document-not-found' }
        ]);
    });
});

test('SAF files stream bounded ranges and detect a provider truncation', async () => {
    const bytes = new Uint8Array(256 * 1024 + 3).fill(65), reads = [];
    await withDocuments(({ command, payload }) => {
        assert.equal(command, 'documents.read');
        reads.push(payload);
        return { data: bytesToBase64(payload.uri === 'content://truncated' ? new Uint8Array() :
            bytes.subarray(payload.offset, payload.offset + payload.length)) };
    }, async () => {
        const file = new AndroidDocumentFile({ uri: 'content://file', name: 'sample.bin', size: bytes.length });
        assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
        assert.deepEqual(reads.map(({ offset, length }) => [offset, length]), [[0, 256 * 1024], [256 * 1024, 3]]);
        assert.equal(await file.slice(-3).text(), 'AAA');
        assert.equal(reads.at(-1).offset, 256 * 1024);
        await assert.rejects(new AndroidDocumentFile({ uri: 'content://truncated', size: 10 }).arrayBuffer(), /changed while reading/);
    });
});

test('Android music selection expands archives from the picker, shared documents and file drops', async () => {
    const entries = [['set/song.mid', 'midi'], ['set/song.wrd', 'lyrics'], ['set/cover.jpg', 'cover']];
    const archives = new Map([
        ['content://picked/collection.tar.gz', gzip(tar(entries))],
        ['content://shared/collection.zip', zip(entries)]
    ]);
    const selections = [];
    const manager = Object.assign(Object.create(UIManager.prototype), {
        audioManager: { isAndroid: true },
        audioPlayer: { async loadFiles(files) { selections.push(files); } },
        playbackSelectionGeneration: 0,
        setError(key) { assert.fail(key); }
    });
    await withDocuments(({ command, payload: { uri, offset, length } }) => {
        assert.equal(command, 'documents.read');
        return { data: bytesToBase64(archives.get(uri).subarray(offset, offset + length)) };
    }, async () => {
        const [pickedUri, sharedUri] = archives.keys();
        const picked = new AndroidDocumentFile({
            uri: pickedUri, name: 'collection.tar.gz', size: archives.get(pickedUri).length
        });
        assert.equal(await manager.openWebPlaybackSelection([picked], true), true);
        await manager.createAudioPlayer([{
            uri: sharedUri, name: 'collection.zip', type: 'application/zip', size: archives.get(sharedUri).length
        }]);
        await manager.createAudioPlayer([new File([zip(entries)], 'dropped.zip')]);
    });
    assert.deepEqual(selections.map(files => files.map(file => file.name)), [['song.mid'], ['song.mid'], ['song.mid']]);
    for (const [file] of selections) {
        assert.ok(file instanceof File);
        assert.equal(await file.text(), 'midi');
        assert.equal(await getLyricsFiles(file)[0].text(), 'lyrics');
        assert.equal(await getArtworkFiles(file)[0].text(), 'cover');
    }
});

test('SAF folder imports retain nested SFZ paths and stop a cancelled or stalled listing', async () => {
    const calls = [];
    const documents = new AndroidDocuments({ async request(command, payload) {
        calls.push({ command, payload });
        if (command === 'documents.pick') return { uri: 'content://root', name: 'Bank' };
        if (payload.uri === 'content://samples') return { entries: [
            { uri: 'content://sample', name: 'note.wav', size: 3 }
        ], nextOffset: null };
        return payload.offset === 0 ? { entries: [{ uri: 'content://samples', name: 'Samples', isDirectory: true }], nextOffset: 1 }
            : { entries: [{ uri: 'content://sfz', name: 'bank.sfz', size: 12 }], nextOffset: null };
    } });
    const files = await selectAndroidFolderFiles({}, documents);
    assert.deepEqual(files.map(file => file.webkitRelativePath), ['Bank/Samples/note.wav', 'Bank/bank.sfz']);
    assert.deepEqual(calls.filter(call => call.command === 'documents.list').map(call => call.payload.offset), [0, 0, 1]);
    calls.length = 0;
    await assert.rejects(selectAndroidFolderFiles({ isCurrent: () => false }, documents), { name: 'AbortError' });
    assert.equal(calls.length, 1);
    await assert.rejects(selectAndroidFolderFiles({}, {
        pick: async () => ({ uri: 'content://root', name: 'Bank' }),
        list: async () => ({ entries: [], nextOffset: 0 })
    }), /Invalid folder page/);
});

test('SAF folder imports reject provider names that cannot form a single relative path component', async () => {
    for (const rootName of [false, true]) {
        for (const name of ['', '.', '..', '../outside', 'nested/file.wav', 'nested\\file.wav']) {
            const listed = [];
            await assert.rejects(selectAndroidFolderFiles({}, {
                pick: async () => ({ uri: 'content://root', name: rootName ? name : 'Bank' }),
                async list(uri) {
                    listed.push(uri);
                    assert.equal(uri, 'content://root');
                    return { entries: [
                        { uri: 'content://valid', name: 'valid.wav', size: 1 },
                        ...(rootName ? [] : [{ uri: 'content://invalid', name, isDirectory: true }])
                    ], nextOffset: null };
                }
            }), /invalid file name/);
            assert.deepEqual(listed, rootName ? [] : ['content://root']);
        }
    }
});

test('SAF library sidecar reads enforce size limits before fetching content', async () => {
    const requests = [];
    await withDocuments(({ command, payload }) => {
        requests.push({ command, payload });
        if (command === 'documents.resolve') return { uri: `content://${payload.relativePath}` };
        if (command === 'documents.stat') return { size: 3, lastModified: 42, name: 'track.lrc' };
        if (command === 'documents.list') return { entries: [{ name: 'Samples', isDirectory: true }, { name: 'track.lrc' }], nextOffset: null };
        if (command === 'documents.read') return { data: bytesToBase64(new TextEncoder().encode('abc')) };
        assert.fail(command);
    }, async () => {
        const filesystem = new AndroidLibraryFilesystem({ rootHandle: { androidUri: 'content://root' } });
        assert.deepEqual(await filesystem.listFileNames(''), ['track.lrc']);
        assert.deepEqual(await filesystem.statFile({ entry: { relativePath: 'track.lrc' } }),
            { fileIdentity: 'content://track.lrc', size: 3, mtimeMs: 42 });
        assert.deepEqual(await filesystem.readSmallFile({ relativePath: 'track.lrc', maximumBytes: 2 }),
            { tooLarge: true, size: 3, bytes: null });
        assert.equal(requests.some(request => request.command === 'documents.read'), false);
        const result = await filesystem.readSmallFile({ relativePath: 'track.lrc', maximumBytes: 3 });
        assert.equal(new TextDecoder().decode(result.bytes), 'abc');
        const count = requests.length;
        await assert.rejects(filesystem.resolve('../outside'), /Invalid document path/);
        assert.equal(requests.length, count);
    });
});

test('Android library scan lists DSD files and follows the video, score and score-archive preferences', async () => {
    const scores = ['song.mid', 'song.MIDI', 'song.kar', 'score.musicxml', 'score.xml', 'score.mxl'];
    await withDocuments(({ command }) => {
        assert.equal(command, 'documents.list');
        return {
            entries: ['normal.flac', 'song.dsf', 'other.DFF', 'clip.mp4', ...scores, 'scores.zip']
                .map(name => ({ name, isDirectory: false })),
            nextOffset: null
        };
    }, async () => {
        for (const includeMidi of [false, true]) {
            for (const includeVideo of [false, true]) {
                const filesystem = new WebFileSystemScanAdapter({
                    rootHandle: { kind: 'directory', androidUri: 'content://root' },
                    includeMidi, includeVideo, includeMidiArchives: true
                });
                const entries = [];
                for await (const entry of filesystem.enumerateDirectory()) entries.push(entry.relativePath);
                assert.deepEqual(entries, [
                    'normal.flac', 'song.dsf', 'other.DFF',
                    ...(includeVideo ? ['clip.mp4'] : []),
                    ...(includeMidi ? [...scores, 'scores.zip'] : [])
                ]);
            }
        }
    });
});

test('Android pipeline Share opens the file sharing chooser with the public URL as text', async () => {
    const requests = [], copies = [], messages = [];
    let click, fail = false;
    const manager = {
        shareButton: { addEventListener(type, listener) { assert.equal(type, 'click'); click = listener; } },
        shareAttemptRevision: 0, audioManager: { pipeline: [] }, getPipelineState: () => 'a+b',
        t: key => key, showTransientMessage: key => messages.push(key), setError: assert.fail
    };
    await withDocuments(request => {
        requests.push([request.command, request.payload]);
        if (fail) throw new Error('Chooser unavailable');
        return {};
    }, () => withGlobals({ navigator: { clipboard: { writeText: text => copies.push(text) } } }, async () => {
        UIManager.prototype.initShareButton.call(manager);
        await click();
        const url = 'https://effetune.frieve.com/effetune.html?p=a%2Bb';
        assert.deepEqual(requests, [['documents.share', { text: url, title: 'ui.title.sharePipeline' }]]);
        assert.deepEqual(copies, []);
        assert.deepEqual(messages, []);
        fail = true;
        await click();
        assert.deepEqual(copies, [url]);
        assert.deepEqual(messages, ['success.urlCopied']);
    }));
});

test('Android downloads retain revoked Blob data and distinguish cancel from export failure', async () => {
    const requests = [], notices = [];
    let click, mode = 'share', complete;
    await withDocuments(({ command, payload }) => {
        requests.push({ command, payload });
        if (command === 'documents.pick') {
            if (mode === 'cancel') { complete(); throw new DOMException('Cancelled', 'AbortError'); }
            return { uri: 'content://export', share: true };
        }
        if (command === 'documents.write' && mode === 'fail') throw new Error('Provider unavailable');
        if (command === 'documents.share') complete();
        return {};
    }, async () => {
        const windowRef = { ...host, document: { addEventListener(type, listener) { assert.equal(type, 'click'); click = listener; } },
            uiManager: { t: key => `t:${key}`, setError(...args) { notices.push(args); complete(); } } };
        installAndroidFileDownloads(windowRef);
        const download = () => {
            const href = URL.createObjectURL(new Blob(['exported'], { type: 'text/plain' }));
            let prevented = false;
            click({ target: { closest: () => ({ href, download: 'preset.txt' }) }, preventDefault() { prevented = true; } });
            URL.revokeObjectURL(href);
            assert.equal(prevented, true);
        };
        await new Promise((resolve, reject) => {
            const guard = setTimeout(() => reject(new Error('Export did not finish')), 2000);
            complete = () => { clearTimeout(guard); resolve(); };
            download();
        });
        assert.deepEqual(requests.map(request => request.command),
            ['documents.pick', 'window.keepScreenOn', 'documents.write', 'window.keepScreenOn', 'documents.share']);
        assert.deepEqual([requests[1].payload.enabled, requests[3].payload.enabled], [true, false]);
        assert.equal(atob(requests[2].payload.data), 'exported');
        // The native Save/Share chooser is labelled in the app's language.
        assert.equal(requests[0].payload.saveLabel, 't:fileExport.android.save');
        assert.equal(requests[4].payload.title, 't:fileExport.android.share');
        mode = 'cancel';
        await new Promise((resolve, reject) => {
            const guard = setTimeout(() => reject(new Error('Export picker did not open')), 2000);
            complete = () => { clearTimeout(guard); resolve(); };
            download();
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(notices, []);
        mode = 'fail';
        await withGlobals({ console: Object.assign(Object.create(console), { error() {} }) }, async () => {
            await new Promise((resolve, reject) => {
                const guard = setTimeout(() => reject(new Error('Export error was not shown')), 2000);
                complete = () => { clearTimeout(guard); resolve(); };
                download();
            });
        });
        assert.deepEqual(notices, [['error.fileExportFailed', true]]);
    });
});

test('Android export interception leaves ordinary and external links alone and saves supported download URLs', async () => {
    const requests = [], fetched = [];
    let click, complete;
    await withDocuments(({ command, payload }) => {
        if (command === 'window.keepScreenOn') return {};
        requests.push({ command, payload });
        if (command === 'documents.pick') return { uri: 'content://export' };
        assert.equal(command, 'documents.write');
        complete();
        return {};
    }, async () => {
        await withGlobals({ fetch: async url => {
            fetched.push(url);
            return new Response(new Blob(['saved'], { type: 'text/plain' }));
        } }, async () => {
            installAndroidFileDownloads({ ...host, document: { addEventListener(_type, listener) { click = listener; } } });
            const activate = link => {
                let prevented = false;
                click({ target: { closest(selector) { assert.equal(selector, 'a[download]'); return link; } },
                    preventDefault() { prevented = true; } });
                return prevented;
            };
            assert.equal(activate(null), false);
            assert.equal(activate({ href: 'https://external.invalid/file.txt', download: 'file.txt' }), false);
            assert.deepEqual(fetched, []);
            assert.deepEqual(requests, []);
            for (const href of [`blob:${ANDROID_ORIGIN}/export`, 'data:text/plain,saved', `${ANDROID_ORIGIN}/assets/export.txt`]) {
                const start = requests.length;
                await new Promise((resolve, reject) => {
                    const guard = setTimeout(() => reject(new Error('Supported download did not finish')), 2000);
                    complete = () => { clearTimeout(guard); resolve(); };
                    assert.equal(activate({ href, download: 'export.txt' }), true);
                });
                assert.equal(fetched.at(-1), href);
                assert.deepEqual(requests.slice(start).map(request => request.command), ['documents.pick', 'documents.write']);
                assert.equal(requests[start].payload.name, 'export.txt');
                assert.equal(atob(requests.at(-1).payload.data), 'saved');
            }
        });
    });
});
