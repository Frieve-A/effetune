import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter, once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { IOSNetworkMusicTransport } from '../../js/ios/network-music-transport.js';
import { IOSNetworkOutput } from '../../js/ios/network-output.js';
import { createIOSOpenHome } from '../../js/ios/openhome.js';
import { getIOSSharedLibrary } from '../../js/ios/shared-library.js';
import { CONTENT, didl, didlItem, soapEnvelope } from '../../js/network-music/upnp/protocol.js';
import { NetworkMusicController } from '../../js/network-music/controller.js';
import { answerIOSGateway } from '../../js/ios/pwa-gateway.js';
import { PwaSubsonicSource } from '../../js/network-music/subsonic-source.js';
import { UIManager } from '../../js/ui-manager.js';

function environment() {
  const win = new EventTarget();
  win.document = new EventTarget();
  const store = new Map();
  win.localStorage = { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) };
  const handlers = new Map();
  const requests = [];
  const bridge = {
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event); },
    async request(name, args) { requests.push({ name, args }); return {}; }
  };
  return { win, bridge, handlers, requests };
}

test('a picked Files document and a native Subsonic song use the normal AV queue without publishing a folder', async t => {
  const { win, bridge, requests, handlers } = environment(), peer = '192.168.1.40', id = 'uuid:receiver';
  const local = 'content://effetune-ios/tree/one/song.flac', source = 'subsonic:music';
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    if (name === 'share.route') { assert.equal(args.host, peer); return { baseUrl: 'http://192.168.1.5' }; }
    if (name === 'documents.stat') { assert.equal(args.uri, local); return { name: 'Song.flac', size: 100 }; }
    if (name === 'share.publish') { assert.equal(args.target, peer); return { uri: 'http://192.168.1.5:56123/media/' + args.token }; }
    if (name === 'share.revoke') return { hasFiles: args.keep.length > 0 };
    if (name === 'remote.authorize') return {};
    if (name === 'upnp.http') return { status: 200, text: JSON.stringify({ audience: 'player', target: { hostId: 'uuid:host', playerId: id } }) };
    throw new Error(name);
  };
  const api = new IOSNetworkMusicTransport({ windowRef: win, bridge, loadConfig: async () => ({}) });
  t.after(() => api.dispose());
  const device = { id, name: 'Receiver', available: true, address: peer, services: new Map([['urn:schemas-upnp-org:service:AVTransport', {}]]) };
  api.direct.discovery.devices.set(id, device);
  let currentURI = '', playing = 'STOPPED', position = '0:00:00', poll;
  api.direct.startPollingInterval = callback => { poll = callback; return 1; };
  const played = [];
  api.direct.invoke = async (_service, action, args) => {
    if (action === 'SetAVTransportURI') { currentURI = args.CurrentURI; position = '0:00:00'; played.push(currentURI); }
    if (action === 'Play') playing = 'PLAYING';
    if (action === 'GetTransportInfo') return { CurrentTransportState: playing };
    if (action === 'GetPositionInfo') return { TrackURI: currentURI, TrackDuration: '0:01:00', RelTime: position };
    return {};
  };
  const controller = { api, selectedPlayerId: id, refreshPlayer() {}, uiManager: {}, reportError(error) { throw error; } };
  controller.playFiles = NetworkMusicController.prototype.playFiles;
  const errors = [], ui = { networkMusic: controller, beginPlaybackFileSelection: () => new AbortController(), setError: key => errors.push(key) };
  const original = globalThis.window;
  globalThis.window = { location: new URL('http://127.0.0.1:18765/effetune.html'), webkit: { messageHandlers: { effetuneIOS: { postMessage() {} } } } };
  try {
    const open = files => UIManager.prototype.openWebPlaybackSelection.call(ui, files, true);
    assert.equal(await open([{ name: 'Song.flac', androidUri: local }]), true);
    for (const [name, key] of [['album.zip', 'networkMusic.unsupported'], ['disc.cue', 'networkMusic.cueUnsupported']]) {
      assert.equal(await open([{ name, androidUri: local }]), false);
      assert.equal(errors.at(-1), key);
    }
    assert.equal(await open([{ name: 'Song.flac' }]), false);
    assert.equal(errors.at(-1), 'networkMusic.libraryRequired');
  } finally { if (original === undefined) delete globalThis.window; else globalThis.window = original; }
  const song = { id: 'song', title: 'Subsonic', contentType: 'audio/flac', coverArt: 'cover', transcodedContentType: 'audio/mpeg', transcodedSuffix: 'mp3' };
  const subsonic = new PwaSubsonicSource({ id: source, name: 'Library', android: { url: () => '/subsonic/stream' } });
  subsonic.request = async () => ({ song });
  api.sources.set(source, subsonic);
  assert.equal(NetworkMusicController.prototype.canPlayItem.call({ api, selectedPlayerId: id,
    playerStates: new Map([[id, { protocolInfo: 'http-get:*:audio/mpeg:*' }]]) }, subsonic.track(song)), true);
  assert.equal(api.canPlayItem({ serverId: source, playable: true }, id), true);
  assert.equal(NetworkMusicController.prototype.unavailableItemKey.call({ api, selectedPlayerId: id },
    { serverId: source, requiresGateway: true }), 'networkMusic.unsupported');
  assert.equal(NetworkMusicController.prototype.unavailableItemKey.call({ api, selectedPlayerId: 'different-player' },
    { serverId: source, requiresGateway: true }), 'networkMusic.settings.gatewayRequired');
  await api.networkMusicPlayerCommand({ playerId: id, action: 'insert', items: [{ serverId: source, trackId: 'song' }] });
  const publications = requests.filter(r => r.name === 'share.publish').map(r => r.args);
  assert.equal(publications[0].uri, local);
  assert.deepEqual([publications[1].serverId, publications[1].trackId, publications[1].coverArtId], [source, 'song', 'cover']);
  api.direct.getCatalog = async () => ({ repository: {
    getTrackStorageIdentity: async () => ({ fileIdentity: local, folderId: 'not-shared' }), getTrack: async () => ({ title: 'Private catalog song' })
  } });
  const privateState = await api.networkMusicPlayerCommand({ playerId: id, action: 'insert', items: [{ serverId: 'local', trackId: 'catalog-id' }] });
  assert.equal(privateState.queue.at(-1).title, 'Private catalog song');
  assert.equal(requests.some(r => ['share.start', 'share.status'].includes(r.name)), false);
  // A completed HTTP command leaves the AV queue with a revocable player permission.
  api.networkMusicGetState = async () => ({ gatewayPermissions: { players: true }, players: [device], libraries: [] });
  let current = true;
  const track = token => {
    const uri = 'http://192.168.1.6:9000/pwa/v1/media/' + token.repeat(32);
    return { uri, title: token, metadata: '', resources: [{ uri, protocolInfo: 'http-get:*:audio/flac:*' }] };
  };
  const tracks = [track('a'), track('b')];
  await answerIOSGateway({ route: 'player', method: 'POST', requestId: 'r', playerId: 'uuid:host',
    body: { playerId: id, action: 'replace', tracks, play: true } }, api, bridge, () => current);
  current = false; playing = 'STOPPED'; position = '0:01:00';
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(played.slice(-2), tracks.map(row => row.uri));
  handlers.get('ios-gateway-revoked')({});
  poll();
  assert.equal(api.direct.avPlayers.owners.has(id), false);
  await NetworkMusicController.prototype.playFiles.call(controller, [{ name: 'Song.flac', androidUri: local }]);
  const localURI = currentURI;
  await answerIOSGateway({ route: 'player', method: 'POST', requestId: 'insert', playerId: 'uuid:host',
    body: { playerId: id, action: 'insert', tracks: [tracks[0]] } }, api, bridge, () => true);
  handlers.get('ios-gateway-revoked')({});
  const starts = played.length;
  playing = 'STOPPED'; position = '0:01:00';
  poll();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(played.length, starts);
  assert.deepEqual((await api.networkMusicGetPlayerState({ playerId: id })).queue.map(entry => entry.uri), [localURI]);
});

test('iOS manual descriptors survive initialization without a discovery permission prompt', async () => {
  const { win, bridge, requests } = environment();
  const address = '192.168.1.9', location = 'http://' + address + '/device.xml';
  const type = 'urn:schemas-upnp-org:service:AVTransport:1';
  const description = '<root><device><UDN>uuid:player</UDN><friendlyName>Speaker</friendlyName><serviceList><service>' +
    '<serviceType>' + type + '</serviceType><controlURL>/av</controlURL></service></serviceList></device></root>';
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    if (name === 'upnp.http') return { status: 200, connectionAddress: address, text: description };
    return {};
  };
  let config = {};
  const api = new IOSNetworkMusicTransport({ windowRef: win, bridge, loadConfig: async () => config,
    saveConfig: async update => { Object.assign(config, update); return true; } });
  try {
    await api.networkMusicDiscover(false);
    assert.equal(requests.some(row => row.name === 'upnp.search'), false);
    const registered = await api.networkMusicConfigure({ manualDevice: { action: 'add', url: location } });
    assert.equal(registered.players[0].name, 'Speaker');
    assert.equal(registered.manualDevices.length, 1);
    assert.equal(config.networkMusicManualDevices[0].url, location);
    const removed = await api.networkMusicConfigure({ manualDevice: { action: 'remove', id: registered.manualDevices[0].id } });
    assert.deepEqual(removed.manualDevices, []);
    assert.equal(removed.players[0].available, false);
  } finally { api.dispose(); }
});

test('the iOS gateway proxies a UPnP library for a paired browser and rejects a grant if the library moves', async t => {
  const { win, bridge } = environment();
  const address = '192.168.1.9', serverId = 'uuid:library', hostId = 'uuid:phone';
  const endpoint = { deviceId: serverId, type: CONTENT, control: 'http://' + address + '/content' };
  const device = { id: serverId, available: true, address, services: new Map([[CONTENT.replace(/:1$/, ''), endpoint]]) };
  const song = { id: 'track1', title: 'Song', uri: 'http://' + address + '/song.flac',
    artwork: 'http://' + address + '/cover.jpg', protocolInfo: 'http-get:*:audio/flac:*' };
  const proxy = 'http://127.0.0.1:18765/', publicUrl = 'http://phone.local:47300/pwa/v1/';
  const grants = [];
  let moveOnRegistration = false;
  bridge.request = async (name, args) => {
    if (name === 'remote.gatewayStatus') return { libraries: true, libraryId: hostId };
    if (name === 'upnp.http') {
      assert.equal(args.url, endpoint.control);
      assert.equal(args.address, address);
      return { status: 200, text: soapEnvelope(endpoint, 'BrowseResponse', {
        Result: didl([didlItem(song)]), TotalMatches: 1, NumberReturned: 1, UpdateID: 1
      }) };
    }
    if (name === 'gateway.registerLibraryMedia') {
      assert.equal(args.serverId, serverId);
      assert.equal(args.address, address);
      assert.equal(args.url, args.artwork ? song.artwork : song.uri);
      if (moveOnRegistration && !args.artwork) device.address = '192.168.1.10';
      return { playbackUrl: proxy + (args.artwork ? 'cover' : 'song') };
    }
    if (name === 'share.issueArtwork') return { artwork: publicUrl + 'artwork/cover' };
    if (name === 'share.issueGrant') { grants.push(args); return { uri: publicUrl + 'media/song' }; }
    return {};
  };
  const api = new IOSNetworkMusicTransport({ windowRef: win, bridge, loadConfig: async () => ({}) });
  t.after(() => api.dispose());
  await api.networkMusicDiscover(false);
  api.direct.discovery.devices.set(serverId, device);
  const request = (route, body) => answerIOSGateway({ route, requestId: route, playerId: hostId, body: { serverId, ...body } },
    api, bridge, () => true);
  const { items: [item] } = await request('browse', {});
  assert.equal(item.title, song.title);
  assert.equal(item.artwork, publicUrl + 'artwork/cover');
  const selection = { trackId: item.trackId, audience: 'browser' };
  const track = await request('resolve', selection);
  assert.equal(track.resources[0].uri, publicUrl + 'media/song');
  assert.doesNotMatch(JSON.stringify([item, track]), /192\.168|127\.0\.0\.1/);
  assert.deepEqual(grants, [{ requestId: 'resolve', serverId, uri: proxy + 'song', artwork: proxy + 'cover',
    audience: 'browser', mime: 'audio/flac' }]);
  moveOnRegistration = true;
  await assert.rejects(request('resolve', selection), { code: 'forbidden' });
  assert.equal(grants.length, 1);
});

test('the iOS folder settings publish the URL only after listener readiness and clear it on failure', async t => {
  const { win, bridge, handlers } = environment();
  const api = new IOSNetworkMusicTransport({ windowRef: win, bridge, loadConfig: async () => ({}) });
  t.after(() => api.dispose());
  const shared = getIOSSharedLibrary(win, bridge), options = { enabled: true, folderIds: ['music'] };
  shared.sharingFolders = async () => [{ id: 'music', name: 'Music' }];
  let ready, failed;
  bridge.request = name => {
    if (name === 'remote.gatewayStatus') return Promise.resolve({ libraries: false, players: false });
    assert.equal(name, 'share.start');
    return new Promise((resolve, reject) => { ready = resolve; failed = reject; });
  };
  const blocked = shared.setSharing(options);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(shared.sharing.enabled, false);
  failed(new Error('port unavailable'));
  await assert.rejects(blocked, /port unavailable/);
  assert.equal(shared.sharing.enabled, false);
  const accepted = shared.setSharing(options);
  await new Promise(resolve => setImmediate(resolve));
  const baseUrl = 'http://192.168.1.8:47301';
  ready({ ...options, baseUrl, id: 'library', updateId: 1 });
  assert.equal((await accepted).sharing.enabled, true);
  assert.equal(shared.shareBaseUrl, baseUrl);
  handlers.get('ios-share-unavailable')({ ...options, enabled: false, baseUrl: '', id: 'library', updateId: 2 });
  assert.equal(shared.sharing.enabled, false);
  assert.equal(shared.shareBaseUrl, '');
});

test('saving a newly enabled iOS gateway finds devices for the first paired refresh', async t => {
  const { win, bridge, requests } = environment(), id = 'uuid:speaker', address = '192.168.1.9';
  const location = 'http://' + address + '/device.xml';
  let saved = { libraries: false, players: false }, failSave = false;
  const api = new IOSNetworkMusicTransport({ windowRef: win, bridge, loadConfig: async () => ({}) });
  t.after(() => api.dispose());
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    if (name === 'remote.gatewayStatus') return { ...saved, libraryId: 'uuid:local' };
    if (name === 'remote.setGateway') {
      if (failSave) throw new Error('save failed');
      const discoveryAdded = Object.keys(saved).some(key => args[key] && !saved[key]);
      saved = { ...args };
      return { ...saved, discoveryAdded };
    }
    if (name === 'upnp.search' && args.enabled !== false) {
      assert.ok(saved.libraries || saved.players);
      await api.direct.receiveDevice({ usn: id, address, location, maxAge: 180 });
    }
    if (name === 'upnp.http') return { status: 200, connectionAddress: address,
      text: '<root><device><UDN>' + id + '</UDN><serviceList><service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/av</controlURL></service></serviceList></device></root>' };
    return {};
  };
  const searches = () => requests.filter(row => row.name === 'upnp.search' && row.args.enabled !== false).length;
  const configure = (players, libraries = false) => api.networkMusicConfigure({ gatewayPermissions: { players, libraries } });
  const refresh = () => answerIOSGateway({ route: 'info', requestId: 'refresh', playerId: 'uuid:host', body: {} }, api, bridge, () => true);
  assert.deepEqual((await refresh()).players, []);
  assert.equal(searches(), 0);
  failSave = true;
  await assert.rejects(configure(true), /save failed/);
  assert.equal(searches(), 0);
  failSave = false;
  await configure(true);
  assert.deepEqual((await refresh()).players.map(player => player.id), [id]);
  assert.equal(searches(), 1);
  await configure(true);
  await configure(false);
  assert.equal(searches(), 1);
  assert.equal(api.direct.searching, false);
  assert.deepEqual((await refresh()).players, []);
  await configure(false, true);
  assert.equal(searches(), 2);
  assert.equal(win.localStorage.getItem('effetune.ios.upnp.discovery'), undefined);
});

test('iOS restores approved discovery, enabled UPnP output and gateway separately, and ignores its own library', async t => {
  for (const mode of ['fresh', 'approved', 'denied', 'output', 'gateway', 'disabledOutput']) {
    const { win, bridge, requests } = environment();
    const storage = win.localStorage;
    if (mode === 'output' || mode === 'disabledOutput') storage.setItem('effetune.ios.networkOutput.v1',
      JSON.stringify({ enabled: mode === 'output', targets: [{ type: 'upnp', enabled: true, id: 'uuid:speaker' }] }));
    const id = 'uuid:own-library', address = '192.168.1.2', location = 'http://' + address + '/description.xml';
    bridge.request = async (name, args) => {
      requests.push({ name, args });
      if (name === 'remote.gatewayStatus') return { libraryId: id, players: mode === 'gateway' };
      if (name === 'upnp.search' && mode === 'denied') throw Object.assign(new Error('Permission required'), { code: 'permission-required' });
      if (name === 'upnp.http') return { status: 200, connectionAddress: address,
        text: '<root><device><UDN>' + id + '</UDN><serviceList><service><serviceType>urn:schemas-upnp-org:service:ContentDirectory:1</serviceType><controlURL>/cd</controlURL></service></serviceList></device></root>' };
      return {};
    };
    const open = () => new IOSNetworkMusicTransport({ windowRef: win, bridge, storage, loadConfig: async () => ({}) });
    if (mode === 'approved' || mode === 'denied') {
      const previous = open();
      try { await previous.networkMusicDiscover(true); } finally { previous.dispose(); }
      requests.length = 0;
    }
    const api = open();
    t.after(() => api.dispose());
    assert.deepEqual(await api.direct.readDevice(location, {}, () => true), []);
    await api.networkMusicDiscover(false);
    assert.equal(requests.some(row => row.name === 'upnp.search'), ['approved', 'output', 'gateway'].includes(mode), mode);
    await api.direct.receiveDevice({ usn: id + '::upnp:rootdevice', nt: 'upnp:rootdevice', address, location });
    assert.equal(api.direct.discovery.devices.has(id), false);
    assert.equal((await api.networkMusicGetState()).libraries.some(row => row.id === id), false);
  }
});

test('a discovered OpenHome player negotiates effect editing only against its current matching descriptor', async t => {
  const { win, bridge, handlers, requests } = environment(), id = 'uuid:player', descriptorId = 'uuid:effects';
  const address = '192.168.1.9', origin = 'https://speaker.local:47300';
  const playerLocation = 'http://' + address + ':9000/device.xml', location = origin + '/.well-known/effetune/remote-control.xml';
  const service = (type, path) => '<service><serviceType>' + type + '</serviceType><controlURL>' + path + '</controlURL></service>';
  const xml = (udn, services, fields = '') => '<root><device><UDN>' + udn + '</UDN>' + fields + '<serviceList>' + services + '</serviceList></device></root>';
  let granted = false;
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    if (name === 'remote.gatewayStatus') return { libraryId: 'uuid:own' };
    if (name === 'upnp.http') return { status: 200, connectionAddress: address, text: args.url === playerLocation
      ? xml(id, service('urn:av-openhome-org:service:Playlist:1', '/playlist'))
      : xml(descriptorId, service('urn:effetune-org:service:RemoteControl:1', '/.well-known/effetune/pair'), '<effetune:playerId>' + id + '</effetune:playerId>') };
    if (name === 'remoteClient.getConnection') return { registered: granted && !!args.origin, requestAvailable: !!args.origin };
    if (name === 'remoteClient.requestConnection') return { started: true };
    if (name === 'remoteClient.cancel') return { cancelled: true };
    if (name === 'remoteClient.connect') return { ok: granted, connectionId: 'ios-effects-session' };
    if (name === 'remoteClient.send') return { sent: true };
    return { ok: true };
  };
  const api = new IOSNetworkMusicTransport({ windowRef: win, bridge, loadConfig: async () => ({}) });
  t.after(() => api.dispose());
  const client = api.remoteClient;
  await api.direct.readDevice(playerLocation, {}, () => true);
  assert.equal((await client.getConnection(id)).requestAvailable, false);
  await api.direct.receiveDevice({ usn: descriptorId, address, location, maxAge: 180 });
  assert.ok(requests.some(r => r.name === 'upnp.http' && r.args.url === location && r.args.address === address));
  assert.deepEqual(await client.getConnection(id), { registered: false, requestAvailable: true });
  assert.equal(client.canManageConnection(id), false);
  assert.equal(client.canManageConnection('paired-PWA'), true);
  const synced = requests.filter(row => row.name === 'remoteClient.targets').at(-1).args.targets;
  assert.deepEqual(synced, [{ playerId: id, descriptorId, address, origin }]);
  assert.equal(requests.some(r => r.name === 'remoteClient.requestConnection'), false);
  for (const status of ['denied', 'cancelled', 'approved']) {
    const req = 'test-' + status, result = client.requestConnection(id, req);
    await new Promise(resolve => setImmediate(resolve));
    const sent = requests.filter(row => row.name === 'remoteClient.requestConnection').at(-1).args;
    assert.deepEqual([sent.playerId, sent.origin, sent.descriptorId, sent.address, sent.requestId], [id, origin, descriptorId, address, req]);
    granted = status === 'approved';
    if (status === 'cancelled') await client.cancelConnectionRequest(req);
    else handlers.get('remote-client-event')({ type: 'pairResult', requestId: req, status, ok: granted });
    assert.deepEqual(await result, { ok: granted, status });
  }
  const { connectionId } = await client.connect(id);
  assert.equal(await client.send(connectionId, '{"op":"get"}'), true);
  const received = [];
  const off = client.onEvent(event => received.push(event));
  handlers.get('remote-client-event')({ connectionId, type: 'message', data: '{"op":"state"}' });
  assert.equal(received[0].connectionId, connectionId);
  await client.disconnect(connectionId); off();
  await api.direct.receiveDevice({ usn: descriptorId, nts: 'ssdp:byebye', address });
  assert.equal((await client.getConnection(id)).requestAvailable, false);
  assert.deepEqual(requests.filter(r => r.name === 'remoteClient.targets').at(-1).args.targets, []);
});

test('iOS Live Audio Send controls the selected AVTransport and only publishes its authorized stream', async () => {
  const { win, bridge, requests } = environment();
  const id = 'uuid:speaker', endpoint = { type: 'urn:schemas-upnp-org:service:AVTransport:1' };
  const uri = 'http://192.168.1.6/live/' + 'a'.repeat(32);
  const calls = [];
  const direct = { discovery: { devices: new Map([[id, { id, available: true, address: '192.168.1.8',
    name: 'Speaker', services: new Map([['urn:schemas-upnp-org:service:AVTransport', endpoint]]) }]]) },
    onNetworkMusicState() { return () => {}; }, async invoke(_endpoint, action, args) { calls.push({ action, args }); } };
  win.uiManager = { networkMusic: { api: { direct }, async discover() {} } };
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    return name === 'stream.castDevices' ? [] : name === 'stream.open' ? uri : {};
  };
  const api = new IOSNetworkOutput(bridge, win);
  try {
    await api.setConfiguration({ enabled: true });
    await api.setTargetEnabled(id, true);
    assert.equal(requests.some(row => row.name === 'stream.open'), false);
    await api.updateRoute({ active: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.map(row => row.action), ['SetAVTransportURI', 'Play']);
    assert.equal(calls[0].args.CurrentURI, uri);
    assert.match(calls[0].args.CurrentURIMetaData, /audio\/flac/);
    assert.match(calls[0].args.CurrentURIMetaData, /live-pcm-v1/);
    await api.updateRoute({ active: false });
    assert.ok(requests.some(row => row.name === 'stream.close' && row.args.id === id));
  } finally { api.dispose(); }
});

test('a replacement iOS FLAC listener receives a fresh stream from the renderer PCM port', async t => {
  // Run the browser encoder with its published worker entry point on Node.
  const workerKey = Symbol.for('@mediabunny/flac-encoder:workerUrl');
  const workerGlobals = [workerKey, 'Worker'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  t.after(() => {
    for (const [key, descriptor] of workerGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  globalThis.Worker = Worker;
  globalThis[workerKey] = new URL('mediabunny-flac-encoder.worker.js', import.meta.resolve('@mediabunny/flac-encoder'));

  const { win, bridge, handlers } = environment();
  const id = 'uuid:speaker', address = '192.168.1.8', writes = new EventEmitter(), connections = [];
  const device = { id, address, available: true, services: new Map([['urn:schemas-upnp-org:service:AVTransport', {}]]) };
  win.uiManager = { networkMusic: { async discover() {}, api: { direct: { discovery: { devices: new Map([[id, device]]) },
    onNetworkMusicState: () => () => {}, invoke: async () => ({}) } } } };
  let port, generation;
  win.location = new URL('http://127.0.0.1');
  win.postMessage = (_message, _origin, ports) => { [port] = ports; };
  bridge.request = async (name, args) => {
    if (name === 'stream.castDevices') return [];
    if (name === 'stream.open') { generation = args.generation; return 'http://' + address + '/live'; }
    if (name === 'stream.flac') {
      connections.push(args.connection);
      writes.emit(args.connection, Buffer.from(args.data, 'base64'));
    }
    return {};
  };
  const api = new IOSNetworkOutput(bridge, win);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), 10000);
  t.after(() => { clearTimeout(timer); api.dispose(); port?.close(); });
  await api.setConfiguration({ enabled: true });
  await api.setTargetEnabled(id, true);
  await api.updateRoute({ active: true });
  await api.rendererReady();
  handlers.get('ios-stream-state')({ id, generation, state: 'playing' });
  const codec = t.mock.method(api, 'changeEncoder');
  const notify = async (connection, open) => {
    handlers.get('ios-stream-flac')({ id, generation, connection, open });
    await codec.mock.calls.at(-1).result;
  };
  const pcm = Int16Array.from({ length: 4096 }, (_, i) => i % 2 ? -i : i);
  let sourceFrame = 0, firstClosed;
  for (const connection of ['first', 'replacement']) {
    await notify(connection, true);
    const firstBytes = once(writes, connection, { signal: deadline.signal });
    for (let block = 0; block < 8; block++) {
      const ack = once(port, 'message', { signal: deadline.signal });
      port.postMessage({ type: 'pcm', data: pcm.buffer, sourceEpoch: 1, sourceFrame });
      assert.deepEqual((await ack)[0], { type: 'pcm-ack', sourceEpoch: 1, sourceFrame });
      sourceFrame += pcm.length / 2;
    }
    const [bytes] = await firstBytes;
    assert.equal(bytes.toString('ascii', 0, 4), 'fLaC');
    assert.equal(bytes.readUIntBE(5, 3), 34);
    assert.equal(bytes.readUInt16BE(42) & 0xfffc, 0xfff8);
    await notify(connection, false);
    if (connection === 'first') firstClosed = connections.length;
  }
  assert.ok(connections.slice(firstClosed).every(connection => connection === 'replacement'));
});

test('iOS aligns independent targets, preserves trims without reconnecting and invalidates obsolete timings', async () => {
  const { win, bridge, handlers, requests } = environment();
  const ids = ['uuid:fast', 'uuid:slow'];
  const devices = ids.map((id, i) => [id, { id, name: id, address: '192.168.1.' + (8 + i), available: true,
    services: new Map([['urn:schemas-upnp-org:service:AVTransport', {}], ['urn:schemas-upnp-org:service:ConnectionManager', { i }]]) }]);
  const direct = { discovery: { devices: new Map(devices) }, onNetworkMusicState() { return () => {}; },
    async invoke(endpoint, action) { return action === 'GetProtocolInfo' ? { Sink: 'http-get:*:' + ['audio/x-flac', 'audio/wav'][endpoint.i] + ':*' } : {}; } };
  win.uiManager = { networkMusic: { api: { direct }, async discover() {} } };
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    return name === 'stream.castDevices' ? [] : name === 'stream.open' ? 'http://192.168.1.5/live/' + 'a'.repeat(32) : {};
  };
  const api = new IOSNetworkOutput(bridge, win);
  try {
    await api.setConfiguration({ enabled: true, targets: ids.map(id => ({ id, type: 'upnp', enabled: true, trimMs: 0 })) });
    const route = { active: true, revision: 1, frameTimeMs: performance.now(), contextFrame: 0, localReachable: true,
      physicalOutputMs: 12, softwareOutputMs: 4, dspMs: 4, clockUncertaintyMs: 1 };
    await api.updateRoute(route);
    await new Promise(resolve => setImmediate(resolve));
    const open = requests.filter(row => row.name === 'stream.open').map(row => row.args);
    assert.deepEqual(open.map(row => row.mime), ['audio/x-flac', 'audio/wav']);
    for (const { id, generation } of open) {
      handlers.get('ios-stream-state')({ id, generation, state: 'playing', pcm: true });
      handlers.get('ios-stream-latency')({ id, generation, revision: 1, latencyMs: id === ids[0] ? 20 : 120 });
    }
    assert.equal(api.status().localDelayMs, 100);
    const block = new Int16Array(4096);
    block.fill(1000);
    const packet = { data: block.buffer, contextFrame: 0, contextFrameStep: 1, contextSampleRate: 44100, routeRevision: 1 };
    await api.sendPacket(packet);
    await api.sendPacket(packet);
    const wire = requests.filter(row => row.name === 'stream.packet').at(-1).args;
    assert.equal(wire.revision, 1);
    const sample = id => Buffer.from(wire.packets.find(record => record.id === id).pcm, 'base64').readInt16LE(0);
    assert.equal(sample(ids[0]), 0);
    assert.equal(sample(ids[1]), 1000);
    assert.equal(api.status().networkTiming.measured, true);
    await api.setConfiguration({ targets: api.configuration.targets.map(row => ({ ...row, trimMs: row.id === ids[1] ? 25 : 0 })) });
    assert.equal(requests.filter(row => row.name === 'stream.open').length, 2);
    assert.equal(api.sessions.get(ids[1]).delay.frames, Math.round(25 * 44.1));
    await api.updateRoute({ ...route, revision: 2, frameTimeMs: performance.now() });
    handlers.get('ios-stream-latency')({ id: ids[0], generation: open[0].generation, revision: 1, latencyMs: 7000 });
    assert.equal(api.status().networkTiming.measured, false);
    assert.equal(api.status().syncDelayMs, 2000);
  } finally { api.dispose(); }
});

test('a direct iOS player resolves local catalog selections through the shared ContentDirectory origin', async () => {
  const { win, bridge } = environment();
  const catalog = { getTrack: async uid => ({ trackUid: uid }) };
  win.uiManager = { ensureLibraryManager: async () => ({ client: catalog }) };
  const api = new IOSNetworkMusicTransport({ windowRef: win, bridge, loadConfig: async () => ({}) });
  try {
    const shared = getIOSSharedLibrary(win, bridge);
    shared.shareBaseUrl = 'http://192.168.1.6:47301';
    shared.loadShareStatus = async () => {};
    shared.sharedSource = async uid => ({ fileIdentity: 'content://effetune-ios/tree/' + uid });
    shared.sharedTrack = async (record, address, source) => {
      assert.equal(source.fileIdentity, 'content://effetune-ios/tree/music');
      return { id: record.trackUid, uri: address + '/media/token', title: 'Music' };
    };
    const track = await api.direct.resolveTrack({ serverId: 'local', trackId: 'music' });
    assert.equal(track.uri, 'http://192.168.1.6:47301/media/token');
    assert.match(track.metadata, /DIDL-Lite/);
    shared.shareBaseUrl = null;
    await assert.rejects(api.direct.resolveTrack({ serverId: 'local', trackId: 'music' }), { code: 'sharingRequired' });
  } finally { api.dispose(); }
});

test('iOS live classification enriches a matching AV action before the following Play reaches the shared player', async () => {
  const { win, bridge, handlers, requests } = environment();
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    return { liveSessionId: 'granted', playbackUrl: 'http://127.0.0.1:18765/upnp-media?live=1' };
  };
  const api = createIOSOpenHome(bridge, win);
  const actions = [];
  const detach = api.onAction(action => actions.push(action));
  const uri = 'http://192.168.1.8/live/' + 'a'.repeat(32);
  const metadata = didl([didlItem({ id: 'live', streamKind: 'live-pcm-v1', uri })]);
  handlers.get('openhome-action')({ requestId: 'one', service: 'AVTransport', action: 'SetAVTransportURI', args: { uri, metadata } });
  handlers.get('openhome-action')({ requestId: 'two', service: 'AVTransport', action: 'Play', args: {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(actions.map(row => row.requestId), ['one', 'two']);
  assert.equal(actions[0].args.liveSessionId, 'granted');
  assert.deepEqual(requests, [{ name: 'openhome.prepareLive', args: { requestId: 'one' } }]);
  detach();
});

test('OpenHome and AV receiver actions attach each song’s own signed image without delaying playback on missing art', async () => {
  const { win, bridge, handlers } = environment(), actions = [];
  const cover = 'http://192.168.1.5/cover.jpg', uri = 'http://192.168.1.5/song.flac';
  bridge.request = async (name, args) => {
    assert.equal(name, 'openhome.prepareArtwork');
    assert.equal(args.url, cover);
    return { playbackUrl: '/upnp-media?artwork=1&signature=' + args.requestId };
  };
  const detach = createIOSOpenHome(bridge, win).onAction(action => actions.push(action));
  for (const [service, action, artwork] of [['Playlist', 'Insert', cover], ['AVTransport', 'SetAVTransportURI', cover], ['Playlist', 'Insert', '']]) {
    const metadata = didl([didlItem({ id: 'song', uri, artwork })]);
    handlers.get('openhome-action')({ requestId: service, service, action, args: { uri, metadata, playbackUrl: '/upnp-media?s=audio' } });
  }
  await new Promise(resolve => setImmediate(resolve));
  detach();
  assert.deepEqual(actions.map(r => r.args.artworkUrl), ['/upnp-media?artwork=1&signature=Playlist', '/upnp-media?artwork=1&signature=AVTransport', undefined]);
});

test('iOS keeps a playing Cast session during resync, confirms the joint plan, and recovers a sustained stall', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, bridge, handlers, requests } = environment();
  const cast = { id: 'cast:one', address: '192.168.1.8', name: 'One' };
  const peer = { id: 'uuid:two', name: 'Two', address: '192.168.1.9', available: true,
    services: new Map([['urn:schemas-upnp-org:service:AVTransport', {}]]) };
  win.uiManager = { networkMusic: { async discover() {}, api: { direct: { discovery: { devices: new Map([[peer.id, peer]]) },
    onNetworkMusicState() { return () => {}; }, async invoke() {} } } } };
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    return name === 'stream.castDevices' ? [cast] : 'http://192.168.1.5/live/test';
  };
  const api = new IOSNetworkOutput(bridge, win);
  t.after(() => api.dispose());
  await api.setConfiguration({ enabled: true, targets: [{ id: cast.id, type: 'cast', enabled: true }, { id: peer.id, type: 'upnp', enabled: true }] });
  await api.updateRoute({ active: true, revision: 1, frameTimeMs: performance.now(), physicalOutputMs: 0, softwareOutputMs: 0, dspMs: 0 });
  const send = (id, ms) => handlers.get('ios-stream-latency')({ id, generation: api.sessions.get(id).generation, revision: 1, latencyMs: ms });
  for (const { id, generation } of requests.filter(r => r.name === 'stream.open').map(r => r.args)) {
    handlers.get('ios-stream-state')({ id, generation, state: 'playing', pcm: true });
  }
  send(peer.id, 150);
  for (let i = 0; i < 41; ++i) send(cast.id, 500);
  assert.equal(api.status().syncing, false);
  assert.equal(api.status().localDelayMs, 500);
  const before = api.status().syncRevision;
  const revisions = [];
  const detach = api.onStatus(status => revisions.push(status.syncRevision));
  assert.equal((await api.resync()).syncRevision, before + 1);
  assert.equal((await api.resync()).syncRevision, before + 1);
  for (let i = 0; i < 21; ++i) send(cast.id, 500);
  send(peer.id, 150);
  assert.equal(api.status().resyncing, false);
  assert.equal(api.status().syncRevision, before + 1);
  assert.deepEqual([...new Set(revisions)], [before + 1]);
  detach();
  assert.equal((await api.resync()).resyncing, true);
  assert.equal(api.status().syncing, true);
  for (let i = 0; i < 41; ++i) send(cast.id, 700);
  assert.equal(api.status().localDelayMs, 500);
  send(peer.id, 160);
  assert.equal(api.status().resyncing, false);
  assert.equal(api.status().localDelayMs, 700);
  await api.resync();
  for (let i = 0; i < 41; ++i) send(cast.id, 600);
  t.mock.timers.tick(30000);
  assert.equal(api.status().resyncing, false);
  assert.equal(api.status().localDelayMs, 600);
  for (let i = 0; i < 7; ++i) send(cast.id, 12000);
  assert.equal(requests.filter(r => r.name === 'stream.close').length, 0);
  send(cast.id, 12000);
  assert.equal(requests.filter(r => r.name === 'stream.close').length, 1);
  t.mock.timers.tick(1);
  assert.equal(requests.filter(r => r.name === 'stream.open' && r.args.id === cast.id).length, 2);
  assert.equal(requests.filter(r => r.name === 'stream.open' && r.args.id === peer.id).length, 1);
});

test('iOS retries a transient setup error after 30 seconds, cancels on deselection and blocks unknown formats', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, bridge, requests } = environment();
  const ids = ['uuid:retry', 'uuid:removed', 'uuid:format'];
  const devices = ids.map((id, i) => [id, { id, name: id, address: '192.168.1.' + (10 + i), available: true,
    services: new Map([['urn:schemas-upnp-org:service:AVTransport', { id }], ['urn:schemas-upnp-org:service:ConnectionManager', { id }]]) }]);
  let offline = true;
  const direct = { discovery: { devices: new Map(devices) }, onNetworkMusicState() { return () => {}; },
    async invoke(endpoint, action) {
      if (action === 'GetProtocolInfo') return { Sink: endpoint.id === ids[2] ? 'http-get:*:image/png:*' : 'http-get:*:audio/wav:*' };
      if (offline) throw new Error('Temporary network failure');
      return {};
    } };
  win.uiManager = { networkMusic: { api: { direct }, async discover() {} } };
  bridge.request = async (name, args) => { requests.push({ name, args }); return name === 'stream.castDevices' ? [] : 'http://192.168.1.4/live/test'; };
  const api = new IOSNetworkOutput(bridge, win);
  t.after(() => api.dispose());
  await api.setConfiguration({ enabled: true, targets: ids.map(id => ({ id, enabled: true, type: 'upnp' })) });
  await api.updateRoute({ active: true, revision: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(api.sessions.get(ids[2]).note, 'format');
  assert.equal(api.sessions.get(ids[0]).state, 'unreachable');
  const old = api.sessions.get(ids[0]).generation;
  const opens = id => requests.filter(r => r.name === 'stream.open' && r.args.id === id).length;
  await api.setTargetEnabled(ids[1], false);
  offline = false;
  t.mock.timers.tick(29999);
  assert.equal(opens(ids[0]), 1);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens(ids[0]), 2);
  assert.notEqual(api.sessions.get(ids[0]).generation, old);
  assert.equal(opens(ids[1]), 1);
  assert.equal(opens(ids[2]), 0);
  // Play succeeded, but the receiver never fetched the stream.
  t.mock.timers.tick(30000);
  assert.equal(api.sessions.get(ids[0]).state, 'unreachable');
  assert.equal(api.status().syncing, false);
  t.mock.timers.tick(30000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opens(ids[0]), 3);
});

test('iOS retries a Cast receiver that never fetches the opened stream', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { win, bridge, requests } = environment();
  const cast = { id: 'cast:one', address: '192.168.1.8', name: 'One' };
  bridge.request = async (name, args) => {
    requests.push({ name, args });
    return name === 'stream.castDevices' ? [cast] : 'http://192.168.1.5/live/test';
  };
  const api = new IOSNetworkOutput(bridge, win);
  t.after(() => api.dispose());
  await api.setConfiguration({ enabled: true, targets: [{ id: cast.id, type: 'cast', enabled: true }] });
  await api.updateRoute({ active: true, revision: 1 });
  t.mock.timers.tick(29999);
  assert.equal(api.sessions.get(cast.id).state, 'connecting');
  t.mock.timers.tick(1);
  assert.equal(api.sessions.get(cast.id).state, 'unreachable');
  assert.equal(api.status().syncing, false);
  t.mock.timers.tick(30000);
  assert.equal(requests.filter(r => r.name === 'stream.open').length, 2);
});

test('the first Cast selection replaces a target restored at startup', async t => {
  const { win, bridge } = environment();
  const targets = ['a', 'b'].map(id => ({ id: 'cast:' + id, name: id, type: 'cast', enabled: id === 'a' }));
  win.localStorage.setItem('effetune.ios.networkOutput.v1', JSON.stringify({ enabled: false, targets }));
  bridge.request = async () => targets;
  const api = new IOSNetworkOutput(bridge, win);
  t.after(() => api.dispose());
  await api.setTargetEnabled('cast:b', true);
  assert.deepEqual(api.configuration.targets.filter(target => target.enabled).map(target => target.id), ['cast:b']);
});
