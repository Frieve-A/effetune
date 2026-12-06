'use strict';

// Renderer access to the catalog, presets and offline engines (`pluginHostV1`). Module paths
// stay in the main process: folders are added only through main's own folder dialog (H-8).
const CHANNELS = Object.freeze({
  catalog: 'plugin-host-v1:catalog',
  catalogChanged: 'plugin-host-v1:catalog-changed',
  rescan: 'plugin-host-v1:rescan',
  addFolder: 'plugin-host-v1:add-folder',
  removeFolder: 'plugin-host-v1:remove-folder',
  retry: 'plugin-host-v1:retry',
  importPreset: 'plugin-host-v1:import-preset',
  exportPreset: 'plugin-host-v1:export-preset',
  offlineStart: 'plugin-host-v1:offline-start',
  offlineStop: 'plugin-host-v1:offline-stop'
});

const OFFLINE_SLOTS = new Set(['file', 'analysis']);
const validId = id => (typeof id === 'string' && id.length > 0 && id.length <= 64) || Number.isSafeInteger(id);

function registerPluginHostIpc({ ipcMain, getMainWindow, catalog, showOpenDialog, preset, offline, logger = console }) {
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
    [CHANNELS.importPreset]: request => (validId(request?.id) ? preset.importPreset(request.id, request.format) : { ok: false, cancelled: false }),
    [CHANNELS.exportPreset]: request => (validId(request?.id) ? preset.exportPreset(request.id, request.format) : { ok: false, cancelled: false }),
    [CHANNELS.offlineStart]: request => (OFFLINE_SLOTS.has(request?.slot) ? offline.start(request.slot) : { ok: false }),
    [CHANNELS.offlineStop]: request => (OFFLINE_SLOTS.has(request?.slot) ? offline.stop(request.slot) : { ok: false })
  };

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, request) => {
      if (!trusted(event)) return { ok: false };
      try {
        return await handler(request);
      } catch (error) {
        logger.error(`[Plug-in host] ${channel} failed:`, error);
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

module.exports = { registerPluginHostIpc, PLUGIN_HOST_CHANNELS: CHANNELS };
