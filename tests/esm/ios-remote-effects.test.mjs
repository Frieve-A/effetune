import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { EffeTuneClient } from '../../mcp/src/client.mjs';
import { createIOSRemoteApi } from '../../js/ios/remote-player.js';
import { getIOSSharedLibrary } from '../../js/ios/shared-library.js';
import { identifySingleIr } from '../../js/ir-library/ir-library-id.js';
import { createRemoteIrLibrary } from '../../js/remote/remote-ir-library.js';
import { RemoteSession } from '../../js/remote/remote-session.js';
import { startRemoteControl } from '../../js/remote/remote-control.js';
import { CONTENT, parseDidl, parseSoapResponse, soapEnvelope } from '../../js/network-music/upnp/protocol.js';

const protocol = createRequire(import.meta.url)('../../electron/remote-music-dispatcher.cjs');

async function remoteSession(t, uiManager, irLibraryService) {
    const callbacks = new Map(), sockets = new Map(), hellos = [];
    const win = Object.assign(new EventTarget(), { crypto, document: { getElementById: () => null, querySelector: () => null },
        uiManager, irLibraryService, audioManager: { pipeline: [], masterBypass: false },
        pluginManager: { pluginClasses: { Volume: {} } },
        pipelineManager: { core: { workletSync: { updateMasterBypass(value) { win.audioManager.masterBypass = value; } } } } });
    const bridge = {
        on(key, fn) { callbacks.set(key, fn); return () => callbacks.delete(key); },
        async request(command, args) {
            if (command === 'remoteSocket.send') sockets.get(args.clientId).emit('message', args.text);
            if (command === 'remoteSocket.sendPart') {
                const socket = sockets.get(args.clientId);
                if (args.offset === 0) socket.parts = [];
                const part = Buffer.from(args.data, 'base64');
                socket.parts.push(part);
                if (args.offset + part.length === args.total) {
                    socket.emit('message', Buffer.concat(socket.parts).toString());
                    socket.parts = [];
                }
            }
            if (command === 'remoteSocket.hello') hellos.push(args);
            return {};
        }
    };
    const api = createIOSRemoteApi(win, bridge, () => protocol);
    win.electronAPI = { remoteV1: api };
    const controller = await startRemoteControl(win);
    t.after(async () => {
        clearInterval(controller.pollTimer);
        clearTimeout(controller.publishTimer);
        controller.disposeIrWatch?.();
        await api.rendererUnavailable();
    });
    class Socket extends EventEmitter {
        static OPEN = 1;
        readyState = 1;
        constructor(url) {
            super();
            this.id = crypto.randomUUID();
            sockets.set(this.id, this);
            callbacks.get('ios-remote-connected')({ clientId: this.id, effectsOnly: new URL(url).pathname === '/pwa/v1/effects' });
            this.on('open', () => this.onopen?.());
            this.on('message', data => this.onmessage?.({ data }));
            this.on('close', code => this.onclose?.({ code }));
            queueMicrotask(() => this.emit('open'));
        }
        send(text, callback) {
            callbacks.get('ios-remote-frame')({ clientId: this.id, requestId: crypto.randomUUID(), text });
            callback?.();
        }
        close() {
            callbacks.get('ios-remote-closed')({ clientId: this.id });
            sockets.delete(this.id);
            this.emit('close', 1000);
        }
        terminate() { this.close(); }
    }
    return { sockets, hellos, Socket, clientAt: path => new EffeTuneClient({
        url: `http://192.168.1.2:47300${path}?t=shared`, WebSocketImpl: Socket, requestTimeoutMs: 1000
    }) };
}

test('existing MCP client controls an iOS effects session and reads the music protocol while PWA effects are scoped', async t => {
    const { sockets, hellos, clientAt } = await remoteSession(t, { networkMusic: { api: { networkMusicGetState: () => ({}) } } });
    for (const [path, limited] of [['/', false], ['/pwa/v1/effects', true]]) {
        const client = clientAt(path);
        try {
            const hello = await client.connect();
            assert.deepEqual(hello.effects, ['Volume']);
            assert.deepEqual([hellos.at(-1).app, hellos.at(-1).version], [client.clientName, client.clientVersion]);
            assert.ok(sockets.has(hellos.at(-1).clientId));
            assert.equal(client.hasFeature('music1'), !limited);
            await client.request({ op: 'bypass', on: true });
            assert.equal((await client.request({ op: 'get' })).data.masterBypass, true);
            if (limited) await assert.rejects(client.request({ op: 'listMusicDevices' }), /unauthorized/);
            else {
                const devices = (await client.request({ op: 'listMusicDevices' })).data;
                assert.equal(devices.ok, true);
                assert.equal(devices.result.players[0].playerId, 'local');
            }
        } finally { client.close(); }
    }
});

test('a replacement iOS effects connection must restart an interrupted IR upload before it can download the original', { timeout: 5000 }, async t => {
    const chunkSize = 512 * 1024;
    const bytes = Buffer.alloc(chunkSize + 16, 0x51);
    bytes.fill(0xa7, chunkSize);
    const { irId } = await identifySingleIr(bytes);
    const file = new File([bytes], 'Room.wav');
    let savedFile;
    const { Socket } = await remoteSession(t, {}, {
        async importFiles([original]) { savedFile = original; return { imported: [{ irId }] }; },
        get: id => id === irId && savedFile && { composition: 'single', originals: [{ fileName: savedFile.name }] },
        store: { readOriginal: async () => new Uint8Array(await savedFile.arrayBuffer()) }
    });
    const session = new RemoteSession({ url: 'ws://phone.local/pwa/v1/effects', WebSocketImpl: Socket });
    t.after(() => session.stop());
    const connect = async () => {
        session.start();
        assert.equal((await once(session, 'status'))[0].detail.status, 'open');
    };
    let downloaded;
    const library = createRemoteIrLibrary(session, null, { download: (data, name) => { downloaded = { data, name }; } });
    await connect();
    await assert.rejects(library.importFiles([file], { onProgress: ({ completedCount }) => {
        if (completedCount === 1) session.stop();
    } }), /connection changed/);
    await connect();
    await assert.rejects(session.sendCommand({ op: 'putIR', id: irId, bytes: bytes.length, total: 2, index: 1,
        data: bytes.subarray(chunkSize).toString('base64') }), /out of order/);
    assert.equal(savedFile, undefined);
    const { imported } = await library.importFiles([file]);
    assert.deepEqual(imported, [{ irId, fileLabel: file.name }]);
    await library.downloadEntry({ ...imported[0], downloadable: true });
    assert.equal(downloaded.name, file.name);
    assert.deepEqual(Buffer.from(downloaded.data), bytes);
});

test('an MCP queue entry renews its iOS library grant only while gateway access is enabled', async t => {
    const item = { serverId: 'paired-library', trackId: 'song' };
    let shared = true, grants = 0, entry;
    const network = {
        networkMusicGetState: () => ({ gatewayPermissions: { libraries: shared }, libraries: [{ id: item.serverId, available: true }] }),
        networkMusicResolveTrack(selection) {
            assert.deepEqual(selection, { ...item, localPlayback: true });
            return { uri: 'http://192.168.1.4/media/' + ++grants, title: 'Song' };
        }
    };
    const adapter = {
        queue: [], getSnapshot: () => ({ volume: {}, avTransport: {} }),
        enqueueAction({ action, args }, respond) {
            this.commandChain = (async () => {
                if (action === 'Snapshot') return respond({ ok: true });
                assert.equal(action, 'PlayItems');
                assert.equal(args.operationKind, 'queue');
                if (await respond({ ok: true })) {
                    entry = args.createProvider(args.items[0], { title: 'Song' });
                    this.queue.push({ id: 1, meta: entry.meta });
                }
            })();
        }
    };
    const { clientAt } = await remoteSession(t, { networkMusic: { api: network },
        audioPlayer: { activateOpenHomePlaybackAdapter: () => adapter } });
    const client = clientAt('/');
    try {
        await client.connect();
        const queued = (await client.request({ op: 'queueMusic', items: [item] })).data;
        assert.equal(queued.result.queue[0].title, 'Song');
        assert.equal((await entry.provider()).mediaSource, 'http://192.168.1.4/media/1');
        shared = false;
        await assert.rejects(entry.provider(), { code: 'unavailable' });
        assert.equal(grants, 1);
        const denied = (await client.request({ op: 'queueMusic', items: [item] })).data;
        assert.equal(denied.error.code, 'unavailable');
        const playback = (await client.request({ op: 'getPlayback' })).data.result;
        assert.deepEqual(playback.queue, queued.result.queue);
        assert.doesNotMatch(JSON.stringify(playback), /192\.168/);
    } finally { client.close(); }
});

test('a shared iOS track resolves to a scoped grant without leaking its Files capability and disappears on revoke', async () => {
    const host = 'uuid:iphone', origin = 'http://192.168.1.2:47300';
    const track = { trackUid: 'song', folderId: 'music', title: 'Song', relativePath: 'album/a.flac',
        fileIdentity: 'content://effetune-ios/tree/example/document/opaque', size: 1000, sourceKind: 'file' };
    let sharing = { enabled: true, folderIds: ['music'], id: host, updateId: 1 };
    let granted;
    const bridge = { async request(command, payload) {
        if (command === 'share.status') return sharing;
        if (command === 'share.issueGrant') {
            granted = payload;
            return { uri: origin + '/pwa/v1/media/abcdef0123456789abcdef0123456789' };
        }
        if (command === 'share.respond') return payload;
        throw new Error(command);
    } };
    const catalog = {
        subscribeInvalidations: () => () => {}, getTrack: async () => track,
        getTrackStorageIdentity: async () => track,
        querySharedLibrary: async ({ folderIds, catalogQuery }) => {
            assert.deepEqual(folderIds, ['music']);
            assert.equal(catalogQuery, 'Song');
            return { rows: [{ ...track, kind: 'track' }], total: 1 };
        }
    };
    const sharingApi = getIOSSharedLibrary({ uiManager: { ensureLibraryManager: async () => ({ client: catalog }) } }, bridge);
    const answer = (route, payload) => sharingApi.answer({ requestId: 'request', playerId: host,
        baseOrigin: origin, route, body: { serverId: host, ...payload } });
    const page = await answer('browse', { objectId: 'view:tracks', query: 'Song' });
    assert.equal(page.items[0].playable, true);
    const item = await answer('resolve', { trackId: page.items[0].id, audience: 'browser' });
    assert.equal(granted.uri, track.fileIdentity);
    assert.equal(granted.folderId, 'music');
    assert.equal(item.resources[0].protocolInfo, 'http-get:*:audio/flac:*');
    assert.equal(item.resources[0].uri, item.uri);
    assert.doesNotMatch(JSON.stringify({ page, item }), /content:\/\/|album\/a\.flac/);
    const body = soapEnvelope({ type: CONTENT }, 'Browse', { ObjectID: page.items[0].id, BrowseFlag: 'BrowseMetadata',
        StartingIndex: 0, RequestedCount: 1, Filter: '*', SortCriteria: '' });
    const result = parseSoapResponse(await sharingApi.contentDirectory(body, origin, 1), 'Browse');
    const [dlnaItem] = parseDidl(result.Result);
    assert.equal(dlnaItem.title, 'Song');
    const url = new URL(dlnaItem.resources[0].uri);
    assert.equal(url.origin, origin);
    assert.match(url.pathname, /^\/media\/[\w-]{32}$/);
    assert.equal((await sharingApi.mediaResource(url.pathname.split('/').at(-1))).uri, track.fileIdentity);
    sharing = { ...sharing, enabled: false, updateId: 2 };
    await sharingApi.loadShareStatus(true);
    await assert.rejects(answer('resolve', { trackId: page.items[0].id, audience: 'browser' }));
});
