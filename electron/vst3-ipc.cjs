'use strict';

// Renderer access to the VST 3 catalog, presets and offline engines (`vst3V1`). Module paths
// stay in the main process: folders are added only through main's own folder dialog (H-8).
const CHANNELS = Object.freeze({
  catalog: 'vst3-v1:catalog',
  catalogChanged: 'vst3-v1:catalog-changed',
  rescan: 'vst3-v1:rescan',
  addFolder: 'vst3-v1:add-folder',
  removeFolder: 'vst3-v1:remove-folder',
  retry: 'vst3-v1:retry',
  importPreset: 'vst3-v1:import-preset',
  exportPreset: 'vst3-v1:export-preset',
  offlineStart: 'vst3-v1:offline-start',
  offlineStop: 'vst3-v1:offline-stop'
});

const OFFLINE_SLOTS = new Set(['file', 'analysis']);
const validId = id => (typeof id === 'string' && id.length > 0 && id.length <= 64) || Number.isSafeInteger(id);

function registerVst3Ipc({ ipcMain, getMainWindow, catalog, showOpenDialog, preset, offline, logger = console }) {
  const trusted = event => {
    const contents = getMainWindow()?.webContents;
    return contents && event.sender === contents && event.senderFrame === contents.mainFrame;
  };

  const handlers = {
    [CHANNELS.catalog]: () => catalog.snapshot(),
    [CHANNELS.rescan]: () => catalog.rescan(),
    [CHANNELS.addFolder]: async () => {
      const selection = await showOpenDialog(getMainWindow(), { properties: ['openDirectory'] });
      if (selection.canceled || !selection.filePaths?.length) return { ok: false, cancelled: true };
      return catalog.addFolder(selection.filePaths[0]);
    },
    [CHANNELS.removeFolder]: request => (typeof request?.id === 'string' ? catalog.removeFolder(request.id) : { ok: false }),
    [CHANNELS.retry]: request => (typeof request?.fid === 'string' ? catalog.retry(request.fid) : { ok: false }),
    [CHANNELS.importPreset]: request => (validId(request?.id) ? preset.importPreset(request.id) : { ok: false, cancelled: false }),
    [CHANNELS.exportPreset]: request => (validId(request?.id) ? preset.exportPreset(request.id) : { ok: false, cancelled: false }),
    [CHANNELS.offlineStart]: request => (OFFLINE_SLOTS.has(request?.slot) ? offline.start(request.slot) : { ok: false }),
    [CHANNELS.offlineStop]: request => (OFFLINE_SLOTS.has(request?.slot) ? offline.stop(request.slot) : { ok: false })
  };

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, request) => {
      if (!trusted(event)) return { ok: false };
      try {
        return await handler(request);
      } catch (error) {
        logger.error(`[VST 3] ${channel} failed:`, error);
        return { ok: false };
      }
    });
  }

  const stopListening = catalog.onChange(snapshot => {
    const contents = getMainWindow()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send(CHANNELS.catalogChanged, snapshot);
  });

  return () => {
    stopListening();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  };
}

module.exports = { registerVst3Ipc, VST3_CHANNELS: CHANNELS };
