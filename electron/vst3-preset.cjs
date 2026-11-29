'use strict';

const fs = require('node:fs/promises');

const FILTERS = Object.freeze([{ name: 'VST 3 Preset', extensions: ['vstpreset'] }]);
const MAX_PRESET_BYTES = 64 * 1024 * 1024;

// `.vstpreset` import and export for VST 3 nodes. main opens the dialog and exchanges the bytes with
// the engine itself (PROTOCOL 2.2), so file paths reach neither the renderer nor the engine.
function createVst3Preset({ engine, getMainWindow, showOpenDialog, showSaveDialog, files = fs }) {
  const failed = reason => ({ ok: false, cancelled: false, ...(reason ? { reason } : {}) });

  return {
    async importPreset(id) {
      const selection = await showOpenDialog(getMainWindow(), { properties: ['openFile'], filters: FILTERS });
      if (selection.canceled || !selection.filePaths?.length) return { ok: false, cancelled: true };
      const file = selection.filePaths[0];
      if ((await files.stat(file)).size > MAX_PRESET_BYTES) return failed('rejected');
      const reply = await engine.vst3Request({ type: 'vst3PresetImport', id }, await files.readFile(file));
      if (!reply) return failed('notReady');
      return reply.ok === true ? { ok: true, cancelled: false } : failed(reply.reason);
    },

    async exportPreset(id) {
      const selection = await showSaveDialog(getMainWindow(), { filters: FILTERS });
      if (selection.canceled || !selection.filePath) return { ok: false, cancelled: true };
      // The state is read after the dialog closes, so the file holds what the user hears now.
      const reply = await engine.vst3Request({ type: 'vst3PresetExport', id });
      if (!reply) return failed('notReady');
      if (reply.ok !== true || !reply.attachment) return failed('rejected');
      await files.writeFile(selection.filePath, new Uint8Array(reply.attachment));
      return { ok: true, cancelled: false };
    }
  };
}

module.exports = { createVst3Preset, MAX_PRESET_BYTES };
