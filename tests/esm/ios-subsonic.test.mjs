import assert from 'node:assert/strict';
import test from 'node:test';
import { IOS_ORIGIN } from '../../js/ios/bridge.js';
import { PwaNetworkMusicTransport } from '../../js/network-music/pwa-transport.js';
import { isPwaNetworkArtworkUrl, isPwaNetworkMediaUrl } from '../../js/network-music/pwa-connection.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

test('iOS restores a native music source and streams from the authenticated app origin', async () => {
  const source = { id: 'subsonic:test', name: 'Music', url: 'https://music.example/', user: 'listener' };
  const settings = [];
  const window = {
    location: new URL('/effetune.html', IOS_ORIGIN),
    webkit: { messageHandlers: { effetuneIOS: { async postMessage({ command, payload }) {
      settings.push([command, payload]);
      if (command === 'subsonic.list') return { sources: [source] };
      if (command === 'subsonic.remove' || command === 'subsonic.test') return {};
      assert.fail(command);
    } } } }
  };
  await withGlobals({ window }, async () => {
    const api = new PwaNetworkMusicTransport({ windowRef: window, fetchImpl: async (target, options) => {
      const url = new URL(target);
      assert.equal(url.origin, IOS_ORIGIN);
      assert.equal(url.pathname, '/subsonic/getSong');
      assert.deepEqual(Object.fromEntries(url.searchParams), { source: source.id, id: 'Track + 1' });
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.redirect, 'error');
      return Response.json({ 'subsonic-response': {
        status: 'ok', song: { id: 'Track + 1', title: 'Song', contentType: 'audio/flac', coverArt: 'Cover' }
      } });
    } });
    try {
      assert.equal((await api.networkMusicGetState()).sources[0].id, source.id);
      const result = await api.networkMusicResolveTrack({ serverId: source.id, trackId: 'Track + 1', localPlayback: true });
      assert.equal(isPwaNetworkMediaUrl(result.uri), true);
      assert.equal(isPwaNetworkArtworkUrl(result.artwork), true);
      assert.equal(isPwaNetworkMediaUrl(result.uri.replace(IOS_ORIGIN, 'https://unrelated.example')), false);
      assert.equal(isPwaNetworkMediaUrl(result.uri.replace('/subsonic/stream', '/effetune.html')), false);
      await api.networkMusicConfigure({ subsonic: { action: 'test', id: source.id } });
      assert.equal((await api.networkMusicConfigure({ subsonic: { action: 'remove', id: source.id } })).sources.length, 0);
      assert.deepEqual(settings.map(([command]) => command), ['subsonic.list', 'subsonic.test', 'subsonic.remove']);
    } finally { api.dispose(); }
  });
});
