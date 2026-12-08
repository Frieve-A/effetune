import { createAndroidOpenHome } from '../android/openhome.js';
import { isLiveNetworkOutput } from '../network-music/live-protocol.js';
import { parseDidl } from '../network-music/upnp/protocol.js';
import { getIOSBridge, isIOSHost } from './bridge.js';

export function createIOSOpenHome(bridge, win) {
  const native = createAndroidOpenHome({
    request: (name, args) => name === 'network.ensurePermission' ? Promise.resolve() : bridge.request(name, args),
    on: (event, listener) => bridge.on(event, listener)
  }, win);
  // WKWebView uses the shared streaming AudioWorklet for Live Audio Receive.
  const { createLivePcm: _nativeLivePcm, ...api } = native;
  api.onAction = listener => {
    let enabled = true;
    let queue = Promise.resolve();
    const remove = bridge.on('openhome-action', action => {
      queue = queue.then(async () => {
        if (!enabled) return;
        if (action.service === 'AVTransport' && action.action === 'SetAVTransportURI' &&
          isLiveNetworkOutput(action.args.uri, action.args.metadata)) {
          Object.assign(action.args, await bridge.request('openhome.prepareLive', { requestId: action.requestId }));
        } else if (action.args.playbackUrl && action.args.metadata) {
          try {
            const [track] = parseDidl(action.args.metadata);
            if (track?.artwork) action.args.artworkUrl = (await bridge.request('openhome.prepareArtwork', { requestId: action.requestId, url: track.artwork })).playbackUrl;
          } catch { /* Artwork may be missing or refer to another host. The song can still play. */ }
        }
        if (enabled) listener(action);
      }).catch(error => {
        console.debug('iOS network playback request failed', error);
        if (enabled) void api.respond({ requestId: action.requestId, ok: false, error: { code: 'invalid-uri' } }).catch(() => {});
      });
    });
    return () => { enabled = false; remove(); };
  };
  return Object.freeze(api);
}

if (isIOSHost()) window.effetuneIOSOpenHome = createIOSOpenHome(getIOSBridge(), window);
