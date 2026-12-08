import { getIOSBridge } from './bridge.js';
import { bytesToBase64 } from '../android/bridge.js';
import { RemoteControlDialog } from '../remote/remote-control-dialog.js';
import { createIOSRemoteEffects } from './remote-effects.js';
import { createAndroidMusicService } from '../android/remote-music-service.js';
import { parsePlayerGrant, validateCatalogItem, validatePlayerTrack } from '../network-music/pwa-host-protocol.js';
import { didl, didlItem } from '../network-music/upnp/protocol.js';
import { SORT_CAPS, VIEWS } from '../network-music/upnp/content.js';
import { createPwaPlaybackTrack } from '../network-music/pwa-playback-provider.js';
import { registerPairingDialogs } from '../android/remote.js';

const actions = new Map(Object.entries({
    play: ['Play'], pause: ['Pause'], stop: ['Stop'], next: ['Next'], previous: ['Previous'],
    seek: ['SeekSecondAbsolute', 'seconds', 'seconds'], seekId: ['SeekId', 'id', 'id'],
    delete: ['DeleteId', 'id', 'id'], clear: ['DeleteAll'], repeat: ['SetRepeat', 'repeat', 'value'],
    shuffle: ['SetShuffle', 'shuffle', 'value'], volume: ['SetVolume', 'volume', 'value'], mute: ['SetMute', 'mute', 'value']
}));

function localAction(method, input) {
    if (method === 'GET') return { service: 'Playlist', action: 'Snapshot', args: {} };
    const mapping = actions.get(input.action);
    if (method !== 'POST' || !mapping) throw new Error('Unsupported playback request');
    const [action, arg, field] = mapping;
    const value = input[field];
    if (['repeat', 'shuffle', 'mute'].includes(arg)) {
        if (typeof value !== 'boolean') throw new Error('Invalid switch value');
    } else if (arg && (!Number.isSafeInteger(value) || value < 0 || value > (arg === 'volume' ? 100 : 0xffffffff))) {
        throw new Error('Invalid playback value');
    }
    return { service: ['volume', 'mute'].includes(arg) ? 'Volume' : 'Playlist', action, args: arg ? { [arg]: value } : {} };
}

function catalogAction(input, items) {
    if (!['replace', 'insert'].includes(input.action) || !Array.isArray(items) || !items.length || items.length > 4096 ||
        !Number.isSafeInteger(input.startIndex ?? 0) || (input.startIndex ?? 0) < 0 || (input.startIndex ?? 0) >= items.length ||
        !['afterCurrent', 'end'].includes(input.position ?? 'end')) throw new Error('Invalid queue selection');
    const operationKind = input.action === 'replace' ? 'play' : input.position === 'afterCurrent' ? 'playNext' : 'queue';
    return { service: 'Catalog', action: 'PlayItems', args: { items, startIndex: input.startIndex ?? 0, operationKind,
        ...(input.afterId !== undefined && { afterId: input.afterId }) } };
}

function publicState(adapter, playerId) {
    const state = adapter.getSnapshot();
    const cleanText = value => typeof value === 'string' ? value.slice(0, 256) : '';
    // Expose playback metadata, keeping document capabilities, paths and provider URLs on the device.
    const queue = adapter.queue.map(({ id, meta }) => ({ id, title: cleanText(meta?.title),
        artist: cleanText(meta?.artist), album: cleanText(meta?.album), duration: Number(meta?.duration) || 0 }));
    const capabilities = Object.fromEntries(Array.from(actions.keys(), key => [key, true]));
    capabilities.seek = (state.canSeekCurrent ?? state.avTransport.seekable) === true;
    return { playerId, transportState: state.transportState, currentId: state.currentId,
        currentTrack: queue.find(row => row.id === state.currentId) ?? null, queue, total: queue.length, start: 0,
        numberReturned: queue.length, position: state.seconds, duration: state.duration, repeat: state.repeat, shuffle: state.shuffle,
        volume: state.volume.volume, volumeMax: 100, mute: state.volume.mute, capabilities,
        queueOwner: 'device', tracksMax: 4096, protocolInfo: 'http-get:*:*:*' };
}

async function sendReply(bridge, requestId, status, body) {
    const json = JSON.stringify(body);
    const bytes = new TextEncoder().encode(json);
    if (bytes.length < 640 * 1024) return bridge.request('remote.respond', { requestId, status, body: JSON.parse(json) });
    for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
        const part = bytes.subarray(offset, offset + 256 * 1024);
        await bridge.request('remote.respondPart', { requestId, status, total: bytes.length, offset, data: bytesToBase64(part) });
    }
}

function musicService(win, authorize, isCurrent) {
    const base = createAndroidMusicService(null, win, authorize);
    async function requireLibraries(ids) {
        if (!ids.length) return;
        const { libraries } = await base.getState();
        if (ids.some(id => !libraries.some(lib => lib.id === id && lib.available))) {
            throw Object.assign(new Error('Library unavailable'), { code: 'unavailable' });
        }
    }
    async function local(request, action) {
        await authorize();
        const player = win.uiManager.audioPlayer ?? await win.uiManager.createAudioPlayer([], false);
        const adapter = player.activateOpenHomePlaybackAdapter();
        const requestId = crypto.randomUUID();
        let ok = false;
        adapter.enqueueAction({ ...action, requestId, localControl: true, deadlineEpochMs: Date.now() + 110000 }, async response => {
            if (response.error?.phase === 'preflight') request.mutationStarted = false;
            if (!response.ok || !isCurrent()) return false;
            await action.args.authorizeCatalog?.();
            await authorize();
            ok = true;
            return true;
        }, isCurrent);
        await adapter.commandChain;
        if (!ok) throw Object.assign(new Error('Playback unavailable'), { code: 'unavailable' });
        return publicState(adapter, request.playerId);
    }
    return { ...base, getPlayerState: request => request.playerId === 'local'
        ? local(request, localAction('GET', {})) : base.getPlayerState(request),
    async playerCommand(request) {
        if (request.playerId !== 'local') return base.playerCommand(request);
        let action;
        if (['replace', 'insert'].includes(request.action)) {
            const ids = request.items.map(item => item.serverId).filter(id => id !== 'local');
            await requireLibraries(ids);
            action = catalogAction(request, request.items);
            if (ids.length) action.args.authorizeCatalog = () => requireLibraries(ids);
            const network = win.uiManager.networkMusic?.api;
            const scopedNetwork = { async networkMusicResolveTrack(selection) {
                await requireLibraries([selection.serverId]);
                return network.networkMusicResolveTrack(selection);
            } };
            action.args.createProvider = (item, track) => network && !network.direct?.discovery.devices.has(item.serverId)
                ? createPwaPlaybackTrack(scopedNetwork, { ...track, ...item }) : null;
        } else action = localAction('POST', request);
        await authorize();
        request.mutationStarted = true;
        return local(request, action);
    } };
}

export function createIOSRemoteApi(win, bridge = getIOSBridge(win), loadMusicProtocol) {
    const closePairing = win.document ? registerPairingDialogs(bridge, win) : null;
    const settings = {
        getStatus: () => bridge.request('remote.getStatus'),
        onStatus: listener => bridge.on('remote-status', listener),
        setEnabled: enabled => bridge.request('remote.configure', { enabled }),
        regenerateToken: () => bridge.request('remote.rotateToken'),
        async selectConnectionFile(kind) {
            try { return await bridge.request('remote.selectConnectionFile', { kind }); }
            catch (error) { if (error.name === 'AbortError') return null; throw error; }
        },
        setConnection: request => bridge.request('remote.setConnection', request),
        testConnection: () => bridge.request('remote.testConnection'),
        copyLink: async () => (await bridge.request('remote.copyLink')).copied === true,
        createLinkQr: async () => (await bridge.request('remote.linkQr')).url,
        join: link => bridge.request('remote.join', { link })
    };
    let dialog;
    const api = { settings, ...settings, openPanel: async () => {
        dialog ??= new RemoteControlDialog(win, settings);
        dialog.show();
    } };
    let last = Promise.resolve();
    const pending = new Map();
    const cancel = ({ requestId }) => {
        pending.get(requestId)?.cancelAction({ requestId });
        pending.delete(requestId);
    };
    const offCancel = bridge.on('ios-player-cancel', cancel);
    const offShare = bridge.on('ios-content-directory', async event => {
        try {
            const { getIOSSharedLibrary } = await import('./shared-library.js');
            const library = getIOSSharedLibrary(win, bridge);
            await library.loadShareStatus();
            await library.answerShare(event);
        } catch (error) {
            console.debug('iOS library request ended', error);
            await bridge.request('share.respond', { requestId: event.requestId, failed: true }).catch(() => {});
        }
    });
    const offRequest = bridge.on('ios-player-request', event => {
        const { requestId, body, playerId, method } = event;
        pending.set(requestId, null);
        last = last.then(async () => {
            if (!pending.has(requestId)) return;
            let changed = false;
            try {
                if (event.route === 'info' || (body.playerId && body.playerId !== playerId) || (body.serverId && body.serverId !== playerId)) {
                    await win.uiManager.initializeNetworkMusic();
                    const { answerIOSGateway } = await import('./pwa-gateway.js');
                    const reply = await answerIOSGateway(event, win.uiManager.networkMusic.api, bridge, () => pending.has(requestId));
                    if (pending.has(requestId)) await sendReply(bridge, requestId, 200, reply);
                    return;
                }
                if (event.route === 'browse' || event.route === 'resolve') {
                    await bridge.request('remote.authorize', { requestId });
                    const { getIOSSharedLibrary } = await import('./shared-library.js');
                    const page = await getIOSSharedLibrary(win, bridge).answer(event);
                    if (pending.has(requestId)) await sendReply(bridge, requestId, 200, page);
                    return;
                }
                await bridge.request('remote.authorize', { requestId });
                let action;
                if (method === 'POST' && Array.isArray(body.items)) {
                    if (body.items.length > 4096 || body.tracks !== undefined) throw new Error('Invalid queue selection');
                    const { getIOSSharedLibrary } = await import('./shared-library.js');
                    const sharing = getIOSSharedLibrary(win, bridge);
                    await sharing.loadShareStatus();
                    const items = [];
                    for (const item of body.items) {
                        if (!pending.has(requestId)) return;
                        validateCatalogItem(item);
                        const uid = sharing.trackUidForToken(item.trackId.split(':')[1]);
                        if (!uid) throw new Error('Unknown track');
                        await sharing.sharedSource(uid, 'identity');
                        items.push({ serverId: 'local', trackId: uid });
                    }
                    action = catalogAction(body, items);
                } else if (method === 'POST' && Array.isArray(body.tracks)) {
                    action = catalogAction(body, body.tracks);
                    const tracks = [];
                    for (const track of body.tracks) {
                        if (!pending.has(requestId)) return;
                        const { media } = await validatePlayerTrack(track, playerId, playerId, async url => {
                            const response = await bridge.request('upnp.http', { method: 'GET', url });
                            return parsePlayerGrant(response.status === 200, response.text);
                        });
                        const { playbackUrl } = await bridge.request('gateway.register', { url: media.href });
                        const safe = { id: String(tracks.length + 1), title: String(track.title || 'Track').slice(0, 256),
                            artist: String(track.artist || '').slice(0, 256), album: String(track.album || '').slice(0, 256),
                            resources: [{ uri: media.href, protocolInfo: String(track.resources[0].protocolInfo).slice(0, 256) }] };
                        tracks.push({ ...safe, uri: playbackUrl, metadata: didl([didlItem(safe)]) });
                    }
                    action = { ...action, action: 'PlayNetworkItems', args: { ...action.args, items: tracks } };
                } else action = localAction(method, body);
                const player = win.uiManager.audioPlayer ?? await win.uiManager.createAudioPlayer([], false);
                if (!pending.has(requestId)) return;
                const adapter = player.activateOpenHomePlaybackAdapter();
                pending.set(requestId, adapter);
                const deadlineEpochMs = Date.now() + 12000;
                let ok = false;
                adapter.enqueueAction({ ...action, requestId, localControl: true, deadlineEpochMs }, async response => {
                    if (!response.ok || !pending.has(requestId)) return false;
                    await bridge.request('remote.authorize', { requestId });
                    ok = pending.has(requestId);
                    changed = ok && method === 'POST';
                    return ok;
                });
                await adapter.commandChain;
                if (!pending.has(requestId)) return;
                if (!ok) throw new Error('Playback action was unavailable');
                await sendReply(bridge, requestId, 200, publicState(adapter, playerId));
            } catch (error) {
                const unknown = changed || error?.code === 'unknownOutcome';
                const forbidden = ['forbidden', 'unauthorized'].includes(error?.code);
                if (pending.has(requestId)) await sendReply(bridge, requestId, unknown ? 409 : forbidden ? 403 : 400,
                    { error: { code: unknown ? 'unknownOutcome' : forbidden ? 'forbidden' : 'unsupported' }, ...(unknown && { outcome: 'unknown' }) });
            } finally { pending.delete(requestId); }
        }).catch(error => console.debug('iOS remote playback request ended', error));
    });
    const effects = createIOSRemoteEffects(bridge, (authorize, isCurrent) => musicService(win, authorize, isCurrent), loadMusicProtocol);
    return { ...api, ...effects, rendererReady: () => bridge.request('remote.rendererReady', {
        sortCaps: SORT_CAPS, browseViews: VIEWS.map(({ id }) => ({ id, objectId: `view:${id}` }))
    }), rendererUnavailable: () => {
        closePairing?.();
        offRequest();
        offCancel();
        offShare();
        effects.dispose();
        for (const requestId of pending.keys()) cancel({ requestId });
        dialog?.close();
        return bridge.request('remote.rendererUnavailable');
    } };
}
