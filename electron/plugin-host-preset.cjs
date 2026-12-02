'use strict';

const fs = require('node:fs/promises');

const FILTERS = new Map([
  ['vst3', [{ name: 'VST 3 Preset', extensions: ['vstpreset'] }]],
  ['au', [{ name: 'Audio Unit Preset', extensions: ['aupreset'] }]]
]);
const MAX_PRESET_BYTES = 64 * 1024 * 1024;

// Main opens the preset dialog and exchanges bytes with the engine, keeping the path private.
function createPluginHostPreset({ engine, getMainWindow, showOpenDialog, showSaveDialog, files = fs }) {
  const failed = reason => ({ ok: false, cancelled: false, ...(reason ? { reason } : {}) });

  return {
    async importPreset(id, format) {
      const filters = FILTERS.get(format);
      if (!filters) return failed('rejected');
      const selection = await showOpenDialog(getMainWindow(), { properties: ['openFile'], filters });
      if (selection.canceled || !selection.filePaths?.length) return { ok: false, cancelled: true };
      const file = selection.filePaths[0];
      if ((await files.stat(file)).size > MAX_PRESET_BYTES) return failed('rejected');
      const reply = await engine.pluginHostRequest({ type: 'pluginHostPresetImport', id }, await files.readFile(file));
      if (!reply) return failed('notReady');
      return reply.ok === true ? { ok: true, cancelled: false } : failed(reply.reason);
    },

    async exportPreset(id, format) {
      const filters = FILTERS.get(format);
      if (!filters) return failed('rejected');
      const selection = await showSaveDialog(getMainWindow(), { filters });
      if (selection.canceled || !selection.filePath) return { ok: false, cancelled: true };
      // The state is read after the dialog closes, so the file holds what the user hears now.
      const reply = await engine.pluginHostRequest({ type: 'pluginHostPresetExport', id });
      if (!reply) return failed('notReady');
      if (reply.ok !== true || !reply.attachment) return failed('rejected');
      await files.writeFile(selection.filePath, new Uint8Array(reply.attachment));
      return { ok: true, cancelled: false };
    }
  };
}

module.exports = { createPluginHostPreset, MAX_PRESET_BYTES };
