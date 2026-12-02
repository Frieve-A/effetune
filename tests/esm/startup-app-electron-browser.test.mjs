import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { _electron as electron } from 'playwright';
import { NO_AUDIO_INPUT_DEVICE_ID } from '../../js/audio/audio-device-constants.js';

test('maximized startup completes without a debugger or hidden-window paint events', { timeout: 40_000 }, async () => {
  const documentUrl = value => {
    const url = new URL(value);
    url.search = '';
    url.hash = '';
    return url.href;
  };
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), 'effetune-startup-native-')));
  let child;
  let exited;
  let guard;
  try {
    await writeFile(path.join(profile, 'config.json'), JSON.stringify({
      checkForUpdatesOnStartup: false, pipelineStartup: 'default'
    }));
    await writeFile(path.join(profile, 'audio-preferences.json'), JSON.stringify({
      inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID, outputDeviceId: 'default', sampleRate: 48000, outputChannels: 2
    }));
    await writeFile(path.join(profile, 'window-state.json'), JSON.stringify({
      bounds: { x: 80, y: 80, width: 1100, height: 800 }, isMaximized: true
    }));
    const env = { ...process.env, EFFETUNE_STARTUP_TEST_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(createRequire(import.meta.url)('electron'),
      [fileURLToPath(new URL('../helpers/startup-app-electron-main.cjs', import.meta.url))],
      { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    exited = once(child, 'exit');
    let output = '';
    child.stdout.on('data', chunk => { output = (output + chunk).slice(-4000); });
    child.stderr.on('data', chunk => { output = (output + chunk).slice(-4000); });
    const state = await new Promise((resolve, reject) => {
      let presented;
      let splash;
      const maximizations = [];
      const complete = (error, result) => {
        clearTimeout(guard);
        child.removeListener('message', onMessage);
        child.removeListener('error', onError);
        child.removeListener('exit', onExit);
        if (error) reject(error);
        else resolve(result);
      };
      const onMessage = message => {
        if (message.type === 'presented') presented = message;
        if (message.type === 'maximized') maximizations.push(message);
        if (message.type === 'closed' && message.window.url.endsWith('effetune-splash.html')) splash = message.window;
        if (!presented || !splash) return;
        // The Linux window manager can acknowledge maximize after the native show event.
        // Pipeline state can change the query without navigating to another document.
        const maximizedWindow = [presented, ...maximizations].find(observation =>
          observation.windowId === presented.main.id &&
          documentUrl(observation.url) === documentUrl(presented.main.url) &&
          observation.visible && observation.maximized);
        if (maximizedWindow) complete(null, { ...presented, splash, maximizedWindow });
      };
      const onError = error => complete(error);
      const onExit = code => complete(new Error(`Electron exited before presentation (${code}): ${output}`));
      guard = setTimeout(() => complete(new Error(`Startup did not present a maximized main window: ${output}`)), 30_000);
      child.on('message', onMessage);
      child.once('error', onError);
      child.once('exit', onExit);
    });
    clearTimeout(guard);
    assert.equal(state.visible, true);
    if (process.platform === 'win32') assert.equal(state.maximized, true);
    assert.equal(state.maximizedWindow.windowId, state.main.id);
    assert.equal(documentUrl(state.maximizedWindow.url), documentUrl(state.main.url));
    assert.equal(state.maximizedWindow.visible, true);
    assert.equal(state.maximizedWindow.maximized, true);
    assert.equal(state.main.loads, 1);
    assert.equal(state.main.shows.length, 1);
    // The main window appears when the renderer is prepared or, at the latest,
    // as soon as the splash closes (showing the loading screen if still preparing).
    assert.ok(state.main.shows[0].prepared || state.main.shows[0].splashClosed);
    if (state.main.shows[0].splashClosed) assert.ok(state.main.shownAt - state.splash.closedAt < 1000);
    assert.ok(state.splash.closedAt - state.splash.shownAt >= 2900);
  } finally {
    clearTimeout(guard);
    if (child?.exitCode === null) {
      if (child.connected) child.send('exit');
      else child.kill();
      const shutdownGuard = setTimeout(() => child.kill(), 3000);
      try { await exited; } finally { clearTimeout(shutdownGuard); }
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function silentWav(seconds = 1) {
  const pcm = Buffer.alloc(44 + seconds * 48000 * 4);
  pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(2, 22);
  pcm.writeUInt32LE(48000, 24); pcm.writeUInt32LE(192000, 28);
  pcm.writeUInt16LE(4, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36);
  pcm.writeUInt32LE(pcm.length - 44, 40);
  return pcm;
}

async function waitForMainPage(application) {
  const deadline = Date.now() + 30_000;
  let page;
  while (!(page = application.windows().find(target => target.url().includes('/effetune.html')))) {
    if (Date.now() > deadline) throw new Error('The application document did not load');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return page;
}

test('reopening a desktop session restores its local track, paused position and file access', { timeout: 120_000 }, async () => {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), 'effetune-playback-session-')));
  const music = path.join(profile, 'Session.wav');
  const wav = silentWav(20);
  const helper = fileURLToPath(new URL('../helpers/startup-app-electron-main.cjs', import.meta.url));
  try {
    await writeFile(path.join(profile, 'config.json'), JSON.stringify({
      checkForUpdatesOnStartup: false, pipelineStartup: 'default'
    }));
    await writeFile(path.join(profile, 'audio-preferences.json'), JSON.stringify({
      inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID, outputDeviceId: 'default', sampleRate: 48000, outputChannels: 2
    }));
    await writeFile(music, wav);
    for (let launch = 0; launch < 3; launch++) {
      const application = await electron.launch({
        args: launch === 0 ? [helper, music] : [helper],
        env: { ...process.env, EFFETUNE_STARTUP_TEST_PROFILE: profile, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' },
        timeout: 30_000
      });
      try {
        const page = await waitForMainPage(application);
        await page.waitForFunction(() => window.uiManager?.audioPlayer?.ui.container);
        if (launch === 0) {
          await page.waitForFunction(() => window.uiManager.audioPlayer.stateManager.getStateSnapshot().isPlaying);
          await page.evaluate(async () => {
            const player = window.uiManager.audioPlayer;
            await player.pause();
            await player.contextManager.seek(4);
          });
        } else {
          const restored = await page.evaluate(async () => {
            const player = window.uiManager.audioPlayer;
            const state = player.stateManager.getStateSnapshot();
            const track = state.currentTrack;
            const bytes = await window.electronAPI.readFileBytes(track.path, track.byteLength);
            return { name: track.name, paused: state.isPaused, position: state.currentTrackPosition, size: bytes.byteLength };
          });
          assert.equal(restored.name, 'Session.wav');
          assert.equal(restored.paused, true);
          assert.ok(Math.abs(restored.position - (launch === 1 ? 4 : 7)) < 0.1);
          assert.equal(restored.size, wav.length);
          if (launch === 1) {
            await page.evaluate(() => window.uiManager.audioPlayer.contextManager.seek(7));
          } else {
            await page.evaluate(() => window.uiManager.audioPlayer.play());
            await page.waitForFunction(() => {
              const state = window.uiManager.audioPlayer.stateManager.getStateSnapshot();
              return state.isPlaying && state.currentTrackPosition >= 7 && state.currentTrackPosition < 9;
            }, null, { timeout: 2500 });
          }
        }
        await page.evaluate(() => window.uiManager.playbackSessionStore.tail);
      } finally {
        await application.close();
      }
    }
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('multiple-instance preference allows two real desktop apps to initialize together', { timeout: 90_000 }, async () => {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), 'effetune-multiple-apps-')));
  const applications = [];
  try {
    await writeFile(path.join(profile, 'config.json'), JSON.stringify({
      allowMultipleInstances: true, checkForUpdatesOnStartup: false, pipelineStartup: 'default'
    }));
    await writeFile(path.join(profile, 'audio-preferences.json'), JSON.stringify({
      inputDeviceId: NO_AUDIO_INPUT_DEVICE_ID, outputDeviceId: 'default', sampleRate: 48000, outputChannels: 2
    }));
    for (let index = 0; index < 2; index++) {
      const application = await electron.launch({
        args: [fileURLToPath(new URL('../helpers/startup-app-electron-main.cjs', import.meta.url))],
        env: { ...process.env, EFFETUNE_STARTUP_TEST_PROFILE: profile, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' },
        timeout: 30_000
      });
      applications.push(application);
      await application.evaluate(async ({ BrowserWindow }) => {
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline) {
          const main = BrowserWindow.getAllWindows().find(window =>
            window.webContents.getURL().includes('/effetune.html'));
          if (main && await main.webContents.executeJavaScript('Boolean(window.app?.initialized)')) return;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('The application did not initialize');
      });
    }
    const pids = await Promise.all(applications.map(application => application.evaluate(() => process.pid)));
    assert.notEqual(pids[0], pids[1]);
    for (const application of applications) {
      assert.equal(application.process().exitCode, null);
    }
  } finally {
    for (const application of applications.reverse()) await application.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

for (const mode of ['first-launch', 'saved-window', 'preset-and-music', 'minimized', 'tray']) {
  test(`desktop startup loads the real app once: ${mode}`, { timeout: 60_000 }, async () => {
    const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), 'effetune-startup-app-')));
    let application;
    try {
      const minimized = mode === 'minimized' || mode === 'tray';
      await writeFile(path.join(profile, 'config.json'), JSON.stringify({
        startMinimized: minimized, minimizeToTray: mode === 'tray',
        checkForUpdatesOnStartup: false, pipelineStartup: 'default'
      }));
      if (mode === 'saved-window') {
        await writeFile(path.join(profile, 'window-state.json'), JSON.stringify({
          bounds: { x: 80, y: 80, width: 900, height: 700 }, isMaximized: false
        }));
      }
      const args = [fileURLToPath(new URL('../helpers/startup-app-electron-main.cjs', import.meta.url))];
      if (mode === 'minimized') args.push('--from-auto-restart');
      if (mode === 'preset-and-music') {
        const preset = path.join(profile, 'Startup.effetune_preset');
        const music = path.join(profile, 'Silence.wav');
        await writeFile(preset, JSON.stringify({ pipeline: [
          { name: 'Volume', enabled: true, parameters: { vl: -12 } }
        ] }));
        await writeFile(music, silentWav());
        args.push(preset, music);
      }
      application = await electron.launch({ args,
        env: { ...process.env, EFFETUNE_STARTUP_TEST_PROFILE: profile, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' },
        timeout: 30_000 });
      const mainPage = await waitForMainPage(application);
      await mainPage.waitForFunction(() => window.app?.initialized, null, { timeout: 30_000 });
      const audio = await mainPage.evaluate(() => ({
        direct: window.audioManager.ioManager.directOutputMode,
        hasMediaOutput: !!window.audioManager.ioManager.audioElement,
        pipeline: window.audioManager.pipeline.map(plugin => plugin.name),
        hasPlayer: !!window.uiManager.audioPlayer
      }));
      assert.equal(audio.direct, true);
      assert.equal(audio.hasMediaOutput, false);
      if (mode === 'preset-and-music') {
        assert.deepEqual(audio.pipeline, ['Volume']);
        assert.equal(audio.hasPlayer, true);
      }
      const state = await application.evaluate(async ({ BrowserWindow }, mode) => {
        const records = globalThis.startupWindows;
        const main = records.find(item => item.url.includes('/effetune.html'));
        const window = BrowserWindow.fromId(main.id);
        const others = records.filter(item => item !== main);
        // Renderer initialization can finish before native minimization or splash closure.
        const deadline = Date.now() + 30_000;
        while (mode === 'minimized' ? !window.isMinimized() : others.some(item => !item.closed)) {
          if (Date.now() >= deadline) throw new Error('Startup window presentation did not finish');
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return { main, others,
          minimized: window.isMinimized(), visible: window.isVisible() };
      }, mode);
      assert.equal(state.main.loads, 1);
      if (minimized) {
        assert.equal(state.others.length, 0);
        if (mode === 'minimized') assert.equal(state.minimized, true);
        else assert.equal(state.visible, false);
      } else {
        assert.equal(state.others.length, 1);
        assert.equal(state.main.shows.length, 1);
        assert.ok(state.main.shows[0].prepared || state.main.shows[0].splashClosed);
        const [splash] = state.others;
        assert.ok(splash.url.endsWith('effetune-splash.html'));
        assert.ok(splash.closedAt - splash.shownAt >= 2900);
      }
    } finally {
      await application?.close();
      await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
}
