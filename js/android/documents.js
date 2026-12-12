import { base64ToBytes, bytesToBase64 } from './bridge.js';
import { getMobileBridge, withMobileScreenOn } from '../mobile/host.js';

export const ANDROID_FILE_CHUNK_BYTES = 256 * 1024;

// iOS returns a snapshot token. Android uses only the numeric offset.
export async function* documentEntries(list, check) {
    let offset = 0;
    let listing;
    try {
        do {
            check();
            const page = await list(offset, listing);
            listing = page.listing;
            if (!Array.isArray(page.entries) || page.entries.length > 256) throw new Error('Invalid document listing');
            if (page.nextOffset != null &&
                (!page.entries.length || !Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset)) {
                throw new Error('Invalid folder page');
            }
            offset = page.nextOffset;
            check();
            yield* page.entries;
        } while (offset != null);
    } finally {
        if (listing) await list(offset, listing, true).catch(error => console.warn('Folder cleanup failed', error));
    }
}

export class AndroidDocuments {
    constructor(bridge = getMobileBridge()) { this.bridge = bridge; }

    pick(options) { return this.bridge.request('documents.pick', options); }
    list(uri, offset = 0, listing, cancel) {
        return this.bridge.request('documents.list', { uri, offset, limit: 256, ...(listing && { listing, cancel: !!cancel }) });
    }

    read(uri, options) {
        return withMobileScreenOn(() => this.readChunks(uri, options));
    }

    async readChunks(uri, { maximumBytes, signal } = {}) {
        if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
            throw new RangeError('A document read requires a size limit');
        }
        const chunks = [];
        let offset = 0;
        for (;;) {
            signal?.throwIfAborted();
            const result = await this.bridge.request('documents.read', {
                uri, offset, length: Math.min(ANDROID_FILE_CHUNK_BYTES, maximumBytes - offset + 1)
            });
            signal?.throwIfAborted();
            const bytes = base64ToBytes(result.data);
            if (bytes.byteLength > maximumBytes - offset) throw new RangeError('Document exceeds the size limit');
            chunks.push(bytes);
            offset += bytes.byteLength;
            if (result.eof) break;
            if (!bytes.byteLength) throw new Error('Document provider returned no data');
        }
        const bytes = new Uint8Array(offset);
        let position = 0;
        for (const chunk of chunks) { bytes.set(chunk, position); position += chunk.byteLength; }
        return bytes;
    }

    write(uri, blob, options) {
        return withMobileScreenOn(() => this.writeChunks(uri, blob, options));
    }

    async writeChunks(uri, blob, { signal, onProgress } = {}) {
        const source = blob instanceof Blob ? blob : new Blob([blob]);
        onProgress?.({ written: 0, total: source.size });
        for (let offset = 0; offset < source.size || offset === 0; offset += ANDROID_FILE_CHUNK_BYTES) {
            signal?.throwIfAborted();
            const bytes = new Uint8Array(await source.slice(offset, offset + ANDROID_FILE_CHUNK_BYTES).arrayBuffer());
            signal?.throwIfAborted();
            await this.bridge.request('documents.write', { uri, data: bytesToBase64(bytes), append: offset !== 0 });
            onProgress?.({ written: offset + bytes.byteLength, total: source.size });
        }
    }
}
