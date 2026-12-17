import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { NetworkMusicHost } from '../../electron/network-music-host.cjs';
import { didl, didlItem, xml } from '../../electron/network-music-upnp.cjs';
import { MAX_VIRTUAL_SEGMENT_PX } from '../../js/ui/library/segmented-virtual-list.js';
import { parseCommentedJSON } from '../../js/utils/parse-commented-json.js';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const html = read('../../effetune.html');
const csp = html.match(/<meta http-equiv="Content-Security-Policy"[^>]+>/)[0];
const artwork = 'http://192.168.1.20/cover.png';
const header = html.slice(html.indexOf('    <div class="title-container"'), html.indexOf('    <div class="main-container">'));
const css = read('../../css/effetune-theme.css') +
  read('../../css/effetune.css').replace('@import url("effetune-theme.css");', '') +
  read('../../css/effetune-mobile.css');

test('real header and sole Player retain their geometry and destination ownership', async () => {
  const discovery = new EventEmitter();
  discovery.close = () => {};
  discovery.devices = new Map([['room', {
    id: 'room', available: true,
    services: new Map(['Playlist', 'Time'].map(name => [`urn:av-openhome-org:service:${name}`, { type: `urn:av-openhome-org:service:${name}:1` }]))
  }]]);
  const ids = Buffer.alloc(8);
  ids.writeUInt32BE(8, 0); ids.writeUInt32BE(9, 4);
  const tracks = [{ id: 8, title: 'Remote song', artist: 'Artist', artwork }, { id: 9, title: 'Next song' }];
  const responses = {
    IdArray: { Array: ids.toString('base64'), Token: '1' }, TransportState: { Value: 'Playing' },
    Id: { Value: '8' }, Repeat: { Value: '0' }, Shuffle: { Value: '0' }, ProtocolInfo: { Value: 'http-get:*:audio/flac:*' },
    ReadList: { TrackList: `<TrackList>${tracks.map(track => `<Entry><Id>${track.id}</Id><Uri>http://192.168.1.20/${track.id}.flac</Uri><Metadata>${xml(didl([didlItem(track)]))}</Metadata></Entry>`).join('')}</TrackList>` },
    IdArrayChanged: { Value: '0' }, Time: { Seconds: '42', Duration: '180' }
  };
  const host = new NetworkMusicHost({
    getCatalog: async () => null, loadConfig: () => ({ networkMusicDeviceId: 'local' }), saveConfig() {},
    discovery, gateway: { close() {} }, invoke: async (_service, action) => responses[action]
  });
  let playerState;
  try { playerState = await host.getPlayerState({ playerId: 'room' }); }
  finally { await host.dispose(); }
  assert.equal(playerState.queue[0].artwork, artwork);
  assert.equal(playerState.queue[0].artworkUrl, undefined);
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../../', import.meta.url)),
      contents: `
        import { AudioPlayerUI } from './js/ui/audio-player/audio-player-ui.js';
        import { StateManager } from './js/ui/audio-player/state-manager.js';
        import { NetworkMusicController } from './js/network-music/controller.js';
        import { NetworkMusicView } from './js/network-music/view.js';
        import { MobileMenu } from './js/ui/mobile-menu.js';
        import { UIManager } from './js/ui-manager.js';
        import { openMusicFile } from './js/electron/presetIntegration.js';
        const commands = [];
        const localFiles = [];
        const notifications = [];
        const messages = [];
        const local = { playbackManager: {}, contextManager: {} };
        local.stateManager = new StateManager(local);
        local.stateManager.updateState({ currentTrackName: 'Local song' });
        const uiManager = window.uiManager = Object.assign(Object.create(UIManager.prototype), {
          audioPlayer: local, layoutMode: { onChange() {}, isMobile: document.body.classList.contains('layout-mobile') },
          t: key => 'JA:' + key, setError: (...args) => notifications.push(args),
          showTransientMessage: (...args) => messages.push(args)
        });
        window.electronAPI = { remoteClient: { getConnection: async () => ({ registered: false }) },
          openPlaybackSelection: async () => ({ accepted: true, kind: 'files', descriptors: [{ path: 'song.flac' }] }) };
        window.electronIntegration = { isElectronEnvironment: () => true, openMusicFile: () => openMusicFile(true) };
        uiManager.audioManager = { isAndroid: false };
        local.loadFiles = (files, append) => localFiles.push({ files, append });
        local.ui = new AudioPlayerUI(local);
        local.ui.createPlayerUI();
        const container = local.ui.container;
        const api = {
          networkMusicGetPlayerState: async () => (${JSON.stringify(playerState)}),
          networkMusicPlayerCommand: async request => commands.push(request),
          networkMusicPlayFiles: async request => commands.push(request)
        };
        const controller = uiManager.networkMusic = new NetworkMusicController({ api, uiManager });
        controller.applyState({ players: [{ id: 'room', name: 'Living room' }], libraries: [], sharing: {} });
        const view = uiManager.networkMusicView = new NetworkMusicView({ controller, uiManager });
        view.mount();
        UIManager.prototype.initOpenMusicButton.call(uiManager);
        if (uiManager.layoutMode.isMobile) {
          uiManager.mobileMenu = new MobileMenu(uiManager);
          uiManager.mobileMenu.open();
        }
        window.fixture = { local, controller, view, commands, localFiles, notifications, messages, api, container };
      `
    },
    // Generated by the Android asset build, so it does not exist in the source tree.
    external: ['./remote-music-protocol.js'],
    bundle: true, write: false, format: 'iife', platform: 'browser'
  });
  const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    for (const width of [1280, 390]) {
      const mobile = width === 390;
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route(artwork, route => route.fulfill({ contentType: 'image/png', body: readFileSync(new URL('../../images/icon_64x64.png', import.meta.url)) }));
      await page.setContent(`<!doctype html><html class="layout-${mobile ? 'mobile' : 'desktop'}"><head>${csp}</head><body class="layout-${mobile ? 'mobile' : 'desktop'}">${header}<div id="mobilePlayerView" class="mobile-player-view"></div><main class="main-container"></main></body></html>`);
      await page.addStyleTag({ content: css });
      await page.locator('#errorDisplay').evaluate(element => { element.textContent = ''; });
      await page.locator('.title-icon').evaluate((element, data) => { element.src = data; },
        `data:image/png;base64,${readFileSync(new URL('../../images/icon_64x64.png', import.meta.url)).toString('base64')}`);
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.evaluate(() => {
        fixture.api.networkMusicDiscover = () => new Promise(resolve => { fixture.completeDiscovery = resolve; });
      });
      await page.locator('.network-refresh-button').click();
      assert.deepEqual(await page.evaluate(() => fixture.messages), [], 'refresh feedback waits for discovery to succeed');
      await page.evaluate(() => fixture.completeDiscovery(fixture.controller.state));
      await page.waitForFunction(() => fixture.messages.length === 1);
      assert.deepEqual(await page.evaluate(() => fixture.messages), [['networkMusic.refreshStarted']]);
      await page.evaluate(() => { fixture.api.networkMusicDiscover = async () => { throw new Error('offline'); }; });
      await page.locator('.network-refresh-button').click();
      await page.waitForFunction(() => fixture.notifications.length === 1);
      assert.deepEqual(await page.evaluate(() => fixture.notifications), [['networkMusic.error', true]]);
      assert.equal(await page.evaluate(() => fixture.messages.length), 1, 'failed discovery must not show success feedback');
      await page.evaluate(() => { fixture.notifications.length = 0; });
      if (mobile) {
        await page.getByRole('menuitem', { name: 'JA:menu.file.openMusicFile' }).click();
        await page.evaluate(() => uiManager.mobileMenu.open());
      } else await page.locator('#openMusicButton').click();
      await page.waitForFunction(() => fixture.localFiles.length === 1);
      assert.deepEqual(await page.evaluate(() => fixture.localFiles), [{ files: [{ path: 'song.flac' }], append: false }]);
      await page.selectOption('.network-playback-target select', 'room');
      await page.waitForFunction(() => document.querySelector('.track-name')?.textContent === 'Artist - Remote song');
      assert.deepEqual(await page.evaluate(() => fixture.commands), [], 'selecting a destination must not start playback');
      assert.equal(await page.evaluate(() => fixture.localFiles.length), 1);
      const renamedPlayer = await page.evaluate(() => {
        const { controller, view, commands } = fixture;
        const playback = view.playbackAdapter;
        const state = controller.playerStates.get('room');
        const generation = controller.playerGeneration;
        const commandCount = commands.length;
        controller.applyState({ ...controller.state, players: [{ ...controller.selectedPlayer, name: 'Bedroom PC' }] });
        return {
          selectedId: controller.selectedPlayerId,
          samePlayback: view.playbackAdapter === playback,
          sameState: controller.playerStates.get('room') === state,
          sameGeneration: controller.playerGeneration === generation,
          commandCountUnchanged: commands.length === commandCount
        };
      });
      assert.deepEqual(renamedPlayer, { selectedId: 'room', samePlayback: true, sameState: true,
        sameGeneration: true, commandCountUnchanged: true });
      assert.equal(await page.locator('.network-playback-target option:checked').textContent(), 'Bedroom PC');
      assert.equal(await page.locator('.network-effects').isVisible(), false);
      assert.equal(await page.locator('.network-playback-target option[value="local"]').textContent(), 'JA:networkMusic.local');
      if (!mobile) await page.evaluate(() => fixture.local.ui.setDesktopQueueExpanded(true));
      await page.waitForFunction(() => document.querySelector('.player-artwork-image')?.naturalWidth > 0);
      assert.equal(await page.locator('.player-artwork-image').getAttribute('src'), artwork);
      assert.equal(await page.locator('.player-artwork-image').isVisible(), true);
      await page.evaluate(() => {
        fixture.controller.playerStates.get('room').position = 58;
        fixture.controller.emit();
      });
      assert.equal(await page.locator('.time-display').innerText(), '00:58 / 03:00');
      assert.ok(Math.abs(Number(await page.locator('.seek-bar').inputValue()) - 58 / 180 * 100) < 0.1);
      assert.equal(await page.locator('.audio-player').count(), 1);
      assert.equal(await page.locator('.network-transport, .network-queue').count(), 0);
      assert.equal(await page.evaluate(() => fixture.local.ui.container === fixture.container), true);
      assert.equal(await page.locator('.audio-player').isVisible(), true);
      assert.equal(await page.locator('#openMusicButton').isEnabled(), true);
      const geometry = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
        const title = document.createRange();
        title.selectNode(document.querySelector('h1').firstChild);
        return { select: rect('.network-playback-target select'), refresh: rect('.network-refresh-button'), open: rect('#openMusicButton'), heading: title.getBoundingClientRect().toJSON() };
      });
      if (process.env.NETWORK_MUSIC_SCREENSHOT_DIR) {
        await page.screenshot({ path: `${process.env.NETWORK_MUSIC_SCREENSHOT_DIR}/network-player-${width}.png`, fullPage: true });
      }
      assert.ok(geometry.select.left >= 0 && geometry.open.right <= width);
      assert.equal(geometry.refresh.height, geometry.select.height);
      assert.equal(geometry.refresh.width, geometry.refresh.height);
      assert.equal(geometry.select.top + geometry.select.height / 2, geometry.refresh.top + geometry.refresh.height / 2);
      assert.ok(geometry.select.right < geometry.refresh.left);
      if (mobile) {
        assert.equal(geometry.open.width, 0);
        assert.ok(geometry.refresh.right <= width);
      } else {
        assert.equal(geometry.select.height, geometry.open.height);
        assert.equal(geometry.select.top + geometry.select.height / 2, geometry.open.top + geometry.open.height / 2);
        assert.ok(geometry.refresh.right < geometry.open.left);
      }
      assert.ok(geometry.heading.bottom <= geometry.select.top || geometry.heading.right <= geometry.select.left,
        'the title and destination controls must not overlap');
      await page.locator('.network-playback-target select').focus();
      await page.keyboard.press('Tab');
      assert.equal(await page.locator('.network-refresh-button').evaluate(element => element === document.activeElement), true);
      assert.equal(await page.locator('.network-playback-target select').getAttribute('title'), 'Bedroom PC — JA:networkMusic.playerDescription');
      assert.equal(await page.locator('.network-playback-target select').getAttribute('aria-label'), 'JA:networkMusic.player');
      assert.equal(await page.locator('.network-effects .pipeline-title, .network-effects form').count(), 0);
      if (mobile) await page.evaluate(() => uiManager.mobileMenu.close());
      await page.locator('.play-pause-button').click();
      if (mobile) {
        await page.evaluate(() => uiManager.mobileMenu.open());
        await page.getByRole('menuitem', { name: 'JA:menu.file.openMusicFile' }).click();
        await page.evaluate(() => uiManager.mobileMenu.open());
      } else await page.locator('#openMusicButton').click();
      await page.waitForFunction(() => fixture.commands.length === 2);
      assert.deepEqual(await page.evaluate(() => fixture.commands.map(command => [command.playerId, command.action || command.operationKind])), [['room', 'pause'], ['room', 'play']]);
      assert.deepEqual(await page.evaluate(() => fixture.commands[1].filePaths), ['song.flac']);
      assert.equal(await page.evaluate(() => fixture.localFiles.length), 1);
      await page.evaluate(() => fixture.local.stateManager.updateState({ currentTrackName: 'Local changed' }));
      assert.equal(await page.locator('.track-name').innerText(), 'Artist - Remote song');
      if (process.env.NETWORK_MUSIC_SCREENSHOT_DIR) {
        await page.screenshot({ path: `${process.env.NETWORK_MUSIC_SCREENSHOT_DIR}/network-player-${width}.png`, fullPage: true });
      }
      await page.selectOption('.network-playback-target select', 'local');
      await page.waitForFunction(() => document.querySelector('.track-name')?.textContent === 'Local changed');
      assert.equal(await page.evaluate(() => fixture.local.ui.container === fixture.container), true);
      await page.selectOption('.network-playback-target select', 'room');
      await page.waitForFunction(() => document.querySelector('.track-name')?.textContent === 'Artist - Remote song');
      await page.evaluate(() => {
        fixture.local.ui.setDesktopQueueExpanded(true);
        fixture.api.networkMusicPlayerCommand = async request => {
          fixture.commands.push(request);
          throw Object.assign(new Error('connection lost'), { code: 'unavailable' });
        };
      });
      if (mobile) await page.evaluate(() => uiManager.mobileMenu.close());
      await page.locator('.player-playlist-item').first().click();
      await page.waitForFunction(() => fixture.notifications.length === 1);
      await page.locator('.next-button').click();
      await page.waitForFunction(() => fixture.notifications.length === 2);
      await page.evaluate(() => { fixture.local.ui.audioPlayer.playNext(); });
      await page.waitForFunction(() => fixture.notifications.length === 3);
      await page.locator('.close-button').click();
      await page.waitForFunction(() => fixture.notifications.length === 4);
      assert.equal(await page.locator('.audio-player').isVisible(), true, 'a failed pause must keep the Player open');
      assert.equal(await page.locator('.close-button').isEnabled(), true);
      assert.deepEqual(await page.evaluate(() => fixture.notifications), Array(4).fill(['networkMusic.error', true]));
      assert.deepEqual(await page.evaluate(() => fixture.commands.slice(-4).map(command => command.action)), ['seekId', 'next', 'next', 'pause']);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});


test('network browsing uses the Music Library shell, rows and gestures while keeping source paging isolated', async () => {
  const tracks = [
    { id: 'one', trackUid: 'one', artwork, title: 'Morning Light', artist: 'The Quartet', album: 'Open Skies', genre: 'Jazz', trackNo: 1, durationSec: 223, resources: [{ protocolInfo: 'http-get:*:audio/flac:*' }] },
    { id: 'two', trackUid: 'two', title: 'Across the Water', artist: 'The Quartet', album: 'Open Skies', genre: 'Jazz', trackNo: 2, durationSec: 187, resources: [{ protocolInfo: 'http-get:*:audio/mpeg:*' }] },
    { id: 'three', trackUid: 'three', title: 'Evening in the City', artist: 'Maya Bennett', album: 'Nightfall', genre: 'Soul', trackNo: 3, durationSec: 264 }
  ];
  const bundle = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../../', import.meta.url)), contents: `
      import { LibraryView } from './js/ui/library/library-view.js';
      import { installDpadNavigation } from './js/ui/dpad-navigation.js';
      import { openDiagnosticDialog } from './js/diagnostics/diagnostic-dialog.js';
      import { AudioPlayerUI } from './js/ui/audio-player/audio-player-ui.js';
      import { NetworkMusicView } from './js/network-music/view.js';
      import { NetworkMusicController } from './js/network-music/controller.js';
      installDpadNavigation(document);
      const tracks = ${JSON.stringify(tracks)};
      const albums = ['First', 'Second', 'Third'].map(name => ({ albumKey: name, name }));
      function catalogPage({ ordinal = 0, limit }, rowAt, totalCount = 3_000) {
        const start = Math.floor(ordinal / limit) * limit;
        const rows = Array.from({ length: Math.min(limit, totalCount - start) }, (_, i) => rowAt(start + i));
        return { rows, pageStartOrdinal: start, totalCount, nextCursor: start + rows.length < totalCount ? 'next-' + (start + rows.length) : null };
      }
      const commands = [], requests = [], notifications = [];
      const uiManager = window.uiManager = { t: key => key, setError: (...args) => notifications.push(args) };
      const manager = {
        createContext: async () => 'context', releaseContext: async () => {},
        getArtworkThumbURL: async uid => tracks.find(track => track.trackUid === uid)?.artwork,
        queryTracks: async () => ({ rows: tracks, totalCount: tracks.length, nextCursor: null }),
        readContextPageAtOrdinal(request) {
          const query = library.getPagedQuery();
          return query.endpoint === 'tracks' ? this.queryTracks(request) : this.queryEntities({ ...request, type: query.entityType });
        },
        queryEntities: async request => {
          if (request.type !== 'folder') return catalogPage(request, i => albums[i] ?? { albumKey: 'album-' + i, name: 'Album ' + i });
          const rows = albums.map(({ name }) => ({ id: name, name, status: 'missing' }));
          return { rows, totalCount: rows.length, nextCursor: null };
        },
        resolveEntityAnchor: async ({ anchor }) => ({ ordinal: anchor.ordinal, rows: albums, totalCount: albums.length }),
        playlists: { openListContext: async () => ({ contextToken: 'picker' }),
          releaseListContext: async () => {}, readListContext: async () => ({ rows: [] }) },
        getCounts: async () => ({ tracks: tracks.length, folders: 1 }), getTrack: async id => tracks.find(track => track.id === id),
        browseFolderChildren: async () => ({ children: [{ name: 'Albums', recursiveTrackCount: 3 }], hasMore: false, nodeExists: true }),
        performSelectionAction: async (...args) => commands.push(args)
      };
      const library = new LibraryView({ manager, uiManager });
      library.currentView = 'tracks';
      library.detail = { type: 'folderNode', folderId: 'music', path: '', title: 'Studio' };
      library.mount();
      const api = { networkMusicBrowse: async request => {
        requests.push(request);
        const folder = request.objectId === 'albums' ? { id: 'live', title: 'Live' } : { id: 'albums', title: 'Albums' };
        return { items: [{ ...folder, isContainer: true }, ...tracks], total: 4 };
      } };
      const controller = uiManager.networkMusic = new NetworkMusicController({ api, uiManager });
      controller.state.libraries = [{ id: 'studio', name: 'Studio', searchSupported: true }, { id: 'no-search', name: 'Archive', searchSupported: false }];
      controller.playItems = async (...args) => commands.push(args);
      const view = uiManager.networkMusicView = new NetworkMusicView({ controller, uiManager });
      view.mount();
      view.attachLibrary(library);
      window.fixture = { library, view, controller, api, manager, tracks, commands, requests, notifications, catalogPage, AudioPlayerUI, NetworkMusicController, openDiagnosticDialog };
    ` }, bundle: true, write: false, format: 'iife', platform: 'browser'
  });
  const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  try {
    for (const [width, height] of [[1280, 900], [390, 900], [740, 320]]) {
      const mobile = width < 1280;
      const page = await browser.newPage({ viewport: { width, height } });
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route(artwork, route => route.fulfill({ contentType: 'image/png', body: readFileSync(new URL('../../images/icon_64x64.png', import.meta.url)) }));
      await page.setContent(`<!doctype html><html class="layout-${mobile ? 'mobile' : 'desktop'}"><body class="view-library layout-${mobile ? 'mobile' : 'desktop'}">${html.slice(html.indexOf('    <div class="title-container"'), html.indexOf('    <script type="module" src="js/startup.js"'))}</body></html>`);
      await page.addStyleTag({ content: css + read('../../css/effetune-library.css') });
      // Supply the host width normally established by the live pipeline layout.
      if (!mobile) await page.locator('body').evaluate(element => { element.style.width = '100%'; element.style.boxSizing = 'border-box'; });
      await page.locator('#errorDisplay').evaluate(element => { element.textContent = ''; });
      await page.locator('.title-icon').evaluate((element, data) => { element.src = data; }, `data:image/png;base64,${readFileSync(new URL('../../images/icon_64x64.png', import.meta.url)).toString('base64')}`);
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await page.waitForFunction(() => fixture.library.pagedState?.phase === 'committed' && document.querySelector('.library-folder-directory-row'));
      if (height === 320) {
        await page.evaluate(() => fixture.library.navigateToView('albums'));
        const firstAlbum = page.locator('.library-main:not(.network-library-main) [data-ordinal="0"] .library-paged-entity-open');
        await firstAlbum.waitFor();
        const tallCard = await firstAlbum.evaluate(button => {
          const { content, pagedGridColumns } = fixture.library;
          const row = button.closest('.library-paged-row');
          const top = content.getBoundingClientRect().top + content.clientTop;
          content.scrollTop += row.getBoundingClientRect().top - top + 12;
          const rect = row.getBoundingClientRect();
          button.focus({ preventScroll: true });
          return { spans: pagedGridColumns > 1 && rect.top < top && rect.bottom > top + content.clientHeight, scroll: content.scrollTop };
        });
        assert.equal(tallCard.spans, true);
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => document.activeElement.closest('.library-paged-row')?.dataset.ordinal === '1');
        assert.equal(await page.evaluate(() => fixture.library.content.scrollTop), tallCard.scroll);
        assert.deepEqual(errors, []);
        await page.close();
        continue;
      }
      await page.evaluate(() => { fixture.library.clearSelection(); fixture.library.refreshPagedSelectionState(); });
      async function metrics(selector, { visible = false } = {}) {
        const snapshot = await page.waitForFunction(({ selector, visible }) => {
          const element = document.querySelector(selector);
          if (!element) return null;
          const height = element.getBoundingClientRect().height;
          const style = getComputedStyle(element);
          if (visible && (height <= 0 || style.visibility !== 'visible')) return null;
          return { height, font: style.font, padding: style.padding, grid: style.gridTemplateColumns, background: style.background, border: style.border };
        }, { selector, visible });
        return snapshot.jsonValue();
      }
      await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
      const original = {};
      for (const selector of ['.library-header', '.library-search', '.library-paged-row', '.library-folder-directory-row']) original[selector] = await metrics(`.library-main:not(.network-library-main) ${selector}`);
      const localMain = page.locator('.library-main:not(.network-library-main)');
      const localCovers = localMain.locator('.library-track-artwork');
      assert.equal(await localCovers.count(), mobile ? tracks.length : 0);
      if (mobile) {
        await localCovers.first().scrollIntoViewIfNeeded();
        await localCovers.first().locator('img').waitFor({ timeout: 3000 });
        assert.equal(await localCovers.first().locator('img').getAttribute('src'), artwork);
        assert.equal((await localCovers.first().boundingBox()).height, 42);
        await localMain.locator('.library-content').evaluate(element => { element.scrollTop = 0; });
      }
      async function checkCatalogPageJump(ordinal, columns) {
        const visible = await page.evaluate(async ({ ordinal, columns }) => {
          const { library } = fixture;
          const grid = library.content.querySelector('.library-paged-grid');
          const height = parseFloat(grid.querySelector('.library-paged-row').style.height);
          const targetTop = grid.offsetTop + ordinal / columns * height;
          library.content.scrollTop = targetTop;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          await library.pagedController.viewportRequestPromise;
          const row = library.content.querySelector('[data-ordinal="' + ordinal + '"]');
          return [library.content.scrollTop - targetTop, library.pagedViewportOrdinal, row?.dataset.ordinal];
        }, { ordinal, columns });
        assert.deepEqual(visible, [0, ordinal, String(ordinal)]);
        const row = localMain.locator(`[data-ordinal="${ordinal}"]`);
        await (columns > 1 ? row.locator('.library-paged-entity-open') : row).press('ArrowDown');
        await page.waitForFunction(expected => document.activeElement.closest('.library-paged-row')?.dataset.ordinal === String(expected), ordinal + columns);
      }
      async function checkKeyboardScroll(content, targetSelector, sourceSelector) {
        for (const [key, placement] of [['ArrowDown', 'visible'], ['ArrowDown', 'below'], ['ArrowUp', 'above']]) {
          const expected = await content.evaluate(async (viewport, { targetSelector, placement }) => {
            const target = viewport.querySelector(targetSelector).closest('.library-paged-row');
            const rect = target.getBoundingClientRect();
            const top = viewport.getBoundingClientRect().top + viewport.clientTop;
            const overshoot = placement === 'below' ? Math.ceil(rect.height) : placement === 'above' ? -12 : 0;
            const desiredTop = placement === 'above' ? -12 :
              viewport.clientHeight - rect.height + (placement === 'below' ? overshoot : -12);
            viewport.scrollTop += rect.top - top - desiredTop;
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return viewport.scrollTop + overshoot;
          }, { targetSelector, placement });
          await content.locator(sourceSelector(key)).evaluate(el => el.focus({ preventScroll: true }));
          await page.keyboard.press(key);
          await page.waitForFunction(selector => document.activeElement.matches(selector), targetSelector);
          const after = await content.evaluate(viewport => viewport.scrollTop);
          assert.ok(Math.abs(after - expected) <= 1, `${targetSelector} ${placement}: expected ${expected}, got ${after}`);
        }
      }
      const originalContent = await localMain.locator('.library-content').boundingBox();
      const originalStatus = await localMain.locator('.library-status').boundingBox();
      await page.evaluate(() => { fixture.view.localPlaybackNotice.hidden = false; });
      const notice = await localMain.locator('.library-message').boundingBox();
      const contentWithNotice = await localMain.locator('.library-content').boundingBox();
      assert.equal((await metrics('.library-main:not(.network-library-main) .library-header')).height, original['.library-header'].height);
      assert.ok(Math.abs(contentWithNotice.y - originalContent.y - notice.height) < 1);
      assert.ok(Math.abs(originalContent.height - contentWithNotice.height - notice.height) < 1);
      assert.deepEqual(await localMain.locator('.library-status').boundingBox(), originalStatus);
      await page.evaluate(() => { fixture.view.localPlaybackNotice.hidden = true; });
      assert.deepEqual(await localMain.locator('.library-content').boundingBox(), originalContent);
      const librarySelect = await page.locator('.library-source select').boundingBox();
      if (mobile) {
        const tracksTab = await page.locator('.library-local-nav [data-view="tracks"]').boundingBox();
        const albumsTab = await page.locator('.library-local-nav [data-view="albums"]').boundingBox();
        assert.ok(tracksTab.x >= librarySelect.x + librarySelect.width);
        assert.ok(albumsTab.x + albumsTab.width <= width, 'Tracks and Albums must be visible beside the source before scrolling');
      } else {
        const librarySearch = await page.locator('.library-main:not(.network-library-main) .library-search').boundingBox();
        assert.equal(librarySelect.y, librarySearch.y);
        assert.equal(librarySelect.height, librarySearch.height);
        const refresh = await page.locator('.network-refresh-button').boundingBox();
        const libraryRefresh = await page.locator('.library-main:not(.network-library-main) .library-rescan').boundingBox();
        assert.equal(refresh.width, refresh.height);
        assert.equal(libraryRefresh.width, libraryRefresh.height);
        assert.equal(await page.locator('.network-refresh-button svg').evaluate(element => element.outerHTML),
          await page.locator('.library-main:not(.network-library-main) .library-rescan svg').evaluate(element => element.outerHTML));
        assert.equal((await metrics('.network-refresh-button')).background,
          (await metrics('.library-main:not(.network-library-main) .library-rescan')).background);
        await page.locator('.network-refresh-button').hover();
        await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
        const refreshHover = (await metrics('.network-refresh-button')).background;
        await page.locator('.library-main:not(.network-library-main) .library-rescan').hover();
        assert.equal(refreshHover, (await metrics('.library-main:not(.network-library-main) .library-rescan')).background);
        await page.mouse.move(0, 0);
      }
      const screenshot = async name => {
        if (process.env.NETWORK_MUSIC_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.NETWORK_MUSIC_SCREENSHOT_DIR}/${name}-${width}.png`, fullPage: true });
      };
      await screenshot('library-local');
      if (process.env.NETWORK_MUSIC_SCREENSHOT_DIR) {
        await page.evaluate(() => {
          fixture.library.pagedController.toggleSelection('one', true, { ordinal: 0 });
          fixture.library.setPagedMobileSelectionActive(true);
          fixture.library.refreshPagedSelectionState();
        });
        await screenshot('library-local-selected');
        await page.evaluate(() => { fixture.library.clearSelection(); fixture.library.refreshPagedSelectionState(); });
      }
      if (!mobile) {
        const folder = localMain.locator('.library-folder-directory-row').first();
        await folder.press('Enter');
        await page.waitForFunction(() => fixture.library.detail?.path === 'Albums' && fixture.library.pagedState?.phase === 'committed');
        await localMain.locator('.library-content').press('Backspace');
        await page.waitForFunction(() => fixture.library.detail?.path === '' && fixture.library.pagedState?.phase === 'committed');
        await page.locator('.library-local-nav [data-view="folders"]').click();
        // Missing folders have three actions. Keep their lines consistent across font metrics.
        await page.addStyleTag({ content: '.library-main:not(.network-library-main) .library-paged-folder-actions button { flex-basis: 100% }' });
        const folderPart = (id, part) => `[data-entity-id="${id}"] .library-paged-folder-${part}`;
        await localMain.locator(folderPart('First', 'main')).focus();
        assert.ok(await page.evaluate(() => fixture.library.pagedGridColumns > 1));
        for (const [key, id, part] of [
          ['ArrowRight', 'Second', 'main'],
          ['ArrowLeft', 'First', 'main'],
          ['ArrowDown', 'First', 'rescan'],
          ['ArrowRight', 'Second', 'rescan'],
          ['ArrowLeft', 'First', 'rescan'],
          ['ArrowUp', 'First', 'reconnect'],
          ['ArrowUp', 'First', 'main']
        ]) {
          await page.keyboard.press(key);
          await page.waitForFunction(selector => document.activeElement.matches(selector), folderPart(id, part));
        }
        await page.locator('.library-local-nav [data-view="albums"]').click();
        const secondAlbum = localMain.locator('[data-entity-id="Second"] .library-paged-entity-open');
        const firstAlbum = localMain.locator('[data-entity-id="First"] .library-paged-entity-open');
        await firstAlbum.waitFor();
        const columns = await page.evaluate(() => fixture.library.pagedGridColumns);
        const albumButton = ordinal => `[data-ordinal="${ordinal}"] .library-paged-entity-open`;
        await checkKeyboardScroll(localMain.locator('.library-content'), albumButton(3 * columns),
          key => albumButton(key === 'ArrowUp' ? 4 * columns : 2 * columns));
        await checkCatalogPageJump(200 * columns, columns);
        const rowHeight = await localMain.locator('.library-paged-row').first().evaluate(row => parseFloat(row.style.height));
        const rowsPerSegment = Math.floor(MAX_VIRTUAL_SEGMENT_PX / rowHeight);
        await page.evaluate(() => {
          const { library, manager, catalogPage } = fixture;
          const queryEntities = manager.queryEntities;
          fixture.openWheelAlbumCatalog = async count => {
            manager.queryEntities = async request => request.type === 'album'
              ? { ...catalogPage(request, ordinal => ({ albumKey: 'large-' + ordinal, name: 'Large album ' + ordinal }), count),
                  totalCount: request.ordinal === undefined ? { pending: true } : count }
              : queryEntities(request);
            manager.getContextCount = async () => count;
            library.navigateToView('tracks');
            await library.pagedRenderReady;
            library.navigateToView('albums');
            await library.pagedRenderReady;
          };
          fixture.restoreAlbumQueries = () => {
            manager.queryEntities = queryEntities;
            delete manager.getContextCount;
          };
        });
        const content = localMain.locator('.library-content');
        async function checkAlbumWheel(count, beforeRow, steps) {
          await page.evaluate(count => fixture.openWheelAlbumCatalog(count), count);
          await page.waitForFunction(count => fixture.library.pagedState?.totalCount === count, count);
          await content.evaluate((viewport, { beforeRow, rowHeight }) => {
            viewport.scrollTop = viewport.querySelector('.library-paged-grid').offsetTop + beforeRow * rowHeight + Math.floor(rowHeight / 2);
          }, { beforeRow, rowHeight });
          await page.waitForFunction(ordinal => fixture.library.pagedViewportOrdinal === ordinal &&
            fixture.library.content.querySelector(`[data-ordinal="${ordinal}"]`), beforeRow * columns);
          const visibleOffset = await content.evaluate((viewport, ordinal) =>
            viewport.querySelector(`[data-ordinal="${ordinal}"]`).getBoundingClientRect().top - viewport.getBoundingClientRect().top,
          beforeRow * columns);
          const bounds = await content.boundingBox();
          await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
          let gridRow = beforeRow;
          for (const rows of steps) {
            const previous = await content.evaluate(viewport => viewport.scrollTop);
            await page.mouse.wheel(0, rows * rowHeight);
            await page.waitForFunction(previous => fixture.library.content.scrollTop !== previous, previous);
            const [ordinal, offset] = await content.evaluate(async viewport => {
              await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              await fixture.library.pagedController.viewportRequestPromise;
              const ordinal = fixture.library.pagedViewportOrdinal;
              const row = viewport.querySelector(`[data-ordinal="${ordinal}"]`);
              return [ordinal, row?.getBoundingClientRect().top - viewport.getBoundingClientRect().top];
            });
            gridRow += rows;
            assert.equal(ordinal, gridRow * columns, `Album paging must retain logical position across a ${rows}-row wheel step`);
            assert.ok(Math.abs(offset - visibleOffset) <= 1, `Album paging shifted the first visible card from ${visibleOffset}px to ${offset}px`);
          }
        }
        await checkAlbumWheel(3_000, Math.floor(200 / columns) - 8, [4, 8, -5, -7]);
        await checkAlbumWheel((2 * rowsPerSegment + 240) * columns, 2 * rowsPerSegment - 6, [8, 2, 20, 20, -3, -20, -20, -8]);
        const beforeResize = await page.evaluate(() => fixture.library.pagedViewportOrdinal);
        await page.setViewportSize({ width: 1040, height });
        await page.waitForFunction(columns => fixture.library.pagedGridColumns !== columns, columns);
        const resized = await content.evaluate(async (viewport, ordinal) => {
          await fixture.library.pagedController.viewportRequestPromise;
          const card = viewport.querySelector(`[data-ordinal="${ordinal}"]`)?.getBoundingClientRect();
          const bounds = viewport.getBoundingClientRect();
          return { first: fixture.library.pagedViewportOrdinal, columns: fixture.library.pagedGridColumns,
            visible: Boolean(card && card.top < bounds.bottom && card.bottom > bounds.top) };
        }, beforeResize);
        assert.equal(resized.first, beforeResize - beforeResize % resized.columns, 'Resizing must keep the visible album in its new row');
        assert.equal(resized.visible, true);
        await page.setViewportSize({ width, height });
        await page.waitForFunction(columns => fixture.library.pagedGridColumns === columns, columns);
        await page.evaluate(async () => {
          fixture.restoreAlbumQueries();
          fixture.library.navigateToView('tracks');
          await fixture.library.pagedRenderReady;
          fixture.library.navigateToView('albums');
          await fixture.library.pagedRenderReady;
        });
        await firstAlbum.waitFor();
        await localMain.locator('.library-content').evaluate(content => { content.scrollTop = 0; });
        await page.evaluate(() => { document.documentElement.dir = 'rtl'; });
        assert.ok((await firstAlbum.boundingBox()).x > (await secondAlbum.boundingBox()).x);
        await firstAlbum.press('ArrowLeft');
        await page.waitForFunction(() => document.activeElement.closest('.library-paged-row')?.dataset.entityId === 'Second');
        await page.evaluate(() => { document.documentElement.dir = 'ltr'; });
        await secondAlbum.press('Enter');
        const detailRow = localMain.locator('.library-paged-row[data-track-id]').first();
        await detailRow.waitFor();
        await localMain.locator('.library-paged-add-playlist').click();
        await page.locator('.library-playlist-picker-search').press('Escape');
        assert.equal(await page.evaluate(() => fixture.library.detail.key), 'Second');
        assert.equal(await page.locator('.library-playlist-menu').count(), 0);
        await localMain.locator('.library-search').fill('Morning');
        await page.waitForFunction(() => fixture.library.searchQuery === 'Morning' && fixture.library.pagedState?.phase === 'committed');
        await page.locator('#settingsMenuButton').focus();
        await page.evaluate(() => fixture.openDiagnosticDialog({ collect: async () => ({ summary: 'Ready', text: '' }) }));
        await page.keyboard.press('Backspace');
        assert.equal(await page.locator('.diagnostic-dialog').count(), 0);
        assert.deepEqual(await page.evaluate(() => [
          fixture.library.detail?.key, fixture.library.searchQuery, document.activeElement.id
        ]), ['Second', 'Morning', 'settingsMenuButton']);
        await detailRow.press('Backspace');
        await page.waitForFunction(() => !fixture.library.detail && fixture.library.pagedState?.phase === 'committed');
        assert.equal(await localMain.locator('.library-search').inputValue(), 'Morning');
        await localMain.locator('.library-search').press('Escape');
        await secondAlbum.press('Enter');
        await detailRow.waitFor();
        await detailRow.press('Backspace');
        await page.waitForFunction(() => document.activeElement.closest('.library-paged-row')?.dataset.entityId === 'Second');
        await page.evaluate(() => {
          fixture.manager.queryTracks = async request => fixture.catalogPage(request, i => ({ trackUid: String(i), title: 'Track ' + i }));
          fixture.library.navigateToView('tracks');
        });
        await localMain.locator('[data-track-id="0"]').focus();
        await page.evaluate(() => {
          const { library } = fixture;
          library.content.scrollTop = library.content.querySelector('.library-paged-grid').offsetTop + 40 * library.getTrackRowHeight();
        });
        await page.waitForFunction(() => document.activeElement.dataset.trackId === '40' && document.activeElement.tabIndex === 0);
        const controlEdge = await page.evaluate(() => {
          const { content } = fixture.library;
          const row = document.activeElement;
          const top = content.getBoundingClientRect().top + content.clientTop;
          content.scrollTop += row.getBoundingClientRect().bottom - top - 2;
          const checkbox = row.querySelector('.library-paged-select').getBoundingClientRect();
          return { clipped: checkbox.bottom <= top, scroll: content.scrollTop + checkbox.top - top };
        });
        assert.equal(controlEdge.clipped, true);
        await page.keyboard.press('ArrowRight');
        assert.equal(await localMain.locator('[data-track-id="40"] .library-paged-select:focus').count(), 1);
        assert.ok(Math.abs(await localMain.locator('.library-content').evaluate(el => el.scrollTop) - controlEdge.scroll) <= 1);
        await checkCatalogPageJump(2_000, 1);
      }
      await page.selectOption('.library-source select', 'studio');
      await page.waitForFunction(() => fixture.view.libraryRows?.length === 3);
      const renamedLibrary = await page.evaluate(() => {
        const { controller, view, requests } = fixture;
        const location = controller.libraryLocations.get('studio');
        const rows = view.libraryRows;
        const generation = controller.libraryGeneration;
        const requestCount = requests.length;
        controller.applyState({ ...controller.state,
          libraries: controller.state.libraries.map(library => library.id === 'studio'
            ? { ...library, name: 'Studio PC' } : library) });
        return {
          selectedId: controller.selectedLibraryId,
          sameLocation: controller.libraryLocations.get('studio') === location,
          sameRows: view.libraryRows === rows,
          sameGeneration: controller.libraryGeneration === generation,
          requestCountUnchanged: requests.length === requestCount
        };
      });
      assert.deepEqual(renamedLibrary, { selectedId: 'studio', sameLocation: true, sameRows: true,
        sameGeneration: true, requestCountUnchanged: true });
      assert.equal(await page.locator('.library-source option:checked').textContent(), 'Studio PC');
      assert.equal(await page.locator('.library-source option[value="local"]').textContent(), 'This device');
      await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished)));
      for (const selector of ['.library-header', '.library-search', '.library-paged-row', '.library-folder-directory-row']) {
        const actual = await metrics(`.network-library-main ${selector}`);
        if (selector === '.library-folder-directory-row') { delete actual.grid; delete original[selector].grid; } // Network containers do not expose recursive track counts.
        assert.deepEqual(actual, original[selector], `${selector} must share the existing Library presentation at ${width}px`);
      }
      const covers = page.locator('.network-library-main .library-track-artwork');
      assert.equal(await covers.count(), mobile ? tracks.length : 0);
      if (mobile) {
        assert.equal(await covers.first().locator('img').getAttribute('src'), artwork);
        assert.equal((await covers.first().boundingBox()).width, 42);
      }
      assert.equal(await page.locator('.network-library-main .library-track-title-text').allTextContents().then(items => items.join('|')), tracks.map(track => track.title).join('|'));
      assert.equal(await page.locator('.network-library-row, .network-library-title, .network-library-header').count(), 0);
      await screenshot('library-network');
      const row = page.locator('.network-library-main .library-paged-row').first();
      if (mobile) {
        await row.click();
        assert.equal(await page.evaluate(() => fixture.commands.length), 1);
        await row.dispatchEvent('touchstart');
        await page.waitForFunction(() => fixture.library.root.classList.contains('mobile-selection-mode'));
        await row.dispatchEvent('touchend');
      } else {
        await row.click();
        assert.equal(await page.evaluate(() => fixture.commands.length), 0);
      }
      assert.equal(await row.getAttribute('aria-selected'), 'true');
      await screenshot('library-network-selected');
      await row.locator('.library-paged-row-more').click();
      await page.locator('.library-context-menu button').nth(1).click();
      assert.equal(await page.evaluate(() => fixture.commands.at(-1)[1]), 'playNext');
      await page.locator('.network-library-main .library-paged-queue').click();
      assert.equal(await page.evaluate(() => fixture.commands.at(-1)[1]), 'queue');
      const shortcutStart = await page.evaluate(() => fixture.commands.length);
      for (const shortcut of ['Control+Enter', 'Meta+Enter', 'Shift+Enter', 'Control+Shift+Enter', 'Meta+Shift+Enter', 'Enter']) {
        await row.press(shortcut);
      }
      await page.waitForFunction(start => fixture.commands.length === start + 6, shortcutStart);
      assert.deepEqual(await page.evaluate(start => fixture.commands.slice(start).map(command => command[1]), shortcutStart),
        ['queue', 'queue', 'playNext', 'queue', 'queue', 'play'], 'modified Enter must never replace the queue with immediate playback');
      await page.evaluate(() => {
        fixture.controller.selectedPlayerId = 'room';
        fixture.controller.playerStates.set('room', { protocolInfo: 'http-get:*:audio/mpeg:*' });
        fixture.view.updateLibraryTrackActions();
      });
      assert.equal(await row.getAttribute('aria-disabled'), null);
      assert.equal(await row.locator('.library-paged-select').isDisabled(), true);
      assert.equal(await page.locator('.network-library-main .library-paged-play').isDisabled(), true);
      await page.evaluate(() => {
        fixture.library.root.classList.remove('mobile-selection-mode');
        fixture.notifications.length = 0;
      });
      const commandCount = await page.evaluate(() => fixture.commands.length);
      if (mobile) {
        await row.dispatchEvent('touchstart');
        await row.dispatchEvent('touchend');
        await row.click();
      }
      else await row.dblclick();
      assert.equal(await page.evaluate(() => fixture.notifications.length), 1);
      await row.press('Enter');
      assert.equal(await page.evaluate(() => fixture.notifications.length), 2);
      await row.locator('.library-paged-row-more').click();
      await page.locator('.library-context-menu button').first().click();
      assert.deepEqual(await page.evaluate(() => fixture.notifications), Array(3).fill(['networkMusic.unsupported', true]));
      assert.equal(await page.evaluate(() => fixture.commands.length), commandCount);
      if (mobile) {
        await page.evaluate(() => {
          fixture.tracks.forEach(track => { track.playable = false; });
          fixture.view.updateLibraryTrackActions();
        });
        const playAlbum = page.locator('.network-library-main .library-paged-play');
        assert.equal(await playAlbum.isEnabled(), true);
        await playAlbum.click();
        await page.waitForFunction(() => fixture.notifications.length === 4);
        assert.equal(await page.evaluate(() => fixture.commands.length), commandCount);
        await page.evaluate(() => fixture.tracks.forEach(track => { delete track.playable; }));
      }
      await page.evaluate(() => { fixture.controller.selectedPlayerId = 'local'; fixture.view.updateLibraryTrackActions(); });
      await page.evaluate(mobile => {
        fixture.library.root.classList.toggle('mobile-selection-mode', mobile);
        fixture.view.selectLibraryTrack(1, true, { exclusive: true });
      }, mobile);
      await page.locator('.network-library-main .library-folder-directory-row').click();
      await page.waitForFunction(() => document.querySelector('.network-library-main h2')?.textContent === 'Albums');
      await page.evaluate(() => fixture.view.selectLibraryTrack(0, true, { exclusive: true }));
      await page.locator('.network-library-main .library-folder-directory-row').press('Enter');
      await page.waitForFunction(() => document.querySelector('.network-library-main h2')?.textContent === 'Live');
      const focusedTrack = () => page.evaluate(() => document.activeElement === fixture.view.libraryRows[0].row);
      const selectedTracks = () => page.evaluate(() => fixture.view.libraryRows.map((_, i) => fixture.view.isLibraryTrackSelected(i)));
      assert.equal(await focusedTrack(), true);
      await page.keyboard.press('Backspace');
      await page.waitForFunction(() => document.querySelector('.network-library-main h2')?.textContent === 'Albums');
      assert.equal(await focusedTrack(), true);
      assert.deepEqual(await selectedTracks(), [true, false, false]);
      await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'BrowserBack', bubbles: true, cancelable: true
      })));
      await page.waitForFunction(() => document.querySelector('.network-library-main h2')?.textContent === 'Studio PC');
      assert.equal(await focusedTrack(), true);
      assert.deepEqual(await selectedTracks(), [false, true, false]);
      assert.equal(await page.evaluate(() => fixture.library.root.classList.contains('mobile-selection-mode')), mobile);
      if (!mobile) {
        const savedScroll = await page.evaluate(async () => {
          const { view, api } = fixture;
          fixture.previousBrowse = api.networkMusicBrowse;
          const items = Array.from({ length: 75 }, (_, index) => ({ ...fixture.tracks[0], id: 'track-' + index }));
          api.networkMusicBrowse = async request => request.objectId === '0'
            ? { items, total: items.length } : fixture.previousBrowse(request);
          await view.renderLibrary();
          view.selectLibraryTrack(40, true, { exclusive: true });
          const { row } = view.libraryRows[40];
          row.focus();
          row.scrollIntoView({ block: 'center' });
          const top = view.libraryContent.scrollTop;
          await view.openLibraryContainer({ id: 'albums', title: 'Albums', isContainer: true });
          items.reverse();
          return top;
        });
        assert.ok(savedScroll > 0);
        await page.keyboard.press('Backspace');
        await page.waitForFunction(() => fixture.view.libraryRows.length === 75);
        assert.deepEqual(await page.evaluate(() => {
          const { view } = fixture;
          const rect = document.activeElement.getBoundingClientRect();
          const viewport = view.libraryContent.getBoundingClientRect();
          return [view.libraryContent.scrollTop, document.activeElement.classList.contains('library-paged-row'),
            document.activeElement.tabIndex, rect.bottom > viewport.top && rect.top < viewport.bottom, view.librarySelection.size];
        }), [savedScroll, true, 0, true, 0]);
        await checkKeyboardScroll(page.locator('.network-library-main .library-content'), '[data-track-id="track-40"]',
          key => `[data-track-id="track-${key === 'ArrowUp' ? 39 : 41}"]`);
        await page.evaluate(() => {
          fixture.api.networkMusicBrowse = fixture.previousBrowse;
          return fixture.view.renderLibrary();
        });
      }
      for (const [index, key] of [[0, 'ArrowUp'], [2, 'ArrowDown']]) {
        assert.equal(await page.evaluate(([index, key]) => {
          const row = fixture.view.libraryRows[index].row;
          row.focus();
          let ownerPrevented;
          document.addEventListener('keydown', event => { ownerPrevented = event.defaultPrevented; }, { once: true });
          row.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
          return ownerPrevented;
        }, [index, key]), false);
      }
      await page.locator('.network-library-main .library-content').focus();
      await page.keyboard.press('/');
      assert.equal(await page.locator('.network-library-main .library-search').evaluate(element => element === document.activeElement), true);
      const search = page.locator('.network-library-main .library-search');
      await page.evaluate(() => Object.assign(fixture.controller.libraryLocations.get('studio'), { start: 99, pageStarts: [0], scrollTop: 100 }));
      await search.fill('Morning');
      await page.waitForFunction(() => fixture.requests.at(-1).query === 'Morning');
      assert.deepEqual(await page.evaluate(() => {
        const location = fixture.controller.libraryLocations.get('studio');
        return [fixture.requests.at(-1).start, location.query, location.pageStarts, location.scrollTop];
      }), [0, 'Morning', [], 0]);
      // Escape invokes Chromium's native search-field clear and its input event.
      await search.press('Escape');
      assert.equal(await search.inputValue(), '');
      await page.waitForFunction(() => !fixture.requests.at(-1).query && fixture.controller.libraryLocations.get('studio').query === '');
      const beforeComposition = await page.evaluate(() => fixture.requests.length);
      await page.evaluate(async () => {
        const input = fixture.view.librarySearch;
        input.value = 'pending';
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        input.value = '朝';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
        await new Promise(resolve => setTimeout(resolve, 150));
      });
      assert.equal(await page.evaluate(() => fixture.requests.length), beforeComposition, 'IME must cancel the pending debounce and never submit an intermediate value');
      await search.dispatchEvent('compositionend', { data: '朝' });
      await page.waitForFunction(() => fixture.requests.at(-1).query === '朝');
      assert.equal(await page.evaluate(() => fixture.requests.length), beforeComposition + 1);
      const beforeSourceChange = await page.evaluate(() => fixture.requests.length);
      await page.evaluate(async () => {
        fixture.view.librarySearch.value = 'uncommitted';
        fixture.view.librarySearch.dispatchEvent(new InputEvent('input', { bubbles: true }));
        fixture.controller.selectLibrary('local');
        await new Promise(resolve => setTimeout(resolve, 150));
      });
      assert.equal(await page.evaluate(() => fixture.requests.length), beforeSourceChange, 'changing sources must retire the delayed search');
      assert.equal(await page.evaluate(() => fixture.controller.libraryLocations.get('studio').query), '朝');
      await page.selectOption('.library-source select', 'studio');
      await page.waitForFunction(() => fixture.view.libraryRows?.length === 3);
      const pendingFocus = await page.evaluate(async () => {
        const { view, api } = fixture;
        const browse = api.networkMusicBrowse;
        const pending = [];
        api.networkMusicBrowse = () => new Promise((resolve, reject) => pending.push({ resolve, reject }));
        view.libraryRows[0].row.focus();
        const first = view.renderLibrary();
        const parked = document.activeElement === view.libraryContent;
        const second = view.run(() => view.renderLibrary());
        pending[0].resolve({ items: [], total: 0 });
        await first;
        const stillParked = document.activeElement === view.libraryContent;
        pending[1].reject(new Error('offline'));
        await second;
        api.networkMusicBrowse = browse;
        return [parked, stillParked, document.activeElement.matches('.library-paged-retry')];
      });
      assert.deepEqual(pendingFocus, [true, true, true]);
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.activeElement === fixture.view.libraryRows[0]?.row);
      assert.equal(await page.evaluate(async () => {
        const { view } = fixture;
        const request = view.renderLibrary();
        view.librarySearch.focus();
        await request;
        return document.activeElement === view.librarySearch;
      }), true);
      await search.fill('Morning');
      await page.waitForFunction(() => fixture.requests.at(-1).query === 'Morning');
      // A late response from a different source cannot replace the current Library.
      await page.evaluate(() => {
        fixture.api.networkMusicBrowse = () => new Promise(resolve => { fixture.resolveBrowse = resolve; });
        fixture.pendingBrowse = fixture.view.renderLibrary();
      });
      await screenshot('library-network-loading');
      await page.selectOption('.library-source select', 'local');
      await page.evaluate(async () => { fixture.resolveBrowse({ items: [], total: 0 }); await fixture.pendingBrowse; });
      assert.equal(await page.locator('.library-main:not(.network-library-main)').isVisible(), true);
      await page.evaluate(() => { fixture.api.networkMusicBrowse = async () => { throw new Error('offline'); }; });
      await page.selectOption('.library-source select', 'studio');
      await page.waitForFunction(() => document.querySelector('.network-library-main .library-paged-error'));
      await screenshot('library-network-error');
      await page.evaluate(() => { fixture.api.networkMusicBrowse = async () => ({ items: [], total: 0 }); });
      await page.locator('.network-library-main .library-paged-retry').click();
      await page.waitForFunction(() => document.querySelector('.network-library-main .library-empty'));
      await screenshot('library-network-empty');
      // Servers may cap page sizes or omit totals; navigation follows returned entries.
      await page.evaluate(() => {
        Object.assign(fixture.controller.libraryLocations.get('studio'), { query: '', start: 0, pageStarts: [] });
        fixture.requests.length = 0;
        let updateId = 41;
        fixture.api.networkMusicBrowse = async request => {
          fixture.requests.push(request);
          if (request.start >= 3) updateId = 42;
          const tracks = updateId === 41 ? fixture.tracks : [...fixture.tracks].reverse();
          return { updateId, total: 0, items: request.start < 6 ? tracks : [] };
        };
        return fixture.view.renderLibrary();
      });
      assert.deepEqual(await page.evaluate(() => {
        const { view } = fixture;
        view.libraryActionBar.querySelector('.library-paged-select-all').click();
        view.selectLibraryTrack(0, false);
        return [view.librarySelectionAll, [...view.librarySelection]];
      }), [true, [0]]);
      await page.locator('.network-library-main .library-pagination button').last().click();
      await page.waitForFunction(() => fixture.view.libraryUpdateId === 42 && fixture.view.libraryRows.length === 3);
      await page.evaluate(async () => {
        const { view } = fixture;
        view.libraryRows[0].row.focus();
        await view.openLibraryContainer({ id: 'albums', title: 'Albums', isContainer: true });
      });
      await page.keyboard.press('Backspace');
      await page.waitForFunction(() => fixture.controller.libraryLocations.get('studio').start === 3 && fixture.view.libraryRows.length === 3);
      assert.deepEqual(await page.evaluate(() => [fixture.view.librarySelectionAll, [...fixture.view.librarySelection]]), [false, []]);
      await page.locator('.network-library-main .library-pagination button').last().click();
      await page.waitForFunction(() => fixture.requests.at(-1).start === 6);
      assert.equal(await page.locator('.network-library-main .library-pagination button').last().isDisabled(), true);
      await page.locator('.network-library-main .library-pagination button').first().click();
      await page.waitForFunction(() => fixture.requests.at(-1).start === 3);
      await page.selectOption('.library-source select', 'no-search');
      await page.waitForFunction(() => fixture.view.librarySearch.parentElement.hidden);
      assert.equal(await page.locator('.network-library-main .library-search').isVisible(), false);
      assert.equal(await page.locator('.network-library-main .library-sort-button').count(), 0);
      assert.equal(await page.locator('.network-library-nav button').count(), 0);
      // Rich sources advertise their catalog views; generic servers keep their native hierarchy.
      await page.evaluate(() => {
        const views = ['tracks', 'albums', 'artists', 'genres', 'subfolders', 'files', 'folders', 'recent', 'playlists'];
        const types = { albums: 'album.musicAlbum', artists: 'person.musicArtist', genres: 'genre.musicGenre',
          subfolders: 'storageFolder', folders: 'storageFolder', playlists: 'playlistContainer' };
        fixture.entities = Object.fromEntries(Object.entries(types).map(([view, type]) => [view, {
          id: `${view}-one`, title: view === 'albums' ? 'Open Skies' : view === 'folders' ? 'Studio' : view,
          isContainer: true, upnpClass: `object.container.${type}`, trackCount: 3, artist: 'The Quartet',
          ...(view === 'folders' ? { treeObjectId: 'folders-one', flatObjectId: 'folder-flat' } : {})
        }]));
        fixture.controller.state.libraries.push({ id: 'rich', name: 'Studio catalog', searchSupported: true,
          browseViews: views.map(id => ({ id, objectId: id })),
          sortCaps: ['dc:title', 'upnp:artist', 'upnp:album', 'upnp:genre', 'upnp:originalTrackNumber', 'res@duration', 'et:displayPath', 'et:addedAt'] });
        fixture.api.networkMusicBrowse = async request => {
          fixture.requests.push(request);
          const id = request.objectId;
          let items = fixture.entities[id] ? [fixture.entities[id]] : fixture.tracks.map(track => ({ ...track, displayPath: `Music/${track.title}.flac`, albumObjectId: 'albums-one', artistObjectId: 'artists-one' }));
          if (id === 'folders-one') items = [{ id: 'child', title: 'Live', isContainer: true, upnpClass: 'object.container.storageFolder', treeObjectId: 'child', flatObjectId: 'child-flat' }, fixture.tracks[0]];
          if (id === 'playlists-one') items = [fixture.tracks[0], fixture.tracks[1], fixture.tracks[0]].map((item, index) => ({ ...item, id: `${item.id}:entry-${index}` }));
          if (request.query) items = fixture.tracks.filter(item => item.title.includes(request.query));
          if (request.sortCriteria === '-dc:title') items = [...items].sort((a, b) => b.title.localeCompare(a.title));
          return { items, total: items.length };
        };
        fixture.controller.selectLibrary('rich');
      });
      await page.waitForFunction(() => fixture.view.libraryRows?.length === 3);
      assert.deepEqual(await page.locator('.network-library-nav [data-view]').evaluateAll(buttons => buttons.map(button => button.dataset.view)),
        ['tracks', 'albums', 'artists', 'genres', 'subfolders', 'files', 'folders', 'recent', 'playlists']);
      for (const [view, selector] of [
        ['albums', '.library-paged-media-card'], ['artists', '.library-paged-media-card'], ['genres', '.library-paged-media-card'],
        ['subfolders', '.library-paged-media-card'], ['files', '.library-file-row'], ['folders', '.library-paged-folder-main'],
        ['recent', '.library-track-title-text'], ['playlists', '.library-paged-media-card']
      ]) {
        await page.locator(`.network-library-nav [data-view="${view}"]`).click();
        await page.waitForFunction(view => fixture.requests.at(-1).objectId === view, view);
        assert.ok(await page.locator(`.network-library-main ${selector}`).count() > 0, `${view} must use its original Library view family`);
        await screenshot(`library-network-${view}`);
      }
      await page.locator('.network-library-main .library-paged-entity-open').click();
      await page.waitForFunction(() => fixture.requests.at(-1).objectId === 'playlists-one');
      assert.deepEqual(await page.locator('.network-library-main .library-track-title-text').allTextContents(), ['Morning Light', 'Across the Water', 'Morning Light']);
      assert.equal(await page.locator('.network-library-main .library-sort-button, .network-library-main .library-playlist-controls').count(), 0);
      assert.deepEqual(await page.locator('.network-library-main .library-paged-row').evaluateAll(rows => rows.map(row => row.getAttribute('aria-selected'))), ['true', 'true', 'true']);
      await page.evaluate(() => fixture.view.selectLibraryTrack(0, true, { exclusive: true }));
      assert.deepEqual(await page.locator('.network-library-main .library-paged-row').evaluateAll(rows => rows.map(row => row.getAttribute('aria-selected'))), ['true', 'false', 'false']);
      // Pointer activation keeps the full context and starts at the clicked occurrence.
      await page.evaluate(() => fixture.view.libraryRows.forEach((_, index) => fixture.view.selectLibraryTrack(index, true)));
      const playlistRows = page.locator('.network-library-main .library-paged-row');
      const activationCount = await page.evaluate(() => fixture.commands.length);
      if (mobile) await playlistRows.nth(2).click();
      else await playlistRows.nth(2).dispatchEvent('dblclick');
      await page.waitForFunction(count => fixture.commands.length === count + 1, activationCount);
      assert.deepEqual(await page.evaluate(() => fixture.commands.at(-1).slice(0, 3)), [[
        { serverId: 'rich', trackId: 'one:entry-0' }, { serverId: 'rich', trackId: 'two:entry-1' }, { serverId: 'rich', trackId: 'one:entry-2' }
      ], 'play', 2]);
      await playlistRows.nth(1).press('Enter');
      assert.deepEqual(await page.evaluate(() => fixture.commands.at(-1).slice(0, 3)), [[{ serverId: 'rich', trackId: 'two:entry-1' }], 'play', 0]);
      if (mobile) {
        await playlistRows.first().dispatchEvent('touchstart');
        await page.waitForFunction(() => fixture.library.root.classList.contains('mobile-selection-mode'));
        await playlistRows.first().dispatchEvent('touchend');
      }
      await page.locator('.network-library-main .library-paged-play').click();
      assert.equal(await page.evaluate(() => fixture.commands.at(-1)[0].length), 3);
      await page.evaluate(() => {
        const { view, controller } = fixture;
        fixture.savedAudioPlayer = window.uiManager.audioPlayer;
        fixture.playbackState = { currentTrack: { meta: { networkLibrary: { serverId: 'rich', trackId: view.libraryRows[1].item.id } } } };
        window.uiManager.audioPlayer = { stateManager: { getStateSnapshot: () => fixture.playbackState } };
        fixture.playerUi = Object.create(fixture.AudioPlayerUI.prototype);
        fixture.playerUi.audioPlayer = window.uiManager.audioPlayer;
        controller.selectedPlayerId = 'local';
        fixture.playerUi.notifyLibraryNowPlaying();
      });
      assert.equal(await page.locator('.network-library-main .now-playing').getAttribute('data-track-id'), 'two:entry-1');
      assert.equal(await page.locator('.network-library-main .now-playing .library-now-playing-indicator').isVisible(), true);
      await page.evaluate(() => {
        fixture.playbackState.currentTrack.meta.networkLibrary.serverId = 'another-library';
        fixture.playerUi.notifyLibraryNowPlaying();
      });
      assert.equal(await page.locator('.network-library-main .now-playing').count(), 0);
      await page.evaluate(() => {
        fixture.view.libraryRows[0].item.resources = [{ uri: 'https://music.test/first.flac' }];
        fixture.playbackState.currentTrack = { meta: { openHomeQueueEntry: { uri: 'https://music.test/first.flac' } } };
        fixture.playerUi.notifyLibraryNowPlaying();
      });
      assert.equal(await page.locator('.network-library-main [aria-current="true"]').getAttribute('data-track-id'), 'one:entry-0');
      await page.evaluate(() => {
        fixture.controller.selectedPlayerId = 'room';
        fixture.view.libraryRows[0].item.mediaKeys = ['opaque-media-identity'];
        fixture.controller.playerStates.set('room', { currentId: 8, queue: [{ id: 8, mediaKeys: ['opaque-media-identity'] }] });
        fixture.view.refreshLibraryNowPlaying();
      });
      assert.equal(await page.locator('.network-library-main .now-playing').getAttribute('data-track-id'), 'one:entry-0');
      await page.evaluate(() => {
        fixture.controller.playerStates.get('room').currentId = 9;
        fixture.view.refreshLibraryNowPlaying();
      });
      assert.equal(await page.locator('.network-library-main .now-playing').count(), 0);
      await page.evaluate(() => {
        fixture.controller.selectedPlayerId = 'local';
        window.uiManager.audioPlayer = fixture.savedAudioPlayer;
      });
      assert.equal(await page.evaluate(() => fixture.commands.at(-1)[2]), 0);
      await playlistRows.nth(2).locator('.library-paged-row-more').click();
      await page.locator('.library-context-menu button').first().click();
      assert.equal(await page.evaluate(() => fixture.commands.at(-1)[2]), 2);
      await page.locator('.network-library-nav [data-view="folders"]').click();
      await page.locator('.network-library-main .library-paged-folder-main').click();
      await page.waitForFunction(() => fixture.requests.at(-1).objectId === 'folders-one');
      await page.locator('.network-library-main .library-folder-view-toggle').click();
      await page.waitForFunction(() => fixture.requests.at(-1).objectId === 'folder-flat');
      assert.equal(await page.locator('.network-library-main .library-folder-directory-row').count(), 0);
      await page.locator('.network-library-main .library-folder-view-toggle').click();
      await page.locator('.network-library-main .library-folder-directory-row').click();
      await page.waitForFunction(() => fixture.requests.at(-1).objectId === 'child');
      await page.locator('.network-library-main .library-folder-breadcrumb').nth(1).click();
      await page.waitForFunction(() => fixture.requests.at(-1).objectId === 'folders-one');
      await page.locator('.network-library-nav [data-view="tracks"]').click();
      if (mobile) await page.selectOption('.network-library-main .library-entity-sort-select', 'title:desc');
      else {
        await page.locator('.network-library-main [data-sort="title"]').click();
        await page.locator('.network-library-main [data-sort="title"]').click();
      }
      await page.waitForFunction(() => fixture.requests.at(-1).sortCriteria === '-dc:title');
      assert.deepEqual(await page.locator('.network-library-main .library-track-title-text').allTextContents(), ['Morning Light', 'Evening in the City', 'Across the Water']);
      if (!mobile) {
        await page.locator('.network-library-main .library-artist-link').first().click();
        await page.waitForFunction(() => fixture.requests.at(-1).objectId === 'artists-one');
        assert.equal(await page.locator('.network-library-main .library-paged-detail-head').count(), 1);
      }
      await page.locator('.network-library-nav [data-view="albums"]').click();
      await page.locator('.network-library-main .library-paged-entity-open').click();
      await page.waitForFunction(() => fixture.requests.at(-1).objectId === 'albums-one');
      assert.equal(await page.locator('.network-library-main .library-paged-detail-head').count(), 1);
      assert.equal(await page.locator('.network-library-main .library-paged-select:checked').count(), 3);
      const albumPlayCount = await page.evaluate(() => fixture.commands.length);
      await page.locator('.network-library-main .library-paged-play').click();
      await page.waitForFunction(count => fixture.commands.length === count + 1, albumPlayCount);
      assert.equal(await page.evaluate(() => fixture.commands.at(-1)[0].length), 3);
      await page.evaluate(() => {
        fixture.originalBrowse = fixture.controller.api.networkMusicBrowse;
        fixture.controller.api.networkMusicBrowse = async request => {
          const result = await fixture.originalBrowse(request);
          await new Promise(resolve => { fixture.releaseBrowse = resolve; });
          return result;
        };
      });
      await page.locator('.network-library-main .library-paged-play').click();
      await page.waitForFunction(() => typeof fixture.releaseBrowse === 'function');
      const preparation = page.locator('.library-paged-action-toast').last();
      assert.equal(await preparation.getAttribute('role'), 'status');
      assert.equal(await preparation.isVisible(), true);
      await preparation.locator('.library-paged-action-toast-cancel').click();
      assert.match(await preparation.textContent(), /Cancelled/);
      await page.evaluate(() => {
        fixture.controller.api.networkMusicBrowse = fixture.originalBrowse;
        fixture.releaseBrowse();
      });
      await page.waitForFunction(() => fixture.view.playbackPreparation.state.terminalKind === 'cancelled');
      assert.equal(await page.evaluate(() => fixture.commands.length), albumPlayCount + 1);
      await page.locator('.network-library-main .library-search').fill('Morning');
      await page.waitForFunction(() => fixture.requests.at(-1).query === 'Morning');
      assert.equal(await page.evaluate(() => fixture.requests.at(-1).objectId), '0', 'search covers the selected library, independent of the open category');
      await page.locator('.network-library-main .library-search').fill('');
      await page.waitForFunction(() => !fixture.requests.at(-1).query && fixture.requests.at(-1).objectId === 'albums-one');
      const target = await page.evaluate(() => fixture.controller.selectedPlayerId);
      await page.locator('.network-library-main .library-back').click();
      await page.locator('.network-library-main .library-card-play').click();
      await page.waitForFunction(() => fixture.commands.at(-1)?.[0]?.length === 3);
      assert.equal(await page.evaluate(() => fixture.controller.selectedPlayerId), target);
      assert.equal(await page.locator('.network-library-main .library-paged-add-playlist, .network-library-main .library-paged-folder-rescan').count(), 0);
      const japanese = parseCommentedJSON(read('../../js/locales/ja.json5'));
      await page.evaluate(translations => {
        window.uiManager.t = (key, params = {}) => Object.entries(params).reduce((text, [name, value]) => text.replaceAll('{' + name + '}', value), translations[key] || key);
        fixture.view.updateUITexts();
      }, japanese);
      await page.waitForFunction(label => document.querySelector('.network-library-nav [data-view="albums"] .library-nav-label').textContent === label, japanese['library.nav.albums']);
      assert.equal(await page.locator('.library-source option[value="local"]').textContent(), japanese['networkMusic.local']);
      assert.equal(await page.locator('.network-library-main .library-search').getAttribute('placeholder'), japanese['networkMusic.search'].replace('{name}', 'Studio catalog'));
      await page.locator('.network-library-main .library-paged-entity-open').click();
      await page.waitForFunction(() => fixture.view.libraryRows?.length === 3);
      assert.equal(await page.locator('.network-library-main .library-paged-play').innerText(), japanese['library.action.play']);
      assert.match(await page.locator('.network-library-main .library-paged-detail-head').innerText(), new RegExp(japanese['library.count.tracks.other'].replace('{count}', '\\d+')));
      await page.locator('.network-library-main .library-back').click();
      await page.evaluate(() => { window.uiManager.t = key => key; fixture.view.updateUITexts(); });
      // The real local renderer remains the presentation reference after extraction.
      await page.selectOption('.library-source select', 'local');
      await page.evaluate(() => {
        fixture.manager.queryEntities = async () => ({ rows: [{ albumKey: 'album', name: 'Open Skies', artist: 'The Quartet', trackCount: 3 }], totalCount: 1, nextCursor: null });
        fixture.library.navigateToView('albums');
      });
      const localCard = await metrics('.library-main:not(.network-library-main) .library-paged-media-card', { visible: true });
      await screenshot('library-local-albums');
      await page.selectOption('.library-source select', 'rich');
      const networkCard = await metrics('.network-library-main .library-paged-media-card', { visible: true });
      assert.deepEqual(networkCard, localCard, 'both sources must use the same card geometry and typography');
      if (process.env.NETWORK_MUSIC_SCREENSHOT_DIR) {
        await page.selectOption('.library-source select', 'local');
        await page.evaluate(() => {
          fixture.library.detail = null;
          fixture.library.searchQuery = 'Morning';
          fixture.library.searchInput.value = 'Morning';
          fixture.manager.queryTracks = async () => ({ rows: [], totalCount: 0, nextCursor: null });
          return fixture.library.render();
        });
        await page.waitForFunction(() => document.querySelector('.library-main:not(.network-library-main) .library-empty'));
        await screenshot('library-local-empty');
        await page.evaluate(() => {
          fixture.library.searchQuery = 'Night';
          fixture.library.searchInput.value = 'Night';
          fixture.manager.queryTracks = () => new Promise((_resolve, reject) => { fixture.rejectLocalBrowse = reject; });
          fixture.library.render();
        });
        await page.waitForFunction(() => fixture.rejectLocalBrowse && fixture.library.content.getAttribute('aria-busy') === 'true');
        await screenshot('library-local-loading');
        await page.evaluate(() => fixture.rejectLocalBrowse(new Error('offline')));
        await page.waitForFunction(() => document.querySelector('.library-main:not(.network-library-main) .library-paged-error'));
        await screenshot('library-local-error');
      }
      // Exercise the actual Library Play entry through both destination routes.
      await page.evaluate(() => {
        const { controller, api, view } = fixture;
        fixture.routed = [];
        controller.playItems = fixture.NetworkMusicController.prototype.playItems;
        controller.state.players = [{ id: 'room', name: 'Room' }];
        api.networkMusicResolveTrack = async item => ({ ...item, resolved: true });
        api.networkMusicPlayerCommand = async request => { fixture.routed.push({ remote: request }); };
        api.networkMusicGetPlayerState = async () => ({ queue: [] });
        window.uiManager.audioPlayer = { activateOpenHomePlaybackAdapter: () => ({
          playNetworkTracks: async (tracks, operation, _current, startIndex) => {
            fixture.routed.push({ local: { tracks, operation, startIndex } });
          }
        }) };
        view.showPlayer = async () => {};
        controller.selectLibrary('rich');
      });
      await page.locator('.network-library-nav [data-view="tracks"]').click();
      await page.waitForFunction(() => fixture.view.libraryRows?.length === 3);
      await page.evaluate(() => fixture.controller.selectPlayer('local'));
      await page.locator('.network-library-main .library-paged-play').click();
      await page.waitForFunction(() => fixture.routed.length === 1);
      assert.equal(await page.evaluate(() => fixture.routed[0].local.tracks.length), 3);
      assert.equal(await page.evaluate(() => fixture.routed[0].local.operation), 'play');
      await page.evaluate(() => fixture.controller.selectPlayer('room'));
      await page.waitForFunction(() => fixture.controller.playerStates.has('room'));
      assert.equal(await page.evaluate(() => fixture.controller.selectedLibraryId), 'rich');
      assert.equal(await page.evaluate(() => fixture.routed.length), 1, 'selecting a player does not play the library');
      await page.locator('.network-library-main .library-paged-play').click();
      await page.waitForFunction(() => fixture.routed.length === 2);
      assert.deepEqual(await page.evaluate(() => [fixture.routed[1].remote.playerId, fixture.routed[1].remote.action,
        fixture.routed[1].remote.items.length]), ['room', 'replace', 3]);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
