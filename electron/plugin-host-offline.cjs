'use strict';

// Offline engines (H-22): a `--backend null` engine per slot, apart from the live engine,
// renders file processing ('file') and the Pipeline Analyzer and measurement ('analysis')
// through the hosted plug-in nodes. Each slot has its own AudioEngineHost because start() stops
// the running engine, so neither slot stops the other or live playback. The renderer decides
// how long each engine lives; the engines stop with the main window's page.
function createPluginHostOffline({ createHost, MessageChannelMain, getMainWindow, getModules, logger = console }) {
  const hosts = new Map();
  let owner = null;
  const stopAll = () => Promise.all([...hosts.values()].map(host => host.stop()));
  const navigate = (_event, _url, same, main) => { if (main && !same) void stopAll(); };
  const listeners = [['destroyed', stopAll], ['render-process-gone', stopAll], ['did-start-navigation', navigate]];
  const watch = contents => {
    if (owner === contents) return;
    for (const [name, listener] of listeners) owner?.removeListener(name, listener);
    owner = contents;
    for (const [name, listener] of listeners) owner.on(name, listener);
  };

  return {
    async start(slot) {
      const contents = getMainWindow()?.webContents;
      if (!contents || contents.isDestroyed()) return { ok: false };
      watch(contents);
      let host = hosts.get(slot);
      if (!host) hosts.set(slot, host = createHost());
      host.setPluginHostModules(getModules());
      const control = new MessageChannelMain(), feed = new MessageChannelMain(), file = new MessageChannelMain();
      try {
        const variant = await host.start('null', control.port1, feed.port1, file.port1);
        if (contents.isDestroyed()) throw new Error('The window closed');
        contents.postMessage('plugin-host-v1:offline-ports', { slot, variant }, [control.port2, feed.port2, file.port2]);
        return { ok: true };
      } catch (error) {
        control.port2.close();
        feed.port2.close();
        file.port2.close();
        await host.stop();
        logger.warn('Could not start the offline audio engine:', error);
        return { ok: false };
      }
    },
    async stop(slot) {
      await hosts.get(slot)?.stop();
      return { ok: true };
    },
    // H-8: a running offline engine follows catalog changes like the live engine.
    setModules(modules) {
      for (const host of hosts.values()) host.setPluginHostModules(modules);
    },
    close() {
      for (const [name, listener] of listeners) owner?.removeListener(name, listener);
      owner = null;
      return stopAll();
    }
  };
}

module.exports = { createPluginHostOffline };
