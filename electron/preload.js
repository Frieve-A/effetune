const { contextBridge, ipcRenderer, webUtils } = require('electron');
const settingsNameArgument = process.argv?.find(argument => argument.startsWith('--effetune-settings-name='));
const settingsName = settingsNameArgument ? decodeURIComponent(settingsNameArgument.slice('--effetune-settings-name='.length)) : '';
function accessSettings(operation, key, value) {
  const result = ipcRenderer.sendSync('settings-storage', { operation, key: String(key), value });
  if (!result?.ok) throw new Error('Settings could not be saved or loaded.');
  return result.value;
}

async function invokeNetworkMusic(method, request = {}) {
  const response = await ipcRenderer.invoke(`network-music:${method}`, request);
  if (response?.networkMusicError) {
    throw Object.assign(new Error(response.networkMusicError.message), { code: response.networkMusicError.code });
  }
  return response;
}

const libraryCatalogV1 = Object.freeze({
  apiVersion: 1,
  getCapabilities: () => ipcRenderer.invoke('library-catalog-v1:get-capabilities', {}),
  getCounts: (request = {}) => ipcRenderer.invoke('library-catalog-v1:get-counts', request),
  createContext: (request) => ipcRenderer.invoke('library-catalog-v1:create-context', request),
  getContextCount: (request) => ipcRenderer.invoke('library-catalog-v1:get-context-count', request),
  queryTracks: (request) => ipcRenderer.invoke('library-catalog-v1:query-tracks', request),
  browseFolderChildren: (request) => ipcRenderer.invoke('library-catalog-v1:browse-folder-children', request),
  queryEntities: (request) => ipcRenderer.invoke('library-catalog-v1:query-entities', request),
  readContextPageAtOrdinal: (request) => ipcRenderer.invoke('library-catalog-v1:read-context-page-at-ordinal', request),
  resolveEntityAnchor: (request) => ipcRenderer.invoke('library-catalog-v1:resolve-entity-anchor', request),
  releaseContext: (contextToken) => ipcRenderer.invoke('library-catalog-v1:release-context', { contextToken }),
  getTrack: (trackUid) => ipcRenderer.invoke('library-catalog-v1:get-track', { trackUid }),
  resolvePlaylistExportSource: (trackUid) => ipcRenderer.invoke(
    'library-catalog-v1:resolve-playlist-export-source',
    { trackUid }
  ),
  resolvePlaybackSource: (trackUid) => ipcRenderer.invoke('library-catalog-v1:resolve-playback-source', { trackUid }),
  prepareLoudnessTagWrite: () => ipcRenderer.invoke('library-catalog-v1:prepare-loudness-tag-write'),
  discardLoudnessTagSnapshot: snapshotId => ipcRenderer.invoke('library-catalog-v1:discard-loudness-tag-snapshot', { snapshotId }),
  writeLoudnessTags: ({ snapshotId, scanOptions, tagTarget }) => ipcRenderer.invoke('library-catalog-v1:write-loudness-tags', {
    snapshotId, ...(scanOptions ? { scanOptions } : {}), ...(tagTarget ? { tagTarget } : {})
  }),
  showTrackInFolder: (trackUid) => ipcRenderer.invoke('library-catalog-v1:show-track-in-folder', { trackUid }),
  createPlaylist: (request) => ipcRenderer.invoke('library-catalog-v1:create-playlist', request),
  createPlaylistWithItems: (request) => ipcRenderer.invoke('library-catalog-v1:create-playlist-with-items', request),
  recordRecentlyPlayed: (request) => ipcRenderer.invoke('library-catalog-v1:record-recently-played', request),
  listPendingLoudness: request => ipcRenderer.invoke('library-catalog-v1:list-pending-loudness', request),
  playbackSession: request => ipcRenderer.invoke('library-catalog-v1:playback-session', request),
  saveTrackLoudness: request => ipcRenderer.invoke('library-catalog-v1:save-track-loudness', request),
  finalizeLoudness: request => ipcRenderer.invoke('library-catalog-v1:finalize-loudness', request),
  getTrackLoudness: request => ipcRenderer.invoke('library-catalog-v1:get-track-loudness', request),
  getLoudnessStats: request => ipcRenderer.invoke('library-catalog-v1:get-loudness-stats', request),
  setTrackFavorite: (request) => ipcRenderer.invoke('library-catalog-v1:set-track-favorite', request),
  getFavoriteTrackUids: (request = {}) => ipcRenderer.invoke('library-catalog-v1:get-favorite-track-uids', request),
  getSystemPlaylists: () => ipcRenderer.invoke('library-catalog-v1:get-system-playlists', {}),
  renamePlaylist: (request) => ipcRenderer.invoke('library-catalog-v1:rename-playlist', request),
  reorderPlaylistItem: (request) => ipcRenderer.invoke('library-catalog-v1:reorder-playlist-item', request),
  removePlaylistItem: (request) => ipcRenderer.invoke('library-catalog-v1:remove-playlist-item', request),
  duplicatePlaylist: (request) => ipcRenderer.invoke('library-catalog-v1:duplicate-playlist', request),
  queryPlaylistItems: (request) => ipcRenderer.invoke('library-catalog-v1:query-playlist-items', request),
  tombstonePlaylist: (request) => ipcRenderer.invoke('library-catalog-v1:tombstone-playlist', request),
  addFolder: (request = {}) => ipcRenderer.invoke('library-catalog-v1:add-folder', request),
  requestFolderAccess: (folderId, options = {}) => ipcRenderer.invoke('library-catalog-v1:request-folder-access', { folderId, includeVideo: options.includeVideo === true, includeMidi: options.includeMidi === true, includeMidiArchives: options.includeMidiArchives === true }),
  scanFolders: (request) => ipcRenderer.invoke('library-catalog-v1:scan-folders', request),
  cancelScan: (scanId) => ipcRenderer.invoke('library-catalog-v1:cancel-scan', { scanId }),
  removeFolder: (folderId) => ipcRenderer.invoke('library-catalog-v1:remove-folder', { folderId }),
  requestArtwork: (request) => ipcRenderer.invoke('library-catalog-v1:request-artwork', request),
  pickPlaylistImport: () => ipcRenderer.invoke('library-catalog-v1:pick-playlist-import', {}),
  grantDroppedPlaylistImport: (file) => ipcRenderer.invoke(
    'library-catalog-v1:grant-dropped-playlist-import',
    { path: webUtils.getPathForFile(file) }
  ),
  onInvalidation: (callback) => addSingleArgIpcListener('library-catalog-v1:invalidation', callback),
  onScanEvent: (callback) => addSingleArgIpcListener('library-catalog-v1:scan-event', callback),
  onFolderRemovalEvent: (callback) => addSingleArgIpcListener(
    'library-catalog-v1:folder-removal-event',
    callback
  )
});

const IR_LIBRARY_BRIDGE_LIMITS = Object.freeze({
  original: 64 * 1024 * 1024,
  sfzBank: 1024 * 1024 * 1024,
  index: 32 * 1024 * 1024,
  analysis: 4 * 1024 * 1024,
  cacheEntry: 64 * 1024 * 1024,
  cacheIndex: 4 * 1024 * 1024
});
const IR_LIBRARY_ANALYSIS_NAME = /^[a-f0-9]{24}(?:\.analysis|\.a[0-9]{9})$/;
const IR_LIBRARY_INDEX_TOO_LARGE_CODE = 'ir-library-index-too-large';

function requireIrLibraryRequest(request = {}) {
  const namespace = request.namespace ?? 'ir-library';
  if (namespace !== 'ir-library' && namespace !== 'sfz-library') {
    throw new TypeError('Invalid audio library namespace.');
  }
  return request;
}

function normalizeIrLibraryReadResponse(request, response) {
  if (response?.ok !== false) return response;
  const code = request?.name === 'index.json' && response.code === IR_LIBRARY_INDEX_TOO_LARGE_CODE
    ? IR_LIBRARY_INDEX_TOO_LARGE_CODE
    : 'storage-failed';
  return { ok: false, code };
}

function requireBoundedIrLibraryWrite(request, cache = false) {
  const bytes = request?.bytes;
  if (!(bytes instanceof ArrayBuffer) && !ArrayBuffer.isView(bytes)) {
    const error = new TypeError('IR library data must be binary.');
    error.code = 'ERR_INVALID_IR_LIBRARY_DATA';
    throw error;
  }
  let maxBytes;
  if (cache) {
    maxBytes = request?.name === 'index.json'
      ? IR_LIBRARY_BRIDGE_LIMITS.cacheIndex
      : IR_LIBRARY_BRIDGE_LIMITS.cacheEntry;
  } else if (request?.name === 'index.json') {
    maxBytes = IR_LIBRARY_BRIDGE_LIMITS.index;
  } else if (request?.namespace === 'sfz-library' && /^[a-f0-9]{24}\.sfzbank$/.test(request?.name)) {
    maxBytes = IR_LIBRARY_BRIDGE_LIMITS.sfzBank;
  } else {
    maxBytes = IR_LIBRARY_ANALYSIS_NAME.test(request?.name)
      ? IR_LIBRARY_BRIDGE_LIMITS.analysis
      : IR_LIBRARY_BRIDGE_LIMITS.original;
  }
  if (bytes.byteLength > maxBytes) {
    const error = new RangeError('IR library data is too large.');
    error.code = 'ERR_IR_LIBRARY_DATA_TOO_LARGE';
    throw error;
  }
}

const irLibraryV1 = Object.freeze({
  apiVersion: 1,
  read: request => ipcRenderer.invoke('ir-library-v1:read', requireIrLibraryRequest(request))
    .then(response => normalizeIrLibraryReadResponse(request, response)),
  exists: request => ipcRenderer.invoke('ir-library-v1:exists', requireIrLibraryRequest(request)),
  writeAtomic: request => {
    requireIrLibraryRequest(request);
    requireBoundedIrLibraryWrite(request);
    return ipcRenderer.invoke('ir-library-v1:write-atomic', request);
  },
  remove: request => ipcRenderer.invoke('ir-library-v1:remove', requireIrLibraryRequest(request)),
  list: request => ipcRenderer.invoke('ir-library-v1:list', requireIrLibraryRequest(request)),
  cleanupTemporary: request => ipcRenderer.invoke('ir-library-v1:cleanup-temporary', requireIrLibraryRequest(request)),
  readCache: request => ipcRenderer.invoke('ir-library-v1:cache-read', requireIrLibraryRequest(request)),
  writeCacheAtomic: request => {
    requireIrLibraryRequest(request);
    requireBoundedIrLibraryWrite(request, true);
    return ipcRenderer.invoke('ir-library-v1:cache-write-atomic', request);
  },
  removeCache: request => ipcRenderer.invoke('ir-library-v1:cache-remove', requireIrLibraryRequest(request)),
  listCache: request => ipcRenderer.invoke('ir-library-v1:cache-list', requireIrLibraryRequest(request))
});

const measurementBackupV1 = Object.freeze({
  apiVersion: 1,
  write: request => ipcRenderer.invoke('measurement-backup-v1:write', request),
  remove: request => ipcRenderer.invoke('measurement-backup-v1:remove', request),
  list: request => ipcRenderer.invoke('measurement-backup-v1:list', request)
});

const sfzLibraryV1 = Object.freeze({
  apiVersion: 1,
  select: request => ipcRenderer.invoke('sfz-library-v1:select', request),
  list: () => ipcRenderer.invoke('sfz-library-v1:list'),
  remove: request => ipcRenderer.invoke('sfz-library-v1:remove', request),
  readRelative: request => ipcRenderer.invoke('sfz-library-v1:read-relative', request),
  readRelativeRange: request => ipcRenderer.invoke('sfz-library-v1:read-relative-range', request),
  openRangePort: request => ipcRenderer.invoke('sfz-library-v1:open-range-port', request),
  statRelative: request => ipcRenderer.invoke('sfz-library-v1:stat-relative', request),
  listSampleCandidates: request => ipcRenderer.invoke('sfz-library-v1:list-sample-candidates', request)
});

const libraryServiceV1 = Object.freeze({
  apiVersion: 1,
  start: (request) => ipcRenderer.invoke('library-service-v1:start', request),
  status: (operationId) => ipcRenderer.invoke('library-service-v1:status', { operationId }),
  cancel: (operationId) => ipcRenderer.invoke('library-service-v1:cancel', { operationId }),
  previewPlaylistImport: (request) => ipcRenderer.invoke('library-service-v1:preview-playlist-import', request),
  commitPlaylistImportPreview: (request) => ipcRenderer.invoke(
    'library-service-v1:commit-playlist-import-preview', request
  ),
  cancelPlaylistImportPreview: (request) => ipcRenderer.invoke(
    'library-service-v1:cancel-playlist-import-preview', request
  ),
  onEvent: (callback) => addSingleArgIpcListener('library-service-v1:event', callback)
});

const libraryPlaybackV1 = Object.freeze({
  apiVersion: 1,
  getProvisionalEntry: (operationId) => ipcRenderer.invoke('library-playback-v1:get-provisional-entry', { operationId }),
  readSequencePage: (request) => ipcRenderer.invoke('library-playback-v1:read-sequence-page', request),
  resolveSequenceEntrySource: (request) => ipcRenderer.invoke('library-playback-v1:resolve-sequence-entry-source', request)
});

const openHomeV1 = Object.freeze({
  apiVersion: 1,
  getStatus: () => ipcRenderer.invoke('openhome-v1:get-status', {}),
  setEnabled: enabled => {
    if (typeof enabled !== 'boolean') throw new TypeError('OpenHome enabled state must be boolean');
    return ipcRenderer.invoke('openhome-v1:set-enabled', { enabled });
  },
  setUpnpAvEnabled: enabled => {
    if (typeof enabled !== 'boolean') throw new TypeError('UPnP AV enabled state must be boolean');
    return ipcRenderer.invoke('openhome-v1:set-upnp-av-enabled', { enabled });
  },
  setFriendlyName: friendlyName => {
    if (typeof friendlyName !== 'string') throw new TypeError('Network device name must be a string');
    return ipcRenderer.invoke('openhome-v1:set-friendly-name', { friendlyName });
  },
  rendererReady: () => ipcRenderer.invoke('openhome-v1:renderer-ready', {}),
  rendererUnavailable: () => ipcRenderer.invoke('openhome-v1:renderer-unavailable', {}),
  respond: response => ipcRenderer.invoke('openhome-v1:response', response),
  resetComplete: ack => ipcRenderer.invoke('openhome-v1:reset-ack', ack),
  publishState: snapshot => ipcRenderer.invoke('openhome-v1:state', snapshot),
  probeLivePlayback: ({ sessionId, connectionId }) => ipcRenderer.invoke('openhome-v1:live-feedback', { sessionId, connectionId }),
  reportLivePlayback: report => ipcRenderer.invoke('openhome-v1:live-feedback', report).then(result => result === true),
  onAction: callback => addSingleArgIpcListener('openhome-v1:action', callback),
  onCancel: callback => addSingleArgIpcListener('openhome-v1:cancel', callback),
  onReset: callback => addSingleArgIpcListener('openhome-v1:reset', callback),
  onStatus: callback => addSingleArgIpcListener('openhome-v1:status', callback)
});

const airPlayV1 = Object.freeze({
  getStatus: () => ipcRenderer.invoke('airplay-v1:get-status', {}),
  setEnabled: enabled => {
    if (typeof enabled !== 'boolean') throw new TypeError('AirPlay enabled state must be boolean');
    return ipcRenderer.invoke('airplay-v1:set-enabled', { enabled });
  },
  rendererReady: () => ipcRenderer.invoke('airplay-v1:renderer-ready', {}),
  rendererUnavailable: () => ipcRenderer.invoke('airplay-v1:renderer-unavailable', {}),
  stopSession: () => ipcRenderer.invoke('airplay-v1:stop-session', {}),
  onStatus: callback => addSingleArgIpcListener('airplay-v1:status', callback)
});

// Network Output (network-output-v1). Streaming, discovery and the delay
// line live in main; the renderer only feeds PCM through a MessagePort.
const networkOutputV1 = Object.freeze({
  getStatus: () => ipcRenderer.invoke('network-output-v1:get-status', {}),
  getClock: () => ipcRenderer.invoke('network-output-v1:get-clock'),
  updateRoute: route => ipcRenderer.invoke('network-output-v1:update-route', route),
  setPickerOpen: open => ipcRenderer.invoke('network-output-v1:set-picker-open', open),
  setTargetEnabled: (id, enabled) => ipcRenderer.invoke('network-output-v1:set-target-enabled', id, enabled),
  setConfiguration: patch => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Network output configuration patch must be an object');
    return ipcRenderer.invoke('network-output-v1:set-configuration', patch);
  },
  rendererReady: () => ipcRenderer.invoke('network-output-v1:renderer-ready', {}),
  rendererUnavailable: () => ipcRenderer.invoke('network-output-v1:renderer-unavailable', {}),
  resync: () => ipcRenderer.invoke('network-output-v1:resync', {}),
  onStatus: callback => addSingleArgIpcListener('network-output-v1:status', callback)
});

// Plug-in host. The catalog and module paths stay in main; the renderer sees class
// descriptions, folder labels and failure summaries only.
const pluginHostV1 = Object.freeze({
  apiVersion: 1,
  catalog: () => ipcRenderer.invoke('plugin-host-v1:catalog'),
  rescan: () => ipcRenderer.invoke('plugin-host-v1:rescan'),
  addFolder: () => ipcRenderer.invoke('plugin-host-v1:add-folder'),
  removeFolder: id => ipcRenderer.invoke('plugin-host-v1:remove-folder', { id }),
  retry: fid => ipcRenderer.invoke('plugin-host-v1:retry', { fid }),
  importPreset: (id, format) => ipcRenderer.invoke('plugin-host-v1:import-preset', { id, format }),
  exportPreset: (id, format) => ipcRenderer.invoke('plugin-host-v1:export-preset', { id, format }),
  offlineStart: slot => ipcRenderer.invoke('plugin-host-v1:offline-start', { slot }),
  offlineStop: slot => ipcRenderer.invoke('plugin-host-v1:offline-stop', { slot }),
  onCatalogChanged: callback => addSingleArgIpcListener('plugin-host-v1:catalog-changed', callback)
});

ipcRenderer.on('sfz-library-v1:range-port', (event, token) => {
  if (event.ports?.length === 1) window.postMessage({ type: 'effetune-sfz-range-port', token }, '*', [event.ports[0]]);
});

ipcRenderer.on('airplay-v1:port', event => {
  if (event.ports?.length === 1) {
    window.postMessage({ type: 'effetune-airplay-v1-port' }, '*', [event.ports[0]]);
  }
});

ipcRenderer.on('network-output-v1:port', event => {
  if (event.ports?.length === 1) {
    window.postMessage({ type: 'effetune-network-output-v1-port' }, '*', [event.ports[0]]);
  }
});

ipcRenderer.on('audio-engine:ports', (event, {token,variant,processTap}) => {
  if (event.ports?.length === 3) window.postMessage({ type: 'effetune-audio-engine-ports', token, variant,
    ...(processTap === true && {processTap:true}) }, '*', event.ports);
});

ipcRenderer.on('plugin-host-v1:offline-ports', (event, { slot, variant }) => {
  if (event.ports?.length === 3) window.postMessage({ type: 'effetune-plugin-host-offline-ports', slot, variant }, '*', event.ports);
});

// LAN remote control (remote-v1). The WebSocket server lives in main; the
// renderer only answers operations and publishes pipeline snapshots.
const remoteV1 = Object.freeze({
  apiVersion: 1,
  rendererReady: () => ipcRenderer.invoke('remote-v1:renderer-ready', {}),
  rendererUnavailable: () => ipcRenderer.invoke('remote-v1:renderer-unavailable', {}),
  respond: response => ipcRenderer.invoke('remote-v1:response', response),
  publishState: snapshot => ipcRenderer.invoke('remote-v1:state', snapshot),
  notifyPresets: () => ipcRenderer.invoke('remote-v1:presets-changed', {}),
  notifyIrs: () => ipcRenderer.invoke('remote-v1:irs-changed', {}),
  openPanel: () => ipcRenderer.invoke('remote-v1:open-panel', {}),
  getStatus: () => ipcRenderer.invoke('remote-v1:get-status', {}),
  onOpenPanel: callback => addSingleArgIpcListener('remote-v1:open-panel', callback),
  onRequest: callback => addSingleArgIpcListener('remote-v1:request', callback),
  onStatus: callback => addSingleArgIpcListener('remote-v1:status', callback),
  settings: Object.freeze({
    getStatus: () => ipcRenderer.invoke('remote-panel-v1:get-status'),
    setEnabled: enabled => ipcRenderer.invoke('remote-panel-v1:set-enabled', enabled === true),
    regenerateToken: () => ipcRenderer.invoke('remote-panel-v1:regenerate-token'),
    copyLink: index => ipcRenderer.invoke('remote-panel-v1:copy-link', Number(index) || 0),
    join: input => ipcRenderer.invoke('remote-panel-v1:join', String(input || '')),
    selectConnectionFile: kind => ipcRenderer.invoke('remote-panel-v1:select-connection-file', kind),
    setConnection: request => ipcRenderer.invoke('remote-panel-v1:set-connection', request),
    testConnection: () => ipcRenderer.invoke('remote-panel-v1:test-connection'),
    onStatus: callback => addSingleArgIpcListener('remote-panel-v1:status', callback)
  })
});

function withoutOpenHomeOwnedConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return config;
  const {
    openHomeRemoteControl: _openHomeRemoteControl,
    openHomeDeviceId: _openHomeDeviceId,
    openHomeFriendlyName: _openHomeFriendlyName,
    upnpAvRemoteControl: _upnpAvRemoteControl,
    upnpAvDeviceId: _upnpAvDeviceId,
    airPlayReceiver: _airPlayReceiver,
    networkOutput: _networkOutput,
    networkMusicDeviceId: _networkMusicDeviceId,
    networkMusicSharing: _networkMusicSharing,
    networkMusicSources: _networkMusicSources,
    networkMusicGateway: _networkMusicGateway,
    networkMusicManualDevices: _networkMusicManualDevices,
    // Owned by the remote-control host in main (Settings > Remote Control).
    remoteControlEnabled: _remoteControlEnabled,
    remoteControlToken: _remoteControlToken,
    remoteControlConnection: _remoteControlConnection,
    ...rendererOwnedConfig
  } = config;
  return rendererOwnedConfig;
}

const libraryRecoveryV1 = Object.freeze({
  apiVersion: 1,
  getState: () => ipcRenderer.invoke('library-recovery-v1:get-state', {}),
  initialize: () => ipcRenderer.invoke('library-recovery-v1:initialize', {}),
  resetCatalog: ({ confirmed = false } = {}) => ipcRenderer.invoke(
    'library-recovery-v1:reset-catalog',
    { confirmed: confirmed === true }
  ),
  onStateChange: callback => addSingleArgIpcListener('library-recovery-v1:state', callback)
});

const ALLOWED_IPC_LISTENER_CHANNELS = new Set([
  'add-music-folder',
  'exit-mini-player',
  'load-preset-from-tray',
  'open-effect-pipeline-view',
  'start-onboarding-tour',
  'open-frequency-response-measurement',
  'open-library-view',
  'open-visualizer-view',
  'open-plugin-host-settings',
  'reload-with-pipeline-state',
  'request-tray-menu-update',
  'rescan-library',
  'set-pipeline-analyzer-open',
  'start-double-blind-test',
  'toggle-mini-player',
  'update-available'
]);

function addIpcListener(channel, callback, mapArgs = args => args) {
  if (typeof callback !== 'function') {
    throw new TypeError('IPC listener callback must be a function');
  }

  const listener = (event, ...args) => {
    callback(...mapArgs(args));
  };
  ipcRenderer.on(channel, listener);

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    ipcRenderer.removeListener(channel, listener);
  };
}

function addNoArgIpcListener(channel, callback) {
  return addIpcListener(channel, callback, () => []);
}

function addSingleArgIpcListener(channel, callback) {
  return addIpcListener(channel, callback, args => [args[0]]);
}

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld(
  'electronAPI', {
    // Platform identifier ('darwin' | 'win32' | 'linux'). Synchronous so the
    // renderer can branch on it without an async round-trip.
    platform: process.platform,
    settingsName,
    settingsStorage: settingsName ? {
      getItem: key => accessSettings('get', key),
      setItem: (key, value) => accessSettings('set', key, String(value)),
      removeItem: key => accessSettings('remove', key)
    } : null,
    isMsix: process.windowsStore === true,
    browser: Object.freeze({
      prepareCapture: () => ipcRenderer.sendSync('browser:prepare-capture'),
      getState: () => ipcRenderer.invoke('browser:get-state'),
      navigate: url => ipcRenderer.invoke('browser:navigate', url),
      back: () => ipcRenderer.invoke('browser:back'),
      forward: () => ipcRenderer.invoke('browser:forward'),
      reload: () => ipcRenderer.invoke('browser:reload'),
      stop: () => ipcRenderer.invoke('browser:stop'),
      openExternal: () => ipcRenderer.invoke('browser:open-external'),
      setPresentation: value => ipcRenderer.invoke('browser:set-presentation', value),
      setCaptureState: value => ipcRenderer.invoke('browser:set-capture-state', value),
      controlMedia: request => ipcRenderer.invoke('browser:control-media', request),
      saveSettings: value => ipcRenderer.invoke('browser:save-settings', value),
      clearSiteData: () => ipcRenderer.invoke('browser:clear-site-data'),
      onState: callback => addSingleArgIpcListener('browser:state', callback),
      onCommand: callback => addSingleArgIpcListener('browser:command', callback),
      onFocusAddress: callback => addSingleArgIpcListener('browser:focus-address', callback),
      onMidi: callback => addSingleArgIpcListener('browser:midi', callback),
      onMedia: callback => addSingleArgIpcListener('browser:media', callback)
    }),
    systemAudio: Object.freeze({
      nativeBegin: endpointId => ipcRenderer.invoke('system-audio:native-begin', endpointId),
      nativeHold: token => ipcRenderer.invoke('system-audio:native-hold', token),
      nativeEnd: token => ipcRenderer.invoke('system-audio:native-end', token),
      prepareCapture: () => ipcRenderer.sendSync('system-audio:prepare-capture'),
      captureStarted: () => { ipcRenderer.sendSync('system-audio:capture-started'); },
      captureStopped: () => { ipcRenderer.sendSync('system-audio:capture-stopped'); }
    }),

    // File system operations
    showSaveDialog: (options) => ipcRenderer.invoke('show-save-dialog', options),
    showOpenDialog: (options) => ipcRenderer.invoke('show-open-dialog', options),
    openPlaybackSelection: () => ipcRenderer.invoke('open-playback-selection'),
    prepareLocalPlaybackSource: filePath => ipcRenderer.invoke('prepare-local-playback-source', filePath),
    prepareLoudnessSource: (filePath, requestId, signature) => ipcRenderer.invoke('prepare-loudness-source', filePath, requestId, signature),
    cancelLoudnessSource: requestId => ipcRenderer.invoke('cancel-loudness-source', requestId),
    releaseLoudnessSource: filePath => ipcRenderer.invoke('release-loudness-source', filePath),
    saveFile: (filePath, content) => ipcRenderer.invoke('save-file', filePath, content),
    readFile: (filePath) => ipcRenderer.invoke('read-file', filePath),
    readTrackLyrics: request => ipcRenderer.invoke('read-track-lyrics', request),
    readMidiWrd: filePath => ipcRenderer.invoke('read-midi-wrd', filePath),
    readTrackTags: filePath => ipcRenderer.invoke('read-track-tags', filePath),
    readReplayGain: filePath => ipcRenderer.invoke('read-replay-gain', filePath),
    openPlaybackRange: filePath => ipcRenderer.invoke('open-playback-range', filePath),
    readPlaybackRange: (token, offset, length) => ipcRenderer.invoke('read-playback-range', token, offset, length),
    closePlaybackRange: token => ipcRenderer.invoke('close-playback-range', token),
    getPathForFile: file => {
      const filePath = webUtils.getPathForFile(file);
      if (filePath && !ipcRenderer.sendSync('grant-dropped-file', filePath)) {
        throw new Error('This file could not be opened. Select it again.');
      }
      return filePath;
    },
    readFileBytes: (filePath, expectedByteLength) => {
      if (expectedByteLength === undefined) {
        return ipcRenderer.invoke('read-file-bytes', filePath);
      }
      if (!Number.isSafeInteger(expectedByteLength) || expectedByteLength < 0) {
        const error = new TypeError('Expected file size must be a nonnegative safe integer');
        error.code = 'ERR_INVALID_EXPECTED_BYTE_LENGTH';
        throw error;
      }
      return ipcRenderer.invoke('read-file-bytes', filePath, expectedByteLength);
    },
    beginAtomicFileWrite: (filePath) => ipcRenderer.invoke('begin-atomic-file-write', filePath),
    writeAtomicFileChunk: (token, chunk) => ipcRenderer.invoke('write-atomic-file-chunk', token, chunk),
    commitAtomicFileWrite: (token) => ipcRenderer.invoke('commit-atomic-file-write', token),
    abortAtomicFileWrite: (token) => ipcRenderer.invoke('abort-atomic-file-write', token),
    readClipboardText: () => ipcRenderer.invoke('read-clipboard-text'),
    writeClipboardText: (text) => ipcRenderer.invoke('write-clipboard-text', text),
    writeClipboardImage: (bytes) => ipcRenderer.invoke('write-clipboard-image', bytes),

    // Versioned, bounded music catalog API. Filesystem grants remain brokered by the main process.
    libraryCatalogV1,

    // Versioned IR storage exposes generated logical names only; native paths stay in the main process.
    irLibraryV1,
    sfzLibraryV1,

    // Measurement JSON backups are mirrored into application data by the main process.
    measurementBackupV1,

    // Catalog startup and recovery remain available even when the catalog utility cannot open.
    libraryRecoveryV1,

    // Durable bulk operations expose only the four service verbs and bounded events.
    libraryServiceV1,

    // Bounded disk-backed playback sequence access is separate from the four durable service verbs.
    libraryPlaybackV1,

    // Versioned OpenHome bridge exposes only bounded player actions and state snapshots.
    openHomeV1,
    airPlayV1,
    networkOutputV1,
    pluginHostV1,
    audioEngine: Object.freeze({
      startupDriver: () => ipcRenderer.sendSync('audio-engine:startup-driver'),
      available: () => ipcRenderer.invoke('audio-engine:available'),
      start: (driver, token, previousToken) => ipcRenderer.invoke('audio-engine:start', driver, token, previousToken),
      stop: token => ipcRenderer.invoke('audio-engine:stop', token),
      restoreApp: token => ipcRenderer.invoke('audio-engine:restore-app', token),
      listApps: token => ipcRenderer.invoke('audio-engine:list-apps', token),
      selectApp: (token, app) => ipcRenderer.invoke('audio-engine:select-app', token, app),
      stopApp: (token, reason) => ipcRenderer.invoke('audio-engine:stop-app', token, reason),
      list: driver => ipcRenderer.invoke('audio-engine:list', driver)
    }),

    networkMusicGetState: request => invokeNetworkMusic('GetState', request),
    networkMusicDiscover: () => invokeNetworkMusic('Discover'),
    networkMusicBrowse: request => invokeNetworkMusic('Browse', request),
    networkMusicGetPlayerState: request => invokeNetworkMusic('GetPlayerState', request),
    networkMusicPlayerCommand: request => invokeNetworkMusic('PlayerCommand', request),
    networkMusicResolveTrack: request => invokeNetworkMusic('ResolveTrack', request),
    networkMusicSetSharing: request => invokeNetworkMusic('SetSharing', request),
    networkMusicConfigure: request => invokeNetworkMusic('Configure', request),
    networkMusicPlaySelection: request => invokeNetworkMusic('PlaySelection', request),
    networkMusicPlayFiles: request => invokeNetworkMusic('PlayFiles', request),
    onNetworkMusicState: callback => addSingleArgIpcListener('network-music:state', callback),
    remoteClient: Object.freeze({
      getConnection: playerId => ipcRenderer.invoke('remote-client:get-connection', playerId),
      requestConnection: (playerId, requestId, replace = false) => ipcRenderer.invoke('remote-client:request-connection', playerId, requestId, replace),
      cancelConnectionRequest: requestId => ipcRenderer.invoke('remote-client:cancel-connection-request', requestId),
      saveConnection: (playerId, link) => ipcRenderer.invoke('remote-client:save-connection', playerId, link),
      connect: playerId => ipcRenderer.invoke('remote-client:connect', playerId),
      send: (connectionId, data) => ipcRenderer.invoke('remote-client:send', connectionId, data),
      disconnect: connectionId => ipcRenderer.invoke('remote-client:disconnect', connectionId),
      onEvent: callback => addSingleArgIpcListener('remote-client:event', callback)
    }),

    remoteV1,
    
    openExternalUrl: (url) => ipcRenderer.invoke('open-external-url', url),
    openExternal: (url) => ipcRenderer.invoke('open-external-url', url),
    
    // Audio device operations
    getAudioDevices: () => ipcRenderer.invoke('get-audio-devices'),
    saveAudioPreferences: (preferences, options) => options === undefined
      ? ipcRenderer.invoke('save-audio-preferences', preferences)
      : ipcRenderer.invoke('save-audio-preferences', preferences, options),
    loadAudioPreferences: () => ipcRenderer.invoke('load-audio-preferences'),
    getWindowVisibility: () => ipcRenderer.invoke('get-window-visibility'),
    getBackgroundProcessingStatus: () => ipcRenderer.invoke('get-background-processing-status'),
    diagnostics: { collect: () => ipcRenderer.invoke('diagnostics:collect') },
    reportDesktopAudioActivity: activity => ipcRenderer.send('desktop-audio-activity', {
      processingActive: activity?.processingActive === true,
      playbackActive: activity?.playbackActive === true
    }),

    // Listen for events from main process
    onExportPreset: (callback) => {
      return addNoArgIpcListener('export-preset', callback);
    },
    onImportPreset: (callback) => {
      return addNoArgIpcListener('import-preset', callback);
    },
    onOpenPresetFile: (callback) => {
      return addSingleArgIpcListener('open-preset-file', callback);
    },
    onOpenMusicFile: (callback) => {
      return addNoArgIpcListener('open-music-file', callback);
    },
    onOpenMusicFiles: (callback) => {
      return addSingleArgIpcListener('open-music-files', callback);
    },
    onLoadUserPreset: (callback) => {
      return addSingleArgIpcListener('load-user-preset', callback);
    },
    onProcessAudioFiles: (callback) => {
      return addNoArgIpcListener('process-audio-files', callback);
    },
    onSavePreset: (callback) => {
      return addNoArgIpcListener('save-preset', callback);
    },
    onSavePresetAs: (callback) => {
      return addNoArgIpcListener('save-preset-as', callback);
    },
    onConfigAudio: (callback) => {
      return addNoArgIpcListener('config-audio', callback);
    },
    onConfigApp: (callback) => {
      return addNoArgIpcListener('config-app', callback);
    },
    onBackupRestore: (callback) => {
      return addNoArgIpcListener('backup-restore', callback);
    },
    onShowDiagnostics: callback => addNoArgIpcListener('show-diagnostics', callback),
    onShowAboutDialog: (callback) => {
      return addSingleArgIpcListener('show-about-dialog', callback);
    },
    onWindowVisibilityChanged: (callback) => {
      return addSingleArgIpcListener('window-visibility-changed', callback);
    },
    onSystemResume: (callback) => {
      return addNoArgIpcListener('system-resume', callback);
    },
    
    // Get app version
    getAppVersion: () => ipcRenderer.invoke('get-app-version'),

    // Get command line preset file
    getCommandLinePresetFile: () => ipcRenderer.invoke('get-command-line-preset-file'),
    
    // Reload window
    reloadWindow: (pipelineState) => pipelineState === undefined
      ? ipcRenderer.invoke('reload-window')
      : ipcRenderer.invoke('reload-window', pipelineState),

    // Full app relaunch (kills renderer process — used for HDMI reconnect recovery)
    relaunchApp: () => ipcRenderer.invoke('relaunch-app'),

    // Renderer ping for the main-process watchdog (fire-and-forget).  Sent every
    // 2 s; if main does not see a ping for 15 s it forcibly relaunches the app.
    rendererPing: () => ipcRenderer.send('renderer-ping'),
    armRendererWatchdog: (reason) => ipcRenderer.invoke('renderer-watchdog-arm', reason),
    disarmRendererWatchdog: (reason) => ipcRenderer.invoke('renderer-watchdog-disarm', reason),

    // Request macOS microphone TCC permission (must be called before getUserMedia)
    requestMicrophoneAccess: () => ipcRenderer.invoke('request-microphone-access'),

    // Clear permission overrides for microphone
    clearMicrophonePermission: () => ipcRenderer.invoke('clear-microphone-permission'),
    
    // Update application menu with translations
    updateApplicationMenu: (menuState) => ipcRenderer.invoke('update-application-menu', menuState),
    
      // Update tray menu with translations
  updateTrayMenu: (trayMenuTemplate) => ipcRenderer.invoke('update-tray-menu', trayMenuTemplate),
  
  // Load preset from tray menu
  loadPresetFromTray: (presetName) => ipcRenderer.invoke('load-preset-from-tray', presetName),
  
  // Get user presets for tray menu
  getUserPresetsForTray: () => ipcRenderer.invoke('get-user-presets-for-tray'),
  
  onRequestTrayMenuUpdate: (callback) => addNoArgIpcListener('request-tray-menu-update', callback),
  onStartDoubleBlindTest: (callback) => addNoArgIpcListener('start-double-blind-test', callback),
  onOpenEffectPipelineView: (callback) => addNoArgIpcListener('open-effect-pipeline-view', callback),
  onOpenFrequencyResponseMeasurement: (callback) => addSingleArgIpcListener('open-frequency-response-measurement', callback),
  onOpenLibraryView: (callback) => addNoArgIpcListener('open-library-view', callback),
  onSetPipelineAnalyzerOpen: (callback) => addIpcListener(
    'set-pipeline-analyzer-open',
    callback,
    args => [args[0] === true]
  ),
  onReloadWithPipelineState: (callback) => addNoArgIpcListener('reload-with-pipeline-state', callback),
  onExitMiniPlayer: (callback) => addNoArgIpcListener('exit-mini-player', callback),
  onToggleMiniPlayer: (callback) => addNoArgIpcListener('toggle-mini-player', callback),
  onAddMusicFolder: (callback) => addNoArgIpcListener('add-music-folder', callback),
  onRescanLibrary: (callback) => addNoArgIpcListener('rescan-library', callback),
  onUpdateAvailable: (callback) => addSingleArgIpcListener('update-available', callback),
  onLoadPresetFromTray: (callback) => addSingleArgIpcListener('load-preset-from-tray', callback),

  // Compatibility wrapper for existing renderer call sites. Only the channels
  // above may be subscribed from the renderer.
  onIPC: (channel, callback) => {
    if (!ALLOWED_IPC_LISTENER_CHANNELS.has(channel)) {
      throw new Error(`IPC listener channel is not allowed: ${channel}`);
    }
    return addIpcListener(channel, callback);
  },
    
    // Hide application menu
    hideApplicationMenu: () => ipcRenderer.invoke('hide-application-menu'),
    
    // Restore default application menu
    restoreDefaultMenu: () => ipcRenderer.invoke('restore-default-menu'),
    
    // Navigate back to main page
    navigateToMain: () => ipcRenderer.invoke('navigate-to-main'),

    // Feature pages share the same pipeline snapshot and return path.
    openFrequencyResponseMeasurement: (pipelineState, page) =>
      ipcRenderer.invoke('open-frequency-response-measurement', pipelineState, page),
    
    // Get path
    getPath: (name) => ipcRenderer.invoke('getPath', name),
    
    // Join paths (platform-specific)
    joinPaths: (basePath, ...paths) => ipcRenderer.invoke('joinPaths', basePath, ...paths),
    
    // Check if file exists
    fileExists: (filePath) => ipcRenderer.invoke('fileExists', filePath),
    
    // Save pipeline state to file
    savePipelineStateToFile: (pipelineState) => ipcRenderer.invoke('save-pipeline-state-to-file', pipelineState),

    // Send pipeline state for close (synchronous send, no response needed)
    sendPipelineStateForClose: (pipelineState) => ipcRenderer.send('pipeline-state-for-close', pipelineState),

    // Listen for pipeline state request from main process (for window close)
    onRequestPipelineStateForClose: (callback) => {
      return addNoArgIpcListener('request-pipeline-state-for-close', callback);
    },
    
    // Load and save config
    loadConfig: () => ipcRenderer.invoke('load-config'),
    saveConfig: (cfg) => ipcRenderer.invoke('save-config', withoutOpenHomeOwnedConfig(cfg)),
    setMiniPlayerMode: (options) => ipcRenderer.invoke('set-mini-player-mode', options),
    setAlwaysOnTop: (flag) => ipcRenderer.invoke('set-always-on-top', flag),
    // Returns the clean feed state ({ open, visible }); updates follow on onVisualizerFeedState.
    setVisualizerFeedAllowed: (allowed) => ipcRenderer.invoke('set-visualizer-feed-allowed', allowed === true),
    onVisualizerFeedState: (callback) => addSingleArgIpcListener('visualizer-feed-state', callback),
    
    // Signal that the renderer is ready to receive music files
    signalReadyForMusicFiles: () => {
      return ipcRenderer.invoke('renderer-ready-for-music-files');
    },
    
    // Reveal the prepared application (or its startup error).
    signalReadyForPresentation: () => ipcRenderer.send('renderer-ready-for-presentation'),

    // Signal that the renderer is ready to receive update notifications
    signalReadyForUpdates: () => {
      return ipcRenderer.invoke('renderer-ready-for-updates');
    },
    
    // Get update info
    getUpdateInfo: () => {
      return ipcRenderer.invoke('get-update-info');
    },
    
    downloadUpdate: () => ipcRenderer.invoke('download-update'),

    // Force check for updates (used in About dialog)
    forceCheckForUpdates: () => {
      return ipcRenderer.invoke('force-check-for-updates');
    }
  }
);
