import { requestAndroidDocument, AndroidDocumentFile } from './library-io.js';
import { isSupportedLibraryPath, isSupportedCuePath, isSupportedPlaylistPath } from '../library/constants.js';
import { createBlobSource } from '../library/archive/archive-reader.js';

export class AndroidLibraryFilesystem {
    constructor({ rootHandle, includeVideo = false, includeMidi = false, includeMidiArchives = false, onPlaylistFile = () => {} }) {
        this.uri = rootHandle.androidUri;
        this.documentPrefix = this.uri.split('/document/')[0] + '/document/';
        this.includeVideo = includeVideo;
        this.includeMidi = includeMidi;
        this.includeMidiArchives = includeMidiArchives;
        this.onPlaylistFile = onPlaylistFile;
    }

    async resolve(relativePath) {
        if (!relativePath) return { uri: this.uri };
        if (relativePath.split('/').some(part => part === '..' || part === '.' || !part)) {
            throw new Error('Invalid document path');
        }
        return requestAndroidDocument('documents.resolve', { treeUri: this.uri, relativePath });
    }

    async *entries(relativeDirectory = '', signal) {
        const { uri } = await this.resolve(relativeDirectory);
        let offset = 0;
        for (;;) {
            signal?.throwIfAborted();
            const page = await requestAndroidDocument('documents.list', { uri, offset, limit: 256 });
            signal?.throwIfAborted();
            const entries = page.entries;
            if (!Array.isArray(entries) || entries.length > 256) throw new Error('Invalid document listing');
            for (const entry of entries) yield entry;
            if (page.nextOffset == null) return;
            if (!entries.length) throw new Error('Document listing did not advance');
            if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error('Invalid document listing offset');
            offset = page.nextOffset;
        }
    }

    async *enumerateDirectory({ relativeDirectory = '', signal } = {}) {
        for await (const entry of this.entries(relativeDirectory, signal)) {
            if (!entry.name || /[\\/]/.test(entry.name) || ['.', '..'].includes(entry.name)) continue;
            const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
            const record = { name: entry.name, relativePath, path: entry.uri, document: entry };
            if (entry.isDirectory) yield { ...record, kind: 'directory' };
            else if (isSupportedLibraryPath(relativePath, this.includeVideo, this.includeMidi, this.includeMidiArchives)) {
                yield { ...record, kind: 'file' };
            }
            else if (isSupportedCuePath(relativePath)) yield { ...record, kind: 'cue' };
            else if (isSupportedPlaylistPath(relativePath)) this.onPlaylistFile(record);
        }
    }

    async getFile(relativePath, signal, fileIdentity) {
        signal?.throwIfAborted();
        let entry;
        if (typeof fileIdentity === 'string' && fileIdentity.startsWith(this.documentPrefix)) {
            try {
                const stat = await requestAndroidDocument('documents.stat', { uri: fileIdentity });
                if (!stat.isDirectory && stat.name === relativePath.split('/').at(-1) &&
                        Number.isSafeInteger(stat.size) && stat.size >= 0) entry = stat;
            } catch (error) {
                if (!['document-not-found', 'document-unavailable'].includes(error?.code)) throw error;
            }
        }
        signal?.throwIfAborted();
        entry ??= await this.resolve(relativePath);
        if (entry.size == null) {
            entry = { ...await requestAndroidDocument('documents.stat', { uri: entry.uri }), uri: entry.uri };
        }
        signal?.throwIfAborted();
        if (!Number.isSafeInteger(entry.size) || entry.size < 0) throw new Error('Document size is unavailable');
        return new AndroidDocumentFile(entry);
    }

    async statFile({ entry, signal }) {
        signal?.throwIfAborted();
        const document = entry.document;
        if (document && Number.isSafeInteger(document.size) && document.size >= 0 && Number.isFinite(document.lastModified)) {
            return { fileIdentity: document.uri, size: document.size, mtimeMs: document.lastModified };
        }
        const file = await this.getFile(entry.relativePath, signal, entry.fileIdentity || entry.path);
        return { fileIdentity: file.androidUri, size: file.size, mtimeMs: file.lastModified };
    }

    async listFileNames(directory, signal) {
        const names = [];
        for await (const entry of this.entries(directory, signal)) if (!entry.isDirectory) names.push(entry.name);
        return names;
    }

    async readSmallFile({ relativePath, maximumBytes, signal, fileIdentity }) {
        const file = await this.getFile(relativePath, signal, fileIdentity);
        if (file.size > maximumBytes) return { tooLarge: true, size: file.size, bytes: null };
        return { tooLarge: false, size: file.size, bytes: new Uint8Array(await file.arrayBuffer()) };
    }

    async openFileSource({ relativePath, signal, fileIdentity }) {
        return { ...createBlobSource(await this.getFile(relativePath, signal, fileIdentity)), close() {} };
    }
}
