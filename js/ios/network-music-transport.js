import { AndroidNetworkMusicTransport } from '../android/network-music-transport.js';
import { networkMusicError } from '../network-music/pwa-connection.js';
import { PwaNetworkMusicTransport } from '../network-music/pwa-transport.js';
import { getIOSBridge } from './bridge.js';
import { getIOSSharedLibrary } from './shared-library.js';
import { isIOSDocumentUri } from './documents.js';
import { didl, didlItem } from '../network-music/upnp/protocol.js';
import { hasSavedIOSUPnPOutput } from './network-output.js';

// SOAP, device descriptions, AVTransport and OpenHome queue semantics are shared
// with Android. Pairing, the iOS library and Keychain sources stay with the PWA transport.
class IOSUpnpDevices extends AndroidNetworkMusicTransport {
  loadShareStatus() {}
  sharingState() { return {}; }
  async readDevice(location, description, isCurrent) {
    if (!this.shareId) this.shareId = (await this.bridge.request('remote.gatewayStatus')).libraryId;
    return super.readDevice(location, description, isCurrent);
  }
  invoke(endpoint, action, args, isCurrent) {
    const address = endpoint.address ?? this.discovery.devices.get(endpoint.deviceId)?.address;
    return super.invoke({ ...endpoint, address }, action, args, isCurrent);
  }
  registerMedia(url) { return this.bridge.request('gateway.register', { url }); }
  async resolveTrack(request) {
    const player = this.discovery.devices.get(request.playerId);
    if (player?.available && request.serverId === 'local' && !request.localPlayback) {
      const catalog = await this.getCatalog();
      const source = await catalog?.repository.getTrackStorageIdentity(request.trackId);
      if (isIOSDocumentUri(source?.fileIdentity) && !['cue-track', 'archive-entry'].includes(source.sourceKind) && source.startFrame == null && source.endFrame == null) {
        const track = await this.openedFile(source.fileIdentity);
        const row = await catalog.repository.getTrack(request.trackId);
        if (!row || this.discovery.devices.get(player.id) !== player || !player.available) throw networkMusicError('unavailable');
        const { uri } = await this.publishFile(this.fileToken(), player.address, track, player.id);
        Object.assign(track, { id: request.trackId, trackId: request.trackId, serverId: 'local', uri, title: row.title || track.title,
          artist: row.artist, album: row.album, duration: row.durationSec });
        track.resources[0].uri = uri;
        track.metadata = didl([didlItem(track)]);
        delete track.path;
        return track;
      }
    }
    return super.resolveTrack(request);
  }
  async sharedSource(uid) {
    const shared = getIOSSharedLibrary(this.windowRef, this.bridge);
    await shared.loadShareStatus();
    return shared.sharedSource(uid);
  }
  async sharedTrack(row, _address, source, parentId) {
    const shared = getIOSSharedLibrary(this.windowRef, this.bridge);
    if (!shared.shareBaseUrl) throw networkMusicError('sharingRequired');
    return shared.sharedTrack(row, shared.shareBaseUrl, source, parentId);
  }
  onDiagnostic(error) { console.debug('iOS UPnP request failed:', error); }
}

export class IOSNetworkMusicTransport extends PwaNetworkMusicTransport {
  constructor(options = {}) {
    super(options);
    const windowRef = options.windowRef ?? globalThis.window;
    this.discoveryStore = options.storage ?? windowRef.localStorage;
    this.supportsManualDevices = true;
    this.supportsGateway = true;
    this.gatewayBridge = options.bridge ?? getIOSBridge(windowRef);
    const directBridge = {
      on: (...args) => this.gatewayBridge.on(...args),
      request: async (name, args) => {
        if (name === 'upnp.search' && args?.enabled !== false && this.requestedDiscovery) {
          const result = await this.gatewayBridge.request(name, args);
          this.sessionDiscoveryApproved = true;
          try { this.discoveryStore?.setItem('effetune.ios.upnp.discovery', 'true'); } catch { /* Session-only permission. */ }
          return result;
        }
        if (name.startsWith('remoteClient.') && args?.playerId) {
          await this.syncEffectsTargets();
          const device = this.direct.discovery.devices.get(args.playerId);
          const origin = this.direct.remoteOrigin(args.playerId);
          args = { ...args, origin: origin || '', address: device?.address || '', descriptorId: this.direct.remoteControls.get(args.playerId)?.id || '' };
        }
        return this.gatewayBridge.request(name, args);
      }
    };
    this.direct = new IOSUpnpDevices({ ...options, windowRef, bridge: directBridge,
      ensureNetworkAccess: ({ request }) => {
        if (request) this.networkRequested = true;
        if (!this.networkRequested && !this.restoreDiscovery && !this.direct.manualDevices.length) throw networkMusicError('permission-required');
      } });
    this.direct.sourceForPlayback = id => this.sources.get(id);
    const paired = this.remoteClient, discovered = this.direct.remoteClient;
    const clientFor = id => this.direct.discovery.devices.has(id) ? discovered : paired;
    const sessions = id => id?.startsWith('ios-effects-') ? discovered : paired;
    this.remoteClient = { ...paired, reauthorizeOnClose: true,
      canManageConnection: id => clientFor(id) === paired,
      getConnection: id => clientFor(id).getConnection(id),
      requestConnection: (id, ...args) => clientFor(id).requestConnection(id, ...args),
      cancelConnectionRequest: async id => (await discovered.cancelConnectionRequest(id)) || paired.cancelConnectionRequest(id),
      connect: id => clientFor(id).connect(id),
      disconnect: id => sessions(id).disconnect(id),
      send: (id, data) => sessions(id).send(id, data),
      onEvent: fn => { const off = [paired.onEvent(fn), discovered.onEvent(fn)]; return () => off.forEach(remove => remove()); }
    };
    this.gatewayRevision = 0;
    this.offSharing = this.gatewayBridge.on('ios-share-unavailable', state => {
      getIOSSharedLibrary(windowRef, this.gatewayBridge).applyShareStatus(state);
      this.emit();
    });
    this.offGateway = this.gatewayBridge.on('ios-gateway-revoked', () => { this.gatewayRevision++; });
    windowRef.document?.removeEventListener('visibilitychange', this.direct.onVisibilityChange);
    windowRef.document?.removeEventListener('visibilitychange', this.onVisible);
    this.onVisible = () => {
      if (windowRef.document.hidden) this.direct.stopPageSearch();
      else void this.networkMusicDiscover(false).catch(error => this.direct.onDiagnostic(error));
    };
    windowRef.document?.addEventListener('visibilitychange', this.onVisible);
    this.gatewayDevices = new Map();
    this.direct.onNetworkMusicState(() => {
      void this.syncEffectsTargets().catch(error => this.direct.onDiagnostic(error));
      const next = new Map(Array.from(this.direct.discovery.devices, ([id, device]) => [id, device.available ? device.address : null]));
      const removed = Array.from(this.gatewayDevices).filter(([id, address]) => address && next.get(id) !== address);
      this.gatewayDevices = next;
      if (removed.length) {
        this.gatewayRevision++;
        for (const [id] of removed) this.direct.pruneFiles(id, { queue: [] });
        void this.gatewayBridge.request('remote.invalidateGateway').catch(error => this.direct.onDiagnostic(error));
      }
      this.emit();
    });
  }

  async syncEffectsTargets() {
    const targets = [];
    for (const [id, endpoint] of this.direct.remoteControls) {
      const origin = this.direct.remoteOrigin(id);
      if (origin) targets.push({ playerId: id, origin, address: endpoint.address, descriptorId: endpoint.id });
    }
    const signature = JSON.stringify(targets);
    if (signature !== (this.effectsTargets ?? '[]')) {
      this.effectsTargets = signature;
      this.targetsSent = this.gatewayBridge.request('remoteClient.targets', { targets }).catch(error => {
        if (this.effectsTargets === signature) this.effectsTargets = undefined;
        throw error;
      });
    }
    return this.targetsSent;
  }

  async networkMusicGetState(options = {}) {
    const [base, devices, permissions, sharing] = await Promise.all([super.networkMusicGetState(), this.direct.networkMusicGetState(),
      this.gatewayBridge.request('remote.gatewayStatus'),
      options.loadSharingFolders && this.loadSharingFolders ? this.loadSharingFolders() : null]);
    const state = sharing ? { ...base, sharing } : base;
    return { ...state, players: [...state.players, ...devices.players], libraries: [...state.libraries, ...devices.libraries],
      manualDevices: devices.manualDevices, gatewayPermissions: { libraries: permissions.libraries === true, players: permissions.players === true } };
  }

  async networkMusicConfigure(request) {
    if (request.gatewayPermissions) {
      this.gatewayRevision++;
      const saved = await this.gatewayBridge.request('remote.setGateway', request.gatewayPermissions);
      this.restoreDiscoveryIntent(saved);
      if (saved.discoveryAdded && !this.closed) await this.direct.networkMusicDiscover(false);
      else if (!this.restoreDiscovery && !this.direct.manualDevices.length) this.direct.stopPageSearch();
      this.emit();
      return this.networkMusicGetState();
    }
    if (!request.manualDevice && !request.subsonic) return super.networkMusicConfigure(request);
    try {
      if (!request.manualDevice) return await super.networkMusicConfigure(request);
      await this.direct.networkMusicConfigure(request);
      return await this.networkMusicGetState();
    } finally { await this.gatewayBridge.request('remote.invalidateGateway'); }
  }

  restoreDiscoveryIntent(status) {
    let saved = false;
    try { saved = this.discoveryStore?.getItem('effetune.ios.upnp.discovery') === 'true'; } catch { /* Session-only permission. */ }
    this.restoreDiscovery = this.sessionDiscoveryApproved || saved || status.libraries === true || status.players === true || hasSavedIOSUPnPOutput(this.discoveryStore);
  }

  async networkMusicDiscover(requestPermission = true) {
    const status = await this.gatewayBridge.request('remote.gatewayStatus');
    this.direct.shareId = status.libraryId;
    this.restoreDiscoveryIntent(status);
    if (requestPermission) this.requestedDiscovery = (this.requestedDiscovery ?? 0) + 1;
    try { await Promise.all([super.networkMusicDiscover(), this.direct.networkMusicDiscover(requestPermission)]); }
    finally { if (requestPermission) this.requestedDiscovery--; }
    return this.networkMusicGetState();
  }

  networkMusicBrowse(request) {
    return this.direct.discovery.devices.has(request.serverId)
      ? this.direct.networkMusicBrowse(request) : super.networkMusicBrowse(request);
  }

  networkMusicResolveTrack(request) {
    return this.direct.discovery.devices.has(request.serverId)
      ? this.direct.networkMusicResolveTrack(request) : super.networkMusicResolveTrack(request);
  }

  networkMusicGetPlayerState(request) {
    return this.direct.discovery.devices.has(request.playerId)
      ? this.direct.networkMusicGetPlayerState(request) : super.networkMusicGetPlayerState(request);
  }

  async networkMusicPlayerCommand(request) {
    if (!this.direct.discovery.devices.has(request.playerId)) return super.networkMusicPlayerCommand(request);
    if (request.isCurrent?.() === false) return { accepted: false };
    if (request.items?.some(item => item.serverId !== 'local' && !this.direct.discovery.devices.has(item.serverId) && !this.sources.has(item.serverId))) throw networkMusicError('gatewayRequired');
    request.onCommit?.();
    return this.direct.networkMusicPlayerCommand(request);
  }

  acceptsLocalLibrary(id) { return this.direct.discovery.devices.has(id); }

  networkMusicPlayFiles(request) {
    if (!this.acceptsLocalLibrary(request.playerId)) return super.networkMusicPlayFiles(request);
    this.direct.networkAccess(true);
    return this.direct.playFiles(request);
  }

  gatewayPlayerAuthorization(id) {
    const version = this.gatewayRevision, address = this.direct.discovery.devices.get(id)?.address;
    return () => {
      const player = this.direct.discovery.devices.get(id);
      return !this.closed && this.gatewayRevision === version && player?.available && player.address === address;
    };
  }

  networkMusicPlaySelection(request) {
    return this.acceptsLocalLibrary(request.playerId) ? this.direct.playSelection(request) : super.networkMusicPlaySelection(request);
  }

  canPlayItem(item, destination) {
    const directSource = this.direct.discovery.devices.has(item.serverId);
    if (this.direct.discovery.devices.has(destination)) return (directSource || item.serverId === 'local' || this.sources.has(item.serverId)) && item.playable !== false;
    if (directSource) return destination === 'local' && item.playable !== false && this.browserProtocols(item.resources)?.length !== 0;
    return super.canPlayItem(item, destination);
  }

  dispose() {
    this.offSharing();
    this.offGateway();
    if (this.effectsTargets && this.effectsTargets !== '[]') {
      void this.gatewayBridge.request('remoteClient.targets', { targets: [] }).catch(error => this.direct.onDiagnostic(error));
    }
    this.direct.dispose();
    super.dispose();
  }
}
