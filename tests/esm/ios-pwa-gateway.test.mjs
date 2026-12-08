import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { answerIOSGateway } from '../../js/ios/pwa-gateway.js';
import { createIOSRemoteApi } from '../../js/ios/remote-player.js';
import { getIOSSharedLibrary } from '../../js/ios/shared-library.js';
import { PwaNetworkMusicTransport } from '../../js/network-music/pwa-transport.js';
import { IOSNetworkMusicTransport } from '../../js/ios/network-music-transport.js';
import { createPwaPlaybackTrack } from '../../js/network-music/pwa-playback-provider.js';
import { didl, didlItem } from '../../js/network-music/upnp/protocol.js';

test('Swift gateway capabilities constrain every media and artwork redirect to the registered NAS', {
    skip: process.platform !== 'darwin' && 'Requires the Apple Network framework'
}, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'effetune-gateway-media-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
    const executable = path.join(dir, 'gateway-media');
    const inputs = ['../../ios/EffeTune/IOSUPnP.swift', '../../ios/EffeTune/IOSNetworkRoute.swift', '../fixtures/ios-gateway-media.swift']
        .map(file => fileURLToPath(new URL(file, import.meta.url)));
    const target = (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-apple-macos14.0';
    const build = spawnSync('xcrun', ['--sdk', 'macosx', 'swiftc', '-target', target, ...inputs, '-o', executable], { encoding: 'utf8' });
    assert.equal(build.status, 0, build.error?.message || build.stderr);
    const run = spawnSync(executable, [], { encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.error?.message || run.stderr);
});

test('the paired PWA playback provider and artwork use the advertised NAS address with named DIDL resources', async t => {
    const serverId = 'uuid:library', hostId = 'uuid:phone', address = '192.168.1.24';
    const origin = 'https://music.example.com:4443', media = 'https://nas.local/music.flac', cover = 'https://nas.local/cover.jpg';
    const mediaGrant = origin + '/pwa/v1/media/' + 'a'.repeat(32), artGrant = origin + '/pwa/v1/artwork/' + 'b'.repeat(32);
    const storage = { setItem() {}, getItem() {} }, win = new EventTarget();
    win.document = new EventTarget();
    const registrations = [], grants = [];
    const bridge = { on: () => () => {}, async request(name, args) {
        if (name === 'gateway.register') assert.fail('A shared NAS stream needs a library-scoped registration');
        if (name === 'gateway.registerLibraryMedia') {
            registrations.push(args);
            assert.equal(args.address, address);
            assert.equal(args.serverId, serverId);
            if (args.url !== (args.artwork ? cover : media)) throw new Error('unavailable');
            return { playbackUrl: args.artwork ? 'signed-artwork' : 'signed-media' };
        }
        if (name === 'share.issueArtwork' || name === 'share.issueGrant') {
            grants.push(args);
            assert.equal(args.artwork, 'signed-artwork');
            if (name === 'share.issueGrant') assert.equal(args.uri, 'signed-media');
            return { uri: mediaGrant, artwork: artGrant };
        }
        return {};
    } };
    const host = new IOSNetworkMusicTransport({ windowRef: win, bridge, storage, loadConfig: async () => ({}) });
    t.after(() => host.dispose());
    host.restoreDiscovery = true;
    const device = { id: serverId, name: 'NAS', available: true, address,
        services: new Map([['urn:schemas-upnp-org:service:ContentDirectory', {}]]) };
    host.direct.discovery.devices.set(serverId, device);
    host.networkMusicGetState = async () => ({ libraries: [device], players: [], gatewayPermissions: { libraries: true } });
    let source = media;
    host.direct.invoke = async (_endpoint, action) => {
        assert.equal(action, 'Browse');
        return { TotalMatches: 1, Result: didl([didlItem({ id: 'song', title: 'Song', artwork: cover,
            resources: [{ uri: source, protocolInfo: 'http-get:*:audio/flac:*' }] })]) };
    };
    const pwa = new PwaNetworkMusicTransport({ windowRef: null, storage, fetchImpl: async (link, init) => {
        const url = new URL(link);
        const result = await answerIOSGateway({ route: url.pathname.split('/').at(-1), playerId: hostId, requestId: 'request',
            method: init.method, body: init.body ? JSON.parse(init.body) : {} }, host, bridge, () => true);
        return Response.json(result);
    } });
    t.after(() => pwa.dispose());
    await pwa.register(origin + '/?t=token');
    const id = (await pwa.networkMusicGetState()).libraries[0].id;
    const { items } = await pwa.networkMusicBrowse({ serverId: id, objectId: '0' });
    assert.equal(items[0].artwork, artGrant);
    const track = createPwaPlaybackTrack(pwa, items[0]);
    const result = await track.provider();
    assert.equal(result.mediaSource, mediaGrant);
    assert.equal(track.meta.artworkUrl, artGrant);
    assert.deepEqual(registrations.map(row => [row.url, row.artwork]), [[cover, true], [media, false], [cover, true]]);
    assert.equal(grants.length, 2);
    source = 'https://other.local/unavailable.flac';
    await assert.rejects(track.provider());
    assert.equal(grants.length, 2);
});

test('a paired PWA browses and plays a permitted Subsonic library through an iOS gateway', async t => {
    const hostId = 'uuid:ios', sourceId = 'subsonic:source', player = 'uuid:speaker';
    const source = 'http://127.0.0.1:18765/subsonic/stream?source=subsonic%3Asource&id=song';
    const browser = 'https://music.example.com:4443', relay = 'http://192.168.1.20:12345';
    const signature = 'a'.repeat(32), grants = [], controls = [];
    let permissions = { libraries: false, players: false }, current = true;
    const cover = browser + '/pwa/v1/artwork/' + signature;
    const track = { id: 'song', trackId: 'song', title: 'Song', playable: true, uri: source,
        artwork: source.replace('/stream?', '/artwork?'),
        resources: [{ protocolInfo: 'http-get:*:audio/flac:*' }], transcodedResource: { protocolInfo: 'http-get:*:audio/mpeg:*', format: 'mp3' } };
    const bridge = { async request(name, args) {
        if (name === 'share.status') return { enabled: false };
        if (name === 'remote.authorize') { if (!current) throw new Error('unauthorized'); return {}; }
        if (name === 'share.issueArtwork') {
            assert.equal(args.artwork, track.artwork);
            assert.equal(args.audience, 'browser');
            assert.equal(args.serverId, sourceId);
            return { artwork: cover };
        }
        if (name === 'share.issueGrant') {
            grants.push(args);
            return { uri: (args.audience === 'player' ? relay : browser) + '/pwa/v1/media/' + signature };
        }
        if (name === 'upnp.http') return { status: 200, text: JSON.stringify({ audience: 'player', target: { hostId, playerId: player } }) };
        throw new Error(name);
    } };
    const api = { gatewayPlayerAuthorization: () => () => permissions.players, sources: new Map([[sourceId, {}]]), direct: { discovery: { devices: new Map([[player, { address: '192.168.1.10' }]]) },
        playerCommand: async command => { controls.push(command); return { playerId: player, queue: [], total: 0 }; } },
    networkMusicGetState: async () => ({ gatewayPermissions: permissions,
        players: [{ id: player, name: 'Speaker', available: true, url: 'private' }],
        libraries: [{ id: sourceId, name: 'Songs', available: true, password: 'secret' }] }),
    networkMusicBrowse: async () => ({ items: [track], total: 1 }),
    networkMusicResolveTrack: async () => track };
    const fetchImpl = async (link, init) => {
        const url = new URL(link), body = init.body ? JSON.parse(init.body) : Object.fromEntries(url.searchParams);
        assert.equal(init.headers.Authorization, 'Bearer token');
        const reply = await answerIOSGateway({ route: url.pathname.split('/').at(-1), playerId: hostId,
            requestId: 'request', body, method: init.method, baseOrigin: browser }, api, bridge, () => current);
        return Response.json(reply);
    };
    const pwa = new PwaNetworkMusicTransport({ windowRef: null, fetchImpl, storage: { setItem() {}, getItem() {} } });
    t.after(() => pwa.dispose());
    await pwa.register(browser + '/?t=token');
    assert.equal((await pwa.networkMusicGetState()).libraries.length, 0);
    permissions = { libraries: true, players: true };
    const discovered = await pwa.networkMusicDiscover();
    const serverId = discovered.libraries[0].id, playerId = discovered.players.find(row => row.name.startsWith('Speaker')).id;
    assert.doesNotMatch(JSON.stringify(discovered), /password|secret|127\.0\.0\.1/);
    const page = await pwa.networkMusicBrowse({ serverId, objectId: '0' });
    assert.equal(page.items[0].title, 'Song');
    assert.equal(page.items[0].artwork, cover);
    assert.doesNotMatch(JSON.stringify(page), /127\.0\.0\.1/);
    const result = await pwa.networkMusicResolveTrack({ serverId, trackId: 'song', localPlayback: true });
    assert.equal(result.uri, browser + '/pwa/v1/media/' + signature);
    const output = await pwa.networkMusicResolveTrack({ serverId, trackId: 'song', target: {
        hostId, playerId: player, protocolInfo: 'http-get:*:audio/mpeg:*' } });
    assert.equal(grants.at(-1).peer, '192.168.1.10');
    assert.equal(new URL(grants.at(-1).uri).searchParams.get('format'), 'mp3');
    assert.equal(output.quality, 'transcoded');
    await pwa.networkMusicPlayerCommand({ playerId, action: 'replace', play: true, items: [{ serverId, trackId: 'song' }] });
    assert.equal(controls[0].gatewayResolved, true);
    assert.equal(controls[0].tracks[0].uri, relay + '/pwa/v1/media/' + signature);
    api.direct.playerCommand = async command => { command.mutationStarted = true; throw new Error('Disconnected'); };
    await assert.rejects(answerIOSGateway({ route: 'player', method: 'POST', playerId: hostId, body: { playerId: player, action: 'play' } }, api, bridge, () => true),
        { code: 'unknownOutcome' });
    permissions = { libraries: false, players: false };
    await assert.rejects(answerIOSGateway({ route: 'resolve', playerId: hostId, body: { serverId: sourceId } }, api, bridge, () => true), { code: 'forbidden' });
    current = false;
    await assert.rejects(answerIOSGateway({ route: 'info', playerId: hostId, body: {} }, api, bridge, () => false), /unauthorized/);
});

test('paired archive MIDI resolves to the same extracted bytes as the opt-in library server', async () => {
    const base = 'http://192.168.1.3:47301', id = 'uuid:phone';
    const midi = new Uint8Array([77, 84, 104, 100]);
    const row = { trackUid: 'song', title: 'Score', folderId: 'scores', relativePath: 'set.zip', entryKey: 'archive:set.zip#disc/score.mid',
        sourceKind: 'archive-entry', fileIdentity: 'content://effetune-ios/tree/opaque' };
    const catalog = { getTrack: async () => row, getTrackStorageIdentity: async () => row,
        querySharedLibrary: async () => ({ rows: [{ ...row, kind: 'track' }], total: 1 }),
        resolveSequenceEntrySource: async () => ({ file: new File([midi], 'score.mid') }), subscribeInvalidations: () => () => {} };
    let grant;
    const bridge = { async request(name, args) {
        if (name === 'share.status') return { enabled: true, id, folderIds: ['scores'], baseUrl: base, updateId: 2 };
        if (name === 'share.issueGrant') { grant = args; return { uri: base + '/pwa/v1/media/' + 'a'.repeat(32) }; }
        throw new Error(name);
    } };
    const host = getIOSSharedLibrary({ uiManager: { ensureLibraryManager: async () => ({ client: catalog }) } }, bridge);
    const ask = (route, fields) => host.answer({ requestId: 'request', route, playerId: id, baseOrigin: base, body: { serverId: id, ...fields } });
    const track = (await ask('browse', { objectId: 'view:tracks' })).items[0];
    assert.equal(track.playable, true);
    const resolved = await ask('resolve', { trackId: track.id, audience: 'browser' });
    assert.equal(resolved.resources[0].protocolInfo, 'http-get:*:audio/midi:*');
    assert.equal(grant.updateId, 2);
    assert.equal(grant.folderId, 'scores');
    assert.equal(new URL(grant.uri).origin, base);
    assert.deepEqual((await host.mediaResource(new URL(grant.uri).pathname.split('/').at(-1))).bytes, midi);
    assert.doesNotMatch(JSON.stringify(resolved), /content:|set\.zip|score\.mid/);
    host.applyShareStatus({ enabled: false, id, folderIds: [], updateId: 3 });
    await assert.rejects(ask('resolve', { trackId: track.id, audience: 'browser' }));
});

test('remote settings use opaque selections for TLS and cancellation keeps the previous selection', async () => {
    const calls = [];
    const bridge = { on: () => () => {}, async request(name, payload) {
        calls.push([name, payload]);
        if (name === 'remote.selectConnectionFile' && payload.kind === 'key') throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
        if (name === 'remote.selectConnectionFile') return { selectionId: 'certificate-selection', fileName: 'server.pem' };
        if (name === 'remote.testConnection') return { ok: true };
        if (name === 'remote.join') return { ok: true };
        return {};
    } };
    const api = createIOSRemoteApi({}, bridge);
    const { selectionId } = await api.settings.selectConnectionFile('certificate');
    assert.equal(await api.settings.selectConnectionFile('key'), null);
    await api.settings.setConnection({ endpoint: 'https://music.example.com:4443', certificateSelection: selectionId });
    assert.deepEqual(calls.at(-1)[1], { endpoint: 'https://music.example.com:4443', certificateSelection: selectionId });
    assert.equal((await api.settings.testConnection()).ok, true);
    const link = 'ws://192.168.1.10:47300/?t=abcdefgh';
    assert.deepEqual(await api.settings.join(link), { ok: true });
    assert.deepEqual(calls.at(-1), ['remote.join', { link }]);
    await api.rendererUnavailable();
});
