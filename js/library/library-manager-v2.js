import { createProductionCatalogClient } from './repository/catalog-client-factory.js';
import { createRepositoryError } from './repository/contract-errors.js';
import { coalesceInvalidations } from './repository/invalidation.js';
import { createWebLibraryServices } from './scan/web-library-services.js';
import { createPagedPlaylistService } from './playlists/paged-playlist-service.js';
import { invalidateReplayGain } from '../ui/audio-player/replay-gain.js';

const MAX_LISTENERS_PER_EVENT = 32;
const MAX_ARTWORK_URL_CACHE_ENTRIES = 32;
const MAX_ARTWORK_THUMBNAIL_BYTES = 512 * 1024;
const MAX_SCAN_WARNING_SAMPLES = 100;
const CUE_WARNING_CATEGORIES = Object.freeze([
  'cue-invalid',
  'cue-unsupported',
  'cue-too-large'
]);
const PLAYLIST_METHODS = Object.freeze([
  'get',
  'openListContext',
  'readListContext',
  'releaseListContext',
  'queryItems',
  'recordRecentlyPlayed',
  'setTrackFavorite',
  'getFavoriteTrackUids',
  'getSystemPlaylists',
  'create',
  'rename',
  'duplicate',
  'delete',
  'reorderItem',
  'removeItem',
  'addTracks',
  'previewImport',
  'commitImport',
  'cancelImportPreview',
  'exportToSink'
]);

function defaultWindowRef() {
  return typeof window === 'undefined' ? globalThis : window;
}

function createClientRequestId(cryptoRef = globalThis.crypto) {
  if (typeof cryptoRef?.randomUUID !== 'function') {
    throw createRepositoryError('cryptoUnavailable', 'Secure operation request IDs are unavailable');
  }
  return cryptoRef.randomUUID();
}

function unavailable(operation, serviceName) {
  return createRepositoryError(
    'operationUnavailable',
    `${operation} is unavailable because ${serviceName} is not configured`,
    { operation, service: serviceName }
  );
}

function assertClientMethod(client, method) {
  if (typeof client?.[method] !== 'function') {
    throw createRepositoryError('catalogContractMismatch', `Catalog client is missing ${method}`, { method });
  }
}

function normalizeContextRequest(request = {}) {
  if (request.endpoint === 'tracks') {
    return {
      publicRequest: {
        endpoint: 'tracks',
        query: String(request.query ?? ''),
        sort: request.sort ?? 'title',
        direction: request.direction === 'desc' ? 'desc' : 'asc',
        scope: request.scope ?? null
      },
      clientRequest: {
        endpoint: 'tracks',
        query: String(request.query ?? ''),
        sort: request.sort ?? 'title',
        direction: request.direction === 'desc' ? 'desc' : 'asc',
        scope: request.scope ?? null
      }
    };
  }
  if (request.endpoint === 'entities' && typeof request.entityType === 'string') {
    const includeSystemPlaylists = request.entityType === 'playlist' &&
      request.includeSystemPlaylists === true;
    const publicRequest = {
      endpoint: 'entities',
      entityType: request.entityType,
      query: String(request.query ?? ''),
      sort: request.sort ?? 'name',
      direction: request.direction === 'desc' ? 'desc' : 'asc',
      scope: null,
      ...(request.entityType === 'playlist' ? { includeSystemPlaylists } : {})
    };
    return {
      publicRequest,
      clientRequest: {
        endpoint: `entities:${request.entityType}`,
        query: publicRequest.query,
        sort: publicRequest.sort,
        direction: publicRequest.direction,
        scope: null,
        ...(request.entityType === 'playlist' ? { includeSystemPlaylists } : {})
      }
    };
  }
  throw createRepositoryError('invalidQuery', 'Catalog context endpoint is invalid');
}

export class LibraryManagerV2 {
  constructor({
    uiManager = null,
    windowRef = defaultWindowRef(),
    catalogClientFactory = createProductionCatalogClient,
    folderService = null,
    scanService = null,
    playlistService = null,
    bulkOperationService = null,
    clientRequestIdFactory = createClientRequestId,
    queueMicrotaskFn = (...args) => globalThis.queueMicrotask(...args),
    logger = console
  } = {}) {
    this.uiManager = uiManager;
    this.windowRef = windowRef;
    this.catalogClientFactory = catalogClientFactory;
    this.folderService = folderService;
    this.scanService = scanService;
    this.playlistService = playlistService;
    this.bulkOperationService = bulkOperationService;
    this.clientRequestIdFactory = clientRequestIdFactory;
    this.queueMicrotaskFn = typeof queueMicrotaskFn === 'function'
      ? (...args) => queueMicrotaskFn(...args)
      : callback => Promise.resolve().then(callback);
    this.logger = logger;
    this.client = null;
    this.runtime = null;
    this.capabilities = null;
    this.contexts = new Map();
    this.listeners = new Map();
    this.initPromise = null;
    this.closePromise = null;
    this.unsubscribeInvalidations = null;
    this.unsubscribeScanEvents = null;
    this.unsubscribeFolderRemovalEvents = null;
    this.pendingInvalidation = null;
    this.invalidationFlushQueued = false;
    this.artworkUrlCache = new Map();
    this.ready = false;
    this.closed = false;
    this.playlists = Object.freeze(Object.fromEntries(PLAYLIST_METHODS.map(method => [
      method,
      (...args) => this.#invokeService(this.playlistService, method, 'playlistService', args)
    ])));
  }

  get isReady() {
    return this.ready && !this.closed;
  }

  init() {
    if (this.closed) {
      return Promise.reject(createRepositoryError('managerClosed', 'Library manager is closed'));
    }
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.#initialize().catch(error => {
      this.initPromise = null;
      throw error;
    });
    return this.initPromise;
  }

  async #initialize() {
    const descriptor = await this.catalogClientFactory({ windowRef: this.windowRef });
    const client = descriptor?.client;
    let unsubscribeInvalidations = null;
    let unsubscribeScanEvents = null;
    let unsubscribeFolderRemovalEvents = null;
    try {
      assertClientMethod(client, 'getCounts');
      assertClientMethod(client, 'createContext');
      assertClientMethod(client, 'queryTracks');
      assertClientMethod(client, 'queryEntities');
      assertClientMethod(client, 'releaseContext');
      assertClientMethod(client, 'getTrack');
      if (this.closed) {
        throw createRepositoryError('managerClosed', 'Library manager closed during initialization');
      }
      if (typeof client.subscribeInvalidations === 'function') {
        unsubscribeInvalidations = client.subscribeInvalidations(event => this.#queueInvalidation(event));
      }
      this.client = client;
      this.runtime = descriptor.runtime ?? 'unknown';
      this.capabilities = descriptor.capabilities ?? null;
      this.bulkOperationService ??= descriptor.bulkOperationService ?? null;
      this.playlistService ??= createPagedPlaylistService({
        client,
        operationService: this.bulkOperationService,
        requestIdFactory: this.clientRequestIdFactory
      });
      if (this.runtime === 'web' && supportsWebFolderControls(client) && (!this.folderService || !this.scanService)) {
        const services = createWebLibraryServices({
          client,
          windowRef: this.windowRef,
          translate: (key, params) => this.uiManager?.t?.(key, params) ?? key
        });
        this.folderService ??= services.folderService;
        this.scanService ??= services.scanService;
      }
      if (this.runtime === 'electron' && supportsElectronFolderControls(client)) {
        this.folderService ??= client;
        this.scanService ??= client;
      }
      if (this.runtime === 'web' && supportsWebSessionOperations(client)) {
        this.bulkOperationService ??= client;
      }
      if (this.runtime === 'electron' && typeof client.subscribeScanEvents === 'function') {
        unsubscribeScanEvents = client.subscribeScanEvents(event => this.#publishScanState(event));
      } else if (this.runtime === 'web' && typeof client.subscribeScanProgress === 'function') {
        unsubscribeScanEvents = client.subscribeScanProgress(event => this.#publishScanState(event));
      }
      if (typeof client.subscribeFolderRemovalEvents === 'function') {
        unsubscribeFolderRemovalEvents = client.subscribeFolderRemovalEvents(
          event => this.#publishFolderRemovalState(event)
        );
      }
      this.unsubscribeInvalidations = unsubscribeInvalidations;
      this.unsubscribeScanEvents = unsubscribeScanEvents;
      this.unsubscribeFolderRemovalEvents = unsubscribeFolderRemovalEvents;
      if (this.runtime === 'electron' && typeof client.showTrackInFolder === 'function') {
        this.showTrackInFolder = async trackUid => {
          await this.#ensureReady();
          return this.client.showTrackInFolder(trackUid);
        };
      }
      this.ready = true;
      this.#emit('ready', this.getRuntimeStatus());
      return this;
    } catch (error) {
      unsubscribeInvalidations?.();
      unsubscribeScanEvents?.();
      unsubscribeFolderRemovalEvents?.();
      await Promise.resolve(client?.close?.()).catch(() => {});
      throw error;
    }
  }

  getRuntimeStatus() {
    return Object.freeze({
      ready: this.isReady,
      runtime: this.runtime,
      capabilities: this.capabilities
    });
  }

  addListener(eventName, listener) {
    if (typeof eventName !== 'string' || eventName.length === 0 || typeof listener !== 'function') {
      throw new TypeError('Library event name and listener are required');
    }
    let listeners = this.listeners.get(eventName);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(eventName, listeners);
    }
    if (listeners.size >= MAX_LISTENERS_PER_EVENT) {
      throw createRepositoryError('tooManyListeners', 'Library event listener limit reached', {
        eventName,
        maximum: MAX_LISTENERS_PER_EVENT
      });
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(eventName);
    };
  }

  subscribeInvalidations(listener) {
    return this.addListener('invalidation', listener);
  }

  refreshLoudness() {
    if (!this.client?.finalizeLoudness || this.closed) return Promise.resolve();
    this.loudnessRefreshRequested = true;
    if (!this.loudnessRefresh) {
      this.loudnessRefresh = (async () => {
        try {
          while (this.loudnessRefreshRequested && !this.closed) {
            this.loudnessRefreshRequested = false;
            await this.client.finalizeLoudness({});
            const player = this.uiManager?.audioPlayer;
            await player?.refreshReplayGainTarget?.(this.client);
            await invalidateReplayGain(player?.contextManager);
          }
        } finally {
          this.loudnessRefresh = null;
        }
      })();
    }
    return this.loudnessRefresh;
  }

  async getCounts(request = {}) {
    await this.#ensureReady();
    return this.client.getCounts(request);
  }

  async createContext(request) {
    await this.#ensureReady();
    const normalized = normalizeContextRequest(request);
    const result = await this.client.createContext(normalized.clientRequest);
    const contextToken = typeof result === 'string' ? result : result?.contextToken;
    if (typeof contextToken !== 'string' || contextToken.length === 0) {
      throw createRepositoryError('invalidContext', 'Catalog client returned an invalid context token');
    }
    this.contexts.set(contextToken, {
      query: normalized.publicRequest,
      totalCount: Number.isSafeInteger(result?.totalCount) ? result.totalCount : null,
      cursorBoundaries: new Map()
    });
    return contextToken;
  }

  async queryTracks(request = {}) {
    await this.#ensureReady();
    return this.#normalizePageResponse(
      request,
      await this.client.queryTracks(request)
    );
  }

  async browseFolderChildren(request = {}) {
    await this.#ensureReady();
    if (typeof this.client.browseFolderChildren !== 'function') {
      throw unavailable('browseFolderChildren', `${this.runtime} catalog client`);
    }
    return this.client.browseFolderChildren(request);
  }

  async queryEntities(request = {}) {
    await this.#ensureReady();
    return this.#normalizePageResponse(
      request,
      await this.client.queryEntities(request)
    );
  }

  async readContextPageAtOrdinal(request = {}) {
    await this.#ensureReady();
    if (typeof this.client.readContextPageAtOrdinal !== 'function') {
      throw unavailable('readContextPageAtOrdinal', `${this.runtime} catalog client`);
    }
    const page = await this.client.readContextPageAtOrdinal(request);
    const limit = Number.isSafeInteger(request.limit) && request.limit > 0 ? request.limit : 200;
    const pageStartOrdinal = Math.floor(request.ordinal / limit) * limit;
    return this.#normalizePageResponse(request, page, pageStartOrdinal);
  }

  async getContextCount(request = {}) {
    await this.#ensureReady();
    if (typeof this.client.getContextCount !== 'function') return null;
    const result = await this.client.getContextCount(request);
    return Number.isSafeInteger(result) ? result : result?.totalCount;
  }

  async resolveEntityAnchor(request = {}) {
    await this.#ensureReady();
    if (typeof this.client.resolveEntityAnchor === 'function') {
      const result = await this.client.resolveEntityAnchor(request);
      if (!result) return null;
      if (!result.page && Number.isSafeInteger(result.ordinal) &&
          typeof this.client.readContextPageAtOrdinal === 'function') {
        const page = await this.readContextPageAtOrdinal({
          contextToken: request.contextToken,
          ordinal: result.ordinal,
          limit: request.limit ?? 200
        });
        return {
          ...result,
          accepted: true,
          found: true,
          pageStartOrdinal: page.pageStartOrdinal,
          page
        };
      }
      if (!result?.page) return result;
      const pageStartOrdinal = Number.isSafeInteger(result.pageStartOrdinal)
        ? result.pageStartOrdinal
        : Number.isSafeInteger(result.ordinal) ? result.ordinal : 0;
      return {
        ...result,
        pageStartOrdinal,
        page: this.#normalizePageResponse(request, result.page, pageStartOrdinal)
      };
    }
    const ordinal = request.anchor?.ordinal;
    if (request.fallback !== 'exact' || !Number.isSafeInteger(ordinal) || ordinal < 0 ||
        typeof this.client.readContextPageAtOrdinal !== 'function') {
      return { accepted: false, reason: 'seek-unavailable' };
    }
    const page = await this.readContextPageAtOrdinal({
      contextToken: request.contextToken,
      ordinal,
      limit: request.limit ?? 200
    });
    let resolvedOrdinal = ordinal;
    if (page.catalogVersion !== request.anchor?.snapshotVersion) {
      const entityId = request.anchor?.entityId;
      const rowIndex = page.rows.findIndex(row => getPageEntityId(row) === entityId);
      if (rowIndex < 0) return { accepted: false, reason: 'missing' };
      resolvedOrdinal = page.pageStartOrdinal + rowIndex;
    }
    return {
      accepted: true,
      found: true,
      ordinal: resolvedOrdinal,
      pageStartOrdinal: page.pageStartOrdinal,
      page
    };
  }

  async releaseContext(contextToken) {
    await this.#ensureReady();
    const context = this.contexts.get(contextToken);
    if (context?.trackQueryReaders > 0) {
      context.releaseRequested = true;
      return { released: true, retained: true };
    }
    if (context?.releasePromise) return context.releasePromise;
    const client = this.client;
    const release = Promise.resolve().then(() => client.releaseContext(contextToken))
      .finally(() => this.contexts.delete(contextToken));
    if (context) context.releasePromise = release;
    return release;
  }

  async withTrackQueryContext(contextToken, read) {
    const context = this.contexts.get(contextToken);
    if (this.closed || !context || context.releaseRequested || context.releasePromise) {
      throw createRepositoryError('STALE_CURSOR', 'Library track context is unavailable');
    }
    context.trackQueryReaders = (context.trackQueryReaders ?? 0) + 1;
    try {
      return await read();
    } finally {
      context.trackQueryReaders -= 1;
      if (!this.closed && context.trackQueryReaders === 0 && context.releaseRequested) {
        await this.releaseContext(contextToken).catch(error => {
          this.logger?.warn?.('Failed to release the retained Library track context:', error);
        });
      }
    }
  }

  async getTrack(trackUid) {
    await this.#ensureReady();
    return this.client.getTrack(trackUid);
  }

  async getArtworkThumbBlob(trackUid, { reason = 'viewport' } = {}) {
    await this.#ensureReady();
    if (typeof this.client.requestArtwork !== 'function') {
      throw unavailable('requestArtwork', `${this.runtime} catalog client`);
    }
    const result = await this.client.requestArtwork({ trackUid, reason });
    if (result?.kind !== 'thumbnail') return null;
    const bytes = result.bytes instanceof Uint8Array
      ? result.bytes
      : new Uint8Array(result.bytes ?? 0);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARTWORK_THUMBNAIL_BYTES ||
        !['image/jpeg', 'image/webp'].includes(result.mimeType)) {
      throw createRepositoryError('invalidArtworkThumbnail', 'Library artwork thumbnail is invalid');
    }
    const BlobClass = this.windowRef?.Blob ?? globalThis.Blob;
    if (typeof BlobClass !== 'function') {
      throw createRepositoryError('artworkUnavailable', 'Blob artwork is unavailable in this runtime');
    }
    return new BlobClass([bytes], { type: result.mimeType });
  }

  async getArtworkThumbURL(trackUid, options = {}) {
    const key = String(trackUid || '');
    const cached = this.artworkUrlCache.get(key);
    if (cached) {
      this.artworkUrlCache.delete(key);
      this.artworkUrlCache.set(key, cached);
      return cached;
    }
    const blob = await this.getArtworkThumbBlob(trackUid, options);
    if (!blob) return '';
    const urlApi = this.windowRef?.URL ?? globalThis.URL;
    if (typeof urlApi?.createObjectURL !== 'function') {
      throw createRepositoryError('artworkUnavailable', 'Artwork object URLs are unavailable in this runtime');
    }
    const url = urlApi.createObjectURL(blob);
    this.artworkUrlCache.set(key, url);
    while (this.artworkUrlCache.size > MAX_ARTWORK_URL_CACHE_ENTRIES) {
      const [oldestKey, oldestUrl] = this.artworkUrlCache.entries().next().value;
      this.artworkUrlCache.delete(oldestKey);
      urlApi.revokeObjectURL?.(oldestUrl);
    }
    return url;
  }

  async resolvePlaybackSource(trackUid) {
    await this.#ensureReady();
    if (typeof this.client.resolvePlaybackSource !== 'function') {
      throw unavailable('resolvePlaybackSource', `${this.runtime} catalog client`);
    }
    return this.client.resolvePlaybackSource(trackUid);
  }

  addFolder(options = {}) {
    const request = options?.kind === 'directory'
      ? { handle: options }
      : { ...(options && typeof options === 'object' ? options : {}) };
    Object.assign(request, this.getScanOptions());
    return this.#invokeService(this.folderService, 'addFolder', 'folderService', [request]);
  }

  removeFolder(...args) {
    return this.#invokeService(this.folderService, 'removeFolder', 'folderService', args);
  }

  requestFolderAccess(folderId, options = {}) {
    const { includeVideo, includeMidi, includeMidiArchives } = this.getScanOptions();
    return this.#invokeService(this.folderService, 'requestFolderAccess', 'folderService', [
      folderId, {
        ...options,
        includeVideo, includeMidi, includeMidiArchives
      }
    ]);
  }

  scanFolders(options = {}) {
    const request = Array.isArray(options)
      ? { folderIds: options }
      : { ...(options && typeof options === 'object' ? options : {}) };
    Object.assign(request, this.getScanOptions());
    return this.#invokeService(this.scanService, 'scanFolders', 'scanService', [request]);
  }

  cancelScan(...args) {
    return this.#invokeService(this.scanService, 'cancelScan', 'scanService', args);
  }

  getScanOptions() {
    const includeMidi = this.windowRef?.appConfig?.libraryIncludeMidi === true;
    return {
      languageHints: this.#getMetadataRepairHints(),
      includeVideo: this.windowRef?.appConfig?.libraryIncludeVideo === true,
      includeMidi,
      includeMidiArchives: includeMidi && this.windowRef?.appConfig?.libraryIncludeMidiArchives === true
    };
  }

  #getMetadataRepairHints() {
    const navigatorRef = this.windowRef?.navigator ?? globalThis.navigator ?? {};
    return {
      language: this.uiManager?.userLanguage || '',
      languagePreference: this.uiManager?.languagePreference || '',
      browserLanguage: navigatorRef.language || '',
      browserLanguages: Array.isArray(navigatorRef.languages) ? navigatorRef.languages.slice(0, 8) : []
    };
  }

  performSelectionAction(operationKind, selectionDescriptor, request = {}) {
    if (typeof this.bulkOperationService?.start !== 'function') {
      return Promise.reject(unavailable(operationKind, 'bulkOperationService'));
    }
    const operationRequest = {
      operationKind,
      selectionDescriptor,
      target: request.target ?? {},
      options: request.options ?? {}
    };
    if (!['play', 'playNext', 'queue'].includes(operationKind)) {
      operationRequest.clientRequestId = request.clientRequestId ?? this.clientRequestIdFactory();
      operationRequest.expectedTargetVersion = request.expectedTargetVersion ?? null;
    }
    return this.bulkOperationService.start(operationRequest);
  }

  createOperationRequestId() {
    return this.clientRequestIdFactory();
  }

  getLibraryOperationStatus(operationId) {
    return this.#invokeService(this.bulkOperationService, 'status', 'bulkOperationService', [operationId]);
  }

  cancelLibraryOperation(operationId) {
    return this.#invokeService(this.bulkOperationService, 'cancel', 'bulkOperationService', [operationId]);
  }

  canUndoPlaybackSession() {
    return this.bulkOperationService?.canUndoPlaybackSession?.() === true;
  }

  undoPlaybackSession() {
    return this.#invokeService(
      this.bulkOperationService,
      'undoPlaybackSession',
      'bulkOperationService',
      []
    );
  }

  subscribeLibraryOperation(operationId, listener) {
    if (typeof listener !== 'function') throw new TypeError('Operation listener is required');
    if (typeof this.bulkOperationService?.subscribeOperation === 'function') {
      return this.bulkOperationService.subscribeOperation(operationId, listener);
    }
    if (typeof this.bulkOperationService?.subscribeOperations === 'function') {
      return this.bulkOperationService.subscribeOperations(event => {
        if (event?.operationId === operationId || event?.progress?.operationId === operationId) listener(event);
      });
    }
    throw unavailable('subscribeOperation', 'bulkOperationService');
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = this.#close();
    return this.closePromise;
  }

  async #close() {
    await Promise.resolve(this.initPromise).catch(() => {});
    this.unsubscribeInvalidations?.();
    this.unsubscribeInvalidations = null;
    this.unsubscribeScanEvents?.();
    this.unsubscribeScanEvents = null;
    this.unsubscribeFolderRemovalEvents?.();
    this.unsubscribeFolderRemovalEvents = null;
    const client = this.client;
    const contexts = [...this.contexts];
    this.contexts.clear();
    if (client) {
      await Promise.allSettled(contexts.map(([contextToken, context]) =>
        context.releasePromise ?? client.releaseContext(contextToken)));
      await Promise.resolve(client.close?.()).catch(error => {
        this.logger?.warn?.('Failed to close the v2 Library catalog client:', error);
      });
    }
    this.pendingInvalidation = null;
    this.#clearArtworkUrlCache();
    this.listeners.clear();
    this.ready = false;
    this.client = null;
  }

  destroy() {
    return this.close();
  }

  async #ensureReady() {
    if (!this.initPromise) await this.init();
    else await this.initPromise;
    if (!this.isReady || !this.client) {
      throw createRepositoryError('managerClosed', 'Library manager is unavailable');
    }
  }

  #normalizePageResponse(request, page, explicitStartOrdinal = null) {
    if (!page || !Array.isArray(page.rows)) return page;
    const context = this.contexts.get(request.contextToken);
    const boundary = context?.cursorBoundaries.get(request.cursor);
    const inferredStart = boundary?.before !== undefined
      ? Math.max(0, boundary.before - page.rows.length)
      : boundary?.after ?? 0;
    const pageStartOrdinal = Number.isSafeInteger(page.pageStartOrdinal)
      ? page.pageStartOrdinal
      : Number.isSafeInteger(explicitStartOrdinal) ? explicitStartOrdinal : inferredStart;
    if (!context) return Number.isSafeInteger(explicitStartOrdinal) ? { ...page, pageStartOrdinal } : page;
    if (Number.isSafeInteger(page.totalCount)) context.totalCount = page.totalCount;
    if (page.nextCursor) {
      context.cursorBoundaries.set(page.nextCursor, { after: pageStartOrdinal + page.rows.length });
    }
    if (page.previousCursor) {
      context.cursorBoundaries.set(page.previousCursor, { before: pageStartOrdinal });
    }
    return { ...page, pageStartOrdinal };
  }

  #invokeService(service, method, serviceName, args) {
    if (typeof service?.[method] !== 'function') {
      return Promise.reject(unavailable(method, serviceName));
    }
    return Promise.resolve(service[method](...args));
  }

  #queueInvalidation(event) {
    try {
      this.#clearArtworkUrlCache();
      this.pendingInvalidation = this.pendingInvalidation
        ? coalesceInvalidations(this.pendingInvalidation, event)
        : coalesceInvalidations(event);
    } catch (error) {
      this.logger?.warn?.('Ignored invalid Library catalog event:', error);
      return;
    }
    if (this.invalidationFlushQueued) return;
    this.invalidationFlushQueued = true;
    this.queueMicrotaskFn(() => this.#flushInvalidation());
  }

  #publishScanState(event) {
    try {
      const state = normalizeScanState(event);
      if (state.phase === 'error') {
        this.logger?.error?.('Music Library scan failed:', event?.error ?? state.error);
      } else if (state.phase === 'done' && state.warnings.length > 0) {
        this.logger?.warn?.(
          'Music Library scan completed with CUE warnings:',
          normalizeCueWarnings(event, { includeSamples: true })
        );
      }
      this.#emit('scan-state', state);
    } catch (error) {
      this.logger?.warn?.('Ignored invalid Library scan event:', error);
    }
  }

  #publishFolderRemovalState(event) {
    try {
      this.#emit('folder-removal-state', normalizeFolderRemovalState(event));
    } catch (error) {
      this.logger?.warn?.('Ignored invalid Library folder removal event:', error);
    }
  }

  #clearArtworkUrlCache() {
    const urlApi = this.windowRef?.URL ?? globalThis.URL;
    for (const url of this.artworkUrlCache.values()) urlApi?.revokeObjectURL?.(url);
    this.artworkUrlCache.clear();
  }

  #flushInvalidation() {
    this.invalidationFlushQueued = false;
    const event = this.pendingInvalidation;
    this.pendingInvalidation = null;
    if (!event || this.closed) return;
    if (event.changedScopes.some(scope => ['tracks', 'albums', 'folders'].includes(scope) ||
        scope.startsWith('folder:'))) {
      void this.refreshLoudness().catch(error => this.logger?.warn?.('Library loudness refresh failed:', error));
    }
    this.#emit('invalidation', event);
    this.#emit('catalog-changed', event);
    if (event.changedScopes.some(scope => scope === 'folders' || scope.startsWith('folder:'))) {
      this.#emit('folders-changed', event);
    }
    if (event.changedScopes.some(scope => scope === 'playlists' || scope.startsWith('playlist:'))) {
      this.#emit('playlists-changed', event);
    }
  }

  #emit(eventName, payload) {
    const listeners = this.listeners.get(eventName);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener(payload);
      } catch (error) {
        this.logger?.error?.(`Library ${eventName} listener failed:`, error);
      }
    }
  }
}

function getPageEntityId(row) {
  return row?.trackUid ?? row?.albumKey ?? row?.artistKey ?? row?.genreKey ??
    row?.folderId ?? row?.subfolderKey ?? row?.playlistId ?? row?.id ?? null;
}

function normalizeScanState(event = {}) {
  const source = event?.progress && typeof event.progress === 'object' ? event.progress : event;
  const counts = source.counts ?? aggregateScanResultCounts(event.results);
  const warnings = normalizeCueWarnings(event);
  const status = String(source.status ?? event.status ?? 'running');
  const error = event.error ?? source.error ?? null;
  const folderIds = typeof source.folderId === 'string'
    ? [source.folderId]
    : Array.isArray(source.folderIds)
      ? source.folderIds
      : typeof event.folderId === 'string'
        ? [event.folderId]
        : Array.isArray(event.folderIds) ? event.folderIds : [];
  const terminal = event.terminal === true || event.active === false || [
    'completed', 'completed-no-sweep', 'cancelled', 'paused', 'interrupted', 'failed'
  ].includes(status);
  const phase = error || status === 'failed'
    ? 'error'
    : terminal ? 'done' : 'scanning';
  return Object.freeze({
    ...event,
    ...source,
    phase,
    status,
    counts,
    warnings,
    ...(event?.progress && typeof event.progress === 'object' ? {
      progress: Object.freeze({ ...source, warnings })
    } : {}),
    ...(Array.isArray(event.results) ? {
      results: Object.freeze(event.results.map(result => Object.freeze({
        ...result,
        warnings: normalizeCueWarnings(result)
      })))
    } : {}),
    folderIds: Object.freeze([...folderIds]),
    enumerated: counts?.enumerated,
    found: Number(counts?.found ?? 0),
    parsed: Number(counts?.parsed ?? 0),
    error: error?.message ?? error ?? null
  });
}

function normalizeCueWarnings(event = {}, { includeSamples = false } = {}) {
  const source = event?.progress && typeof event.progress === 'object' ? event.progress : event;
  const groups = Array.isArray(source.warnings)
    ? source.warnings
    : Array.isArray(event.results)
      ? event.results.flatMap(result => Array.isArray(result?.warnings) ? result.warnings : [])
      : [];
  const counts = Object.fromEntries(CUE_WARNING_CATEGORIES.map(category => [category, 0]));
  const samples = Object.fromEntries(CUE_WARNING_CATEGORIES.map(category => [category, []]));
  let remainingSamples = MAX_SCAN_WARNING_SAMPLES;
  for (const group of groups) {
    if (!CUE_WARNING_CATEGORIES.includes(group?.category) ||
        !Number.isSafeInteger(group?.count) || group.count <= 0) continue;
    const category = group.category;
    counts[category] = Math.min(Number.MAX_SAFE_INTEGER, counts[category] + group.count);
    if (!includeSamples || remainingSamples === 0 || !Array.isArray(group.samples)) continue;
    for (const sample of group.samples) {
      if (remainingSamples === 0) break;
      samples[category].push(Object.freeze({
        code: String(sample?.code ?? '').slice(0, 63),
        path: String(sample?.path ?? '').replace(/[\r\n\0]/g, '').slice(0, 1024)
      }));
      remainingSamples -= 1;
    }
  }
  return Object.freeze(CUE_WARNING_CATEGORIES.flatMap(category => counts[category] > 0
    ? [Object.freeze({
        category,
        count: counts[category],
        ...(includeSamples ? { samples: Object.freeze(samples[category]) } : {})
      })]
    : []));
}

function normalizeFolderRemovalState(event = {}) {
  const folderId = typeof event.folderId === 'string' ? event.folderId : '';
  if (!folderId || folderId.length > 512) {
    throw createRepositoryError('invalidFolderRemovalEvent', 'Folder removal event is invalid');
  }
  const phase = ['removing', 'done', 'error'].includes(event.phase) ? event.phase : 'error';
  const deleted = Number(event.deleted);
  const total = Number(event.total);
  if (!Number.isSafeInteger(deleted) || deleted < 0 ||
      !Number.isSafeInteger(total) || total < 0 || deleted > total) {
    throw createRepositoryError('invalidFolderRemovalEvent', 'Folder removal progress is invalid');
  }
  return Object.freeze({
    folderId,
    phase,
    deleted,
    total,
    remaining: total - deleted,
    terminal: phase !== 'removing'
  });
}

function aggregateScanResultCounts(results) {
  const totals = {};
  for (const result of Array.isArray(results) ? results : []) {
    for (const [key, value] of Object.entries(result?.counts ?? {})) {
      if (Number.isFinite(value)) totals[key] = (totals[key] ?? 0) + value;
    }
  }
  return totals;
}


function supportsWebFolderControls(client) {
  return ['addFolder', 'requestFolderAccess', 'removeFolder', 'scanFolders', 'cancelScan']
    .every(method => typeof client?.[method] === 'function');
}

function supportsElectronFolderControls(client) {
  return [
    'addFolder', 'requestFolderAccess', 'removeFolder', 'scanFolders',
    'cancelScan'
  ].every(method => typeof client?.[method] === 'function');
}

function supportsWebSessionOperations(client) {
  return ['start', 'status', 'cancel']
    .every(method => typeof client?.[method] === 'function');
}
