import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';

test('dragging and using the queue context menu move tracks without selecting them', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ hasTouch: true });
    await page.route('https://effetune.test/**', async route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html',
        body: '<body class="layout-desktop"><main class="main-container"></main></body>' });
      if (!pathname.startsWith('/js/') && !pathname.startsWith('/css/')) return route.abort();
      await route.fulfill({ contentType: pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
        body: await readFile(new URL(`../..${pathname}`, import.meta.url)) });
    });
    await page.goto('https://effetune.test/');
    await page.addStyleTag({ url: '/css/effetune.css' });
    await page.evaluate(async () => {
      const { AudioPlayerUI } = await import('/js/ui/audio-player/audio-player-ui.js');
      const { PlaybackManager } = await import('/js/ui/audio-player/playback-manager.js');
      const { StateManager } = await import('/js/ui/audio-player/state-manager.js');
      window.uiManager = { t: key => key, layoutMode: { isMobile: false } };
      const player = { contextManager: {}, audioElement: document.createElement('audio') };
      player.stateManager = new StateManager(player);
      const playback = player.playbackManager = new PlaybackManager(player);
      playback.loadFiles(['A', 'B', 'C', 'D']);
      player.stateManager.updateState({ currentTrack: playback.playlist[1], currentTrackIndex: 1,
        currentTrackPosition: 17, isPaused: true, isStopped: false });
      const ui = player.ui = new AudioPlayerUI(player);
      ui.createPlayerUI();
      ui.setDesktopQueueExpanded(true);
      window.player = player;
    });
    const rows = page.locator('.player-playlist-item');
    const labels = () => rows.allTextContents();
    await rows.nth(0).dragTo(rows.nth(2), { targetPosition: { x: 10, y: 2 } });
    assert.deepEqual(await labels(), ['B', 'A', 'C', 'D']);
    const last = await rows.last().boundingBox();
    await rows.nth(0).dragTo(rows.last(), { targetPosition: { x: 10, y: last.height - 2 } });
    assert.deepEqual(await labels(), ['A', 'C', 'D', 'B']);
    await rows.last().click({ button: 'right' });
    assert.equal(await page.getByRole('menuitem', { name: 'Move Down' }).isDisabled(), true);
    assert.equal(await page.getByRole('menuitem', { name: 'Move to Bottom' }).isDisabled(), true);
    await page.getByRole('menuitem', { name: 'Move Up' }).click();
    assert.deepEqual(await labels(), ['A', 'C', 'B', 'D']);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'B');
    await rows.first().focus();
    await page.keyboard.press('Shift+F10');
    assert.equal(await page.getByRole('menuitem', { name: 'Move Up' }).isDisabled(), true);
    assert.equal(await page.getByRole('menuitem', { name: 'Move to Top' }).isDisabled(), true);
    await page.keyboard.press('Enter');
    assert.deepEqual(await labels(), ['C', 'A', 'B', 'D']);
    assert.equal(await page.locator('.player-playlist-item.active').textContent(), 'B');
    const transport = await page.evaluate(() => {
      const state = window.player.stateManager.getStateSnapshot();
      return [state.currentTrack.name, state.currentTrackIndex, state.currentTrackPosition, state.isPaused];
    });
    assert.deepEqual(transport, ['B', 2, 17, true]);

    const touch = await page.context().newCDPSession(page);
    const box = await rows.last().boundingBox();
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
      touchPoints: [{ x: box.x + 20, y: box.y + box.height / 2 }] });
    await page.getByRole('menuitem', { name: 'Move to Top' }).waitFor({ timeout: 3000 });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.getByRole('menuitem', { name: 'Move to Top' }).tap();
    assert.deepEqual(await labels(), ['D', 'C', 'A', 'B']);
    await rows.nth(1).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to Bottom' }).click();
    assert.deepEqual(await labels(), ['D', 'A', 'B', 'C']);
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'C');
    assert.equal(await page.locator('.player-playlist-item.active').textContent(), 'B');

    await page.setViewportSize({ width: 700, height: 240 });
    await page.evaluate(() => {
      window.player.ui.getLibraryManager = async () => ({ findTrackForPlaybackEntry: () => ({ trackUid: 'B' }) });
    });
    await rows.nth(2).click({ button: 'right' });
    const menu = page.getByRole('menu');
    await menu.getByRole('menuitem', { name: 'Show in Library' }).waitFor();
    assert.ok(await menu.evaluate(element => element.scrollHeight > element.clientHeight &&
      element.getBoundingClientRect().bottom <= window.innerHeight));
  } finally {
    await browser.close();
  }
});
