import { isIOSDocumentUri } from './documents.js';

const REFERENCE_BATCH = 128;

export async function finishIOSBrowserDownloadImports(uiManager, bridge, records) {
    const tokens = records.map(record => record.browserImportToken).filter(token => typeof token === 'string');
    const store = await uiManager.getPlaybackSessionStore();
    await store.finishBrowserDownloadImports(bridge, tokens, uiManager.audioPlayer?.playbackManager);
}

export function collectBrowserDownloadPaths(sequence, snapshots) {
    const paths = new Set();
    const addTrack = track => {
        const uri = track?.file?.androidUri ?? track?.path;
        if (isIOSDocumentUri(uri)) paths.add(uri);
    };
    const addSlice = (node, start, count) => {
        if (node.kind === 'materialized') {
            for (let index = start; index < start + count; index++) addTrack(node.entries[index]);
        } else if (node.segments) {
            for (const segment of node.segments) {
                if (start >= segment.itemCount) { start -= segment.itemCount; continue; }
                const length = Math.min(count, segment.itemCount - start);
                addSlice(segment.sequence, segment.startOrdinal + start, length);
                count -= length;
                if (!count) break;
                start = 0;
            }
        }
    };
    const addSequence = node => { if (node?.itemCount) addSlice(node, 0, node.itemCount); };
    addSequence(sequence);
    for (const state of snapshots) {
        if (!state) continue;
        addTrack(state.currentTrack);
        addSequence(state.sequence);
        state.snapshot?.playlist?.forEach(addTrack);
        state.snapshot?.originalPlaylist?.forEach(addTrack);
    }
    return paths;
}

// Only candidates from native managed storage can be recycled. The catalog
// checks committed queue rows before native rechecks each candidate's version.
export async function recycleBrowserDownloads(bridge, requestPlaybackSession, isCurrent, livePaths) {
    let after = '';
    while (isCurrent()) {
        const { candidates } = await bridge.request('documents.browserDownloadCandidates', { after });
        if (!candidates.length) return;
        const paths = [...new Set(candidates.flatMap(candidate => candidate.uris))];
        const protectedPaths = new Set();
        for (let offset = 0; offset < paths.length; offset += REFERENCE_BATCH) {
            const referenced = await requestPlaybackSession({
                action: 'browserDownloadReferences', paths: paths.slice(offset, offset + REFERENCE_BATCH)
            });
            for (const path of referenced) protectedPaths.add(path);
        }
        const retained = livePaths();
        const discard = candidates.filter(candidate => candidate.uris.every(path => !protectedPaths.has(path) && !retained?.has(path)))
            .map(({ id, version }) => ({ id, version }));
        if (discard.length && isCurrent()) await bridge.request('documents.discardBrowserDownloads', { candidates: discard });
        after = candidates.at(-1).id;
    }
}
