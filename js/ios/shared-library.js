import { withLibraryShare } from '../android/library-share.js';
import { withUpnpCore } from '../network-music/upnp/host-core.js';
import { parseSort } from '../network-music/upnp/content.js';
import { didl, didlItem } from '../network-music/upnp/protocol.js';
import { browseParameters, validateResolve } from '../network-music/pwa-host-protocol.js';
import { getIOSBridge } from './bridge.js';
import { isIOSDocumentUri } from './documents.js';

class IOSSharedLibrary extends withLibraryShare(withUpnpCore()) {
    constructor(windowRef, bridge) {
        super({});
        Object.assign(this, { windowRef, bridge, configuring: Promise.resolve() });
    }

    networkAccess() {}
    emitState() { this.windowRef.uiManager?.networkMusic?.api?.emit(); }
    onDiagnostic(error) { console.warn('iOS library sharing failed', error); }
    networkMusicGetState(options) { return this.sharingState(options).then(sharing => ({ sharing })); }

    async sharedTrack(row, address, source, parentId) {
        const identity = source ?? await (await this.getCatalog())?.repository.getTrackStorageIdentity(row.trackUid);
        const item = await super.sharedTrack(row, address, identity, parentId);
        // The read-only library server extracts supported score entries under their folder grant.
        if (identity.sourceKind === 'archive-entry') return item;
        return !isIOSDocumentUri(identity.fileIdentity) ? { ...item, playable: false, uri: '', resources: [] } : item;
    }

    async publishSharedSource() {
        // Paired streams receive audience-bound grants only when the client resolves the item.
    }

    async publicItem(item, event, resolve = false) {
        const { id, parentId, title, artist, album, genre, upnpClass, isContainer, viewId, catalogSearch,
            childCount, trackCount, totalDurationSec, sortCaps, albumObjectId, artistObjectId, treeObjectId, flatObjectId } = item;
        const row = { id, parentId, title, artist, album, genre, upnpClass, isContainer, viewId, catalogSearch, childCount,
            trackCount, totalDurationSec, sortCaps, albumObjectId, artistObjectId, treeObjectId, flatObjectId,
            serverId: event.playerId, trackId: id, playable: Boolean(item.playable), artwork: '', uri: '', resources: [] };
        if (!resolve && item.artwork && this.shareBaseUrl) {
            const token = new URL(item.artwork).pathname.split('/').at(-1);
            if (this.trackUidForToken(token)) {
                const grant = await this.bridge.request('share.issueArtwork', { requestId: event.requestId, updateId: this.shareUpdateId,
                    artwork: this.shareBaseUrl + '/artwork/' + token, audience: 'browser' }).catch(() => ({}));
                row.artwork = grant.artwork || '';
            }
        }
        if (!row.playable) return row;
        const resource = item.resources[0];
        row.resources = [{ protocolInfo: resource.protocolInfo, duration: resource.duration, size: resource.size }];
        if (resolve) {
            const token = id.split(':')[1];
            const source = await this.sharedSource(this.trackUidForToken(token), 'artwork');
            if (source.sourceKind === 'archive-entry' && !this.shareBaseUrl) throw new Error('Library server unavailable');
            const original = source.sourceKind === 'archive-entry' ? this.shareBaseUrl + '/media/' + token : source.fileIdentity;
            if (!original || !this.sharing.folderIds.includes(source.folderId)) throw new Error('Unsupported source');
            const { uri, artwork } = await this.bridge.request('share.issueGrant', { requestId: event.requestId,
                folderId: source.folderId, uri: original, ...(this.shareBaseUrl && { artwork: this.shareBaseUrl + '/artwork/' + token }), updateId: source.updateId,
                audience: event.body.audience, ...(event.body.target && { target: event.body.target }),
                mime: resource.protocolInfo.split(':')[2] });
            row.uri = uri;
            row.artwork = artwork || '';
            row.quality = 'original';
            row.resources[0].uri = uri;
            row.metadata = didl([didlItem(row)]);
        }
        return row;
    }

    async answer(event) {
        await this.loadShareStatus();
        if (!this.sharing.enabled || event.body.serverId !== event.playerId) throw new Error('Folder unavailable');
        const address = event.baseOrigin;
        if (event.route === 'resolve') {
            validateResolve(event.body);
            const page = await this.browseShared({ objectId: event.body.trackId, metadata: true, address });
            if (!page.items[0]?.playable) throw new Error('Track unavailable');
            return this.publicItem(page.items[0], event, true);
        }
        const parameters = browseParameters(event.body);
        const page = await this.browseShared({ ...parameters, address,
            sort: parseSort(event.body.sortCriteria ?? ''), catalogQuery: event.body.query || null });
        return { start: parameters.start, total: page.total, numberReturned: page.items.length, updateId: this.shareUpdateId,
            items: await Promise.all(page.items.map(item => this.publicItem(item, event))) };
    }
}

const instances = new WeakMap();
export function getIOSSharedLibrary(win, bridge = getIOSBridge(win)) {
    if (!instances.has(win)) instances.set(win, new IOSSharedLibrary(win, bridge));
    return instances.get(win);
}
