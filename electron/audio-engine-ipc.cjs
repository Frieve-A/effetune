'use strict';

function registerAudioEngineIpc({ipcMain, MessageChannelMain, host, getMainWindow, loadDriver}) {
  let owner = null;
  let generation = 0;
  let connectionToken;
  let appAudioOwner;
  const listeners = [];
  const clearOwner = () => {
    ++generation;
    for (const [name, listener] of listeners) owner?.removeListener(name, listener);
    listeners.length = 0;
    owner = null;
    connectionToken = null;
    appAudioOwner = null;
    return host.stop();
  };
  const trusted = event => {
    const contents = getMainWindow()?.webContents;
    return contents && event.sender === contents && event.senderFrame === contents.mainFrame;
  };
  const stop = () => { void clearOwner(); };
  const methods = {
    async start(event, driver, token, previousToken) {
      if (typeof token !== 'string' || !/^[\da-f-]{36}$/i.test(token)) return {ok:false};
      if (previousToken !== undefined && (previousToken !== connectionToken || event.sender !== owner ||
          !appAudioOwner?.releaseResult?.restartRequired || host.active)) return {ok:false};
      const closed = clearOwner();
      const serial = generation;
      owner = event.sender;
      connectionToken = token;
      const frame = event.senderFrame;
      const navigate = (_event, _url, same, main) => { if (main && !same) stop(); };
      listeners.push(['destroyed', stop], ['render-process-gone', stop], ['did-start-navigation', navigate]);
      for (const [name, listener] of listeners) owner.on(name, listener);
      await closed;
      if (serial !== generation) return {ok:false};
      const control = new MessageChannelMain(), feed = new MessageChannelMain(), file = new MessageChannelMain();
      let attempt;
      try {
        const started = host.start(driver, control.port1, feed.port1, file.port1);
        // start installs its session before awaiting the handshake. Bind failure evidence to this attempt.
        attempt = host.active;
        const variant = await started;
        if (serial !== generation || frame !== owner?.mainFrame) throw new Error('Audio engine owner changed');
        appAudioOwner = attempt?.appAudio;
        owner.postMessage('audio-engine:ports', {token,variant,...(attempt?.appAudio && {processTap:true})}, [control.port2, feed.port2, file.port2]);
        return {ok:true};
      } catch (error) {
        control.port2.close();
        feed.port2.close();
        file.port2.close();
        if (serial === generation) await clearOwner();
        host.diagnostic('Could not start audio engine:', error);
        const variant = attempt?.exitInfo?.variant;
        return {ok:false,reason:'unavailable', ...(variant && {variant})};
      }
    },
    stop: (event, token) => {
      if (token === undefined || (event.sender === owner && token === connectionToken)) return clearOwner();
    },
    'restore-app': (event, token) => event.sender === owner && token === connectionToken && host.active?.appAudio
      ? host.active.appAudio.restore() : {ok:false},
    'list-apps': (event, token) => event.sender === owner && token === connectionToken && host.active?.appAudio
      ? host.active.appAudio.list() : [],
    'select-app': (event, token, app) => event.sender === owner && token === connectionToken && host.active?.appAudio
      ? host.active.appAudio.select(app) : {ok:false, reason:'reselect'},
    'stop-app': (event, token, reason) => event.sender === owner && token === connectionToken && appAudioOwner
      ? appAudioOwner.stop(['conflict','outputChanged','localDisabled','suspended'].includes(reason) ? reason : undefined)
      : {ok:false},
    available: () => host.available(),
    async list(_event, driver) {
      try { return {ok:true,...await host.list(driver)}; }
      catch { return {ok:false,inputs:[],outputs:[]}; }
    }
  };
  const cached = event => { event.returnValue = trusted(event) ? loadDriver() : 'standard'; };
  ipcMain.on('audio-engine:startup-driver', cached);
  for (const [name, handler] of Object.entries(methods))
    ipcMain.handle(`audio-engine:${name}`, (event, ...args) => trusted(event) ? handler(event,...args) : {ok:false});
  return async () => {
    ipcMain.removeListener('audio-engine:startup-driver', cached);
    for (const name of Object.keys(methods)) ipcMain.removeHandler(`audio-engine:${name}`);
    return clearOwner();
  };
}
module.exports = {registerAudioEngineIpc};
