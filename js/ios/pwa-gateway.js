import { browseParameters, hostInfo, parsePlayerGrant, validatePlayerTrack, validateResolve } from '../network-music/pwa-host-protocol.js';
import { didl, didlItem } from '../network-music/upnp/protocol.js';
import { supportsProtocol } from '../network-music/upnp/host-core.js';

const select = (row, keys) => Object.fromEntries(keys.filter(key => row?.[key] !== undefined).map(key => [key, row[key]]));
const fields = ['id', 'parentId', 'title', 'artist', 'album', 'genre', 'isContainer', 'playable', 'upnpClass', 'viewId', 'duration', 'durationSec', 'trackCount', 'childCount', 'albumObjectId', 'artistObjectId', 'treeObjectId', 'flatObjectId'];
const playback = ['playerId', 'transportState', 'currentId', 'numberReturned', 'position', 'duration', 'volume', 'volumeMax', 'mute', 'repeat', 'shuffle', 'queueOwner', 'tracksMax', 'protocolInfo', 'start', 'total'];
const controls = ['play', 'pause', 'stop', 'next', 'previous', 'seek', 'seekId', 'delete', 'clear', 'repeat', 'shuffle', 'volume', 'mute'];
const denied = () => Object.assign(new Error('Gateway permission unavailable'), { code: 'forbidden' });

function publicRow(item, serverId) {
    return { ...select(item, fields), trackId: item.id, serverId, artwork: '', uri: '',
        resources: (item.resources ?? []).map(resource => select(resource, ['protocolInfo', 'duration', 'size'])) };
}
function publicPlayback(state) {
    const track = row => row ? select(row, ['id', 'title', 'artist', 'album', 'duration']) : null;
    return { ...select(state, playback), capabilities: select(state.capabilities, controls),
        currentTrack: track(state.currentTrack ?? state.queue?.find(item => item.id === state.currentId)), queue: (state.queue ?? []).map(track) };
}

export async function answerIOSGateway(event, api, bridge, isCurrent) {
    const { route, playerId: hostId, body, method, requestId } = event;
    const state = await api.networkMusicGetState();
    const permissions = state.gatewayPermissions;
    const direct = id => api.direct.discovery.devices.has(id);
    const libraries = state.libraries.filter(row => direct(row.id) || api.sources.has(row.id));
    const players = state.players.filter(row => direct(row.id));
    const authorize = async () => {
        await bridge.request('remote.authorize', { requestId });
        if (!isCurrent()) throw denied();
    };
    await authorize();
    if (route === 'info') {
        const share = await bridge.request('share.status');
        return hostInfo({ hostId, name: 'EffeTune (iOS)', playerId: hostId, playback: true, effects: true, sharing: share.enabled,
            permissions, state: { libraries, players: players.map(row => select(row, ['id', 'name', 'available', 'queueOwner', 'protocolInfo', 'tracksMax'])) } });
    }
    if (route === 'player') {
        if (!permissions.players || !players.some(row => row.id === body.playerId && row.available)) throw denied();
        if (method === 'GET') return publicPlayback(await api.networkMusicGetPlayerState({ playerId: body.playerId }));
        if (![...controls, 'replace', 'insert'].includes(body.action) || body.items !== undefined) throw denied();
        const command = { ...select(body, ['playerId', 'action', 'seconds', 'value', 'id', 'position', 'afterId', 'play', 'startIndex']),
            gatewayResolved: true, isCurrent, isAuthorized: api.gatewayPlayerAuthorization(body.playerId) };
        if (body.tracks !== undefined) {
            if (!Array.isArray(body.tracks) || !body.tracks.length || body.tracks.length > 4096) throw denied();
            command.tracks = [];
            for (const track of body.tracks) {
                await authorize();
                const { media } = await validatePlayerTrack(track, hostId, body.playerId, async url => {
                    const result = await bridge.request('upnp.http', { url, method: 'GET' });
                    return parsePlayerGrant(result.status === 200, result.text);
                });
                const safe = publicRow(track, '');
                safe.uri = media.href;
                safe.resources = safe.resources.map(resource => ({ ...resource, uri: media.href }));
                safe.metadata = didl([didlItem(safe)]);
                command.tracks.push(safe);
            }
        }
        await authorize();
        try { return publicPlayback(await api.direct.playerCommand(command)); }
        catch (error) {
            if (command.mutationStarted) throw Object.assign(new Error('Player command outcome is unknown'), { code: 'unknownOutcome' });
            throw error;
        }
    }
    const { serverId } = body;
    if (!permissions.libraries || !libraries.some(row => row.id === serverId && row.available)) throw denied();
    const library = api.direct.discovery.devices.get(serverId);
    const address = library?.address;
    const register = async (url, artwork) => {
        if (!address || api.direct.discovery.devices.get(serverId)?.address !== address) throw denied();
        const result = await bridge.request('gateway.registerLibraryMedia', { url, artwork, serverId, address });
        if (api.direct.discovery.devices.get(serverId)?.address !== address) throw denied();
        return result.playbackUrl;
    };
    const cover = async item => {
        if (!item.artwork || !library) return item.artwork || '';
        try { return await register(item.artwork, true); }
        catch { return ''; }
    };
    if (route === 'browse') {
        const args = browseParameters(body);
        const result = await api.networkMusicBrowse({ ...args, serverId, ...select(body, ['query', 'sortCriteria']) });
        const items = await Promise.all(result.items.map(async item => {
            const row = publicRow(item, serverId), artwork = await cover(item);
            if (artwork) row.artwork = (await bridge.request('share.issueArtwork', { requestId, serverId, artwork, audience: 'browser' }).catch(() => ({}))).artwork || '';
            return row;
        }));
        return { start: args.start, total: result.total, updateId: result.updateId, numberReturned: items.length, items };
    }
    validateResolve(body);
    const track = await api.networkMusicResolveTrack({ serverId, trackId: body.trackId, localPlayback: !library });
    const row = publicRow(track, serverId);
    if (!row.playable) throw denied();
    const variants = [...(track.resources ?? []), ...(track.transcodedResource ? [track.transcodedResource] : [])];
    const resource = variants.find(item => !body.target?.protocolInfo || supportsProtocol(body.target.protocolInfo, item.protocolInfo));
    if (!resource && variants.length) throw denied();
    let uri = track.uri;
    if (library) {
        uri = await register(resource?.uri || track.uri, false);
    } else if (resource?.format) {
        const url = new URL(uri);
        url.searchParams.set('format', resource.format);
        uri = url.href;
    }
    let peer;
    if (body.audience === 'player' && body.target?.hostId === hostId && body.target.playerId !== hostId) {
        if (!permissions.players || !players.some(row => row.id === body.target.playerId && row.available)) throw denied();
        peer = api.direct.discovery.devices.get(body.target.playerId)?.address;
        if (!peer) throw denied();
    }
    const artwork = await cover(track);
    await authorize();
    const protocolInfo = resource?.protocolInfo || 'http-get:*:application/octet-stream:*';
    const grant = await bridge.request('share.issueGrant', { requestId, serverId, uri, ...(artwork && { artwork }),
        audience: body.audience, ...(body.target && { target: body.target }), ...(peer && { peer }), mime: protocolInfo.split(':')[2] });
    row.resources = [{ ...select(resource, ['size', 'duration']), protocolInfo, uri: grant.uri }];
    Object.assign(row, grant, resource?.format ? { quality: 'transcoded', seekable: false } : { quality: track.quality || 'original' });
    row.metadata = didl([didlItem(row)]);
    return row;
}
