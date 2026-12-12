'use strict';

const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { getMainWindow } = require('../../electron/constants.js');
const { installTestWindowPolicy } = require('./electron-test-display.cjs');

if (process.env.EFFETUNE_AUDIO_ENGINE_NULL === '1') {
  // Native fixtures supply their own VST folders. Scanning installed plug-ins can launch external services.
  const catalog = require('../../electron/plugin-host-catalog.cjs');
  catalog.PluginHostCatalog = class extends catalog.PluginHostCatalog {
    constructor(options) { super({...options,folders:[]}); }
  };
  const { AudioEngineHost } = require('../../electron/audio-engine-host.cjs');
  if (process.platform === 'darwin') {
    // The deterministic input is generated in the null backend and has no microphone.
    const {systemPreferences} = require('electron');
    const status = systemPreferences.getMediaAccessStatus.bind(systemPreferences);
    systemPreferences.getMediaAccessStatus = type => type === 'microphone' ? 'granted' : status(type);
  }
  const start = AudioEngineHost.prototype.start;
  const attach = AudioEngineHost.prototype.attachNetwork;
  let manualClock = process.env.EFFETUNE_BROWSER_TEST_MANUAL_AUDIO_CLOCK === '1';
  let totalNonSilentPackets = 0;
  AudioEngineHost.prototype.attachNetwork = function () {
    const port = attach.call(this);
    if (port && !port.fixtureCounts) {
      port.fixtureCounts = {registration:(globalThis.fixtureAudioNetwork?.registration || 0) + 1,
        packets:0,acknowledged:0,nonSilent:0,get totalNonSilent() { return totalNonSilentPackets; }};
      port.on('message',({data}) => {
        if (data.type !== 'pcm') return;
        ++port.fixtureCounts.packets;
        if (new Int16Array(data.data).some(sample => Math.abs(sample) > 8)) {
          ++port.fixtureCounts.nonSilent;
          ++totalNonSilentPackets;
        }
      });
      const post = port.postMessage;
      port.postMessage = message => {
        if (message.type === 'pcm-ack') ++port.fixtureCounts.acknowledged;
        post(message);
      };
      globalThis.fixtureAudioNetwork = port.fixtureCounts;
    }
    return port;
  };
  AudioEngineHost.prototype.start = async function (...args) {
    if (manualClock && !this.fixtureFactory) {
      this.fixtureFactory = this.processFactory;
      this.processFactory = (exe,argv,options) => this.fixtureFactory(exe,argv,manualClock ?
        {...options,env:{...process.env,EFFETUNE_AUDIO_ENGINE_NULL:'0'}} : options);
    }
    await start.apply(this,args);
    const child = this.active.proc.child;
    globalThis.closeFixtureAudioEngine = () => { manualClock = false; return child.kill(); };
  };
}

// Native input and tab capture require a visible window on the test display.
installTestWindowPolicy({ visible: true, focusable: process.env.EFFETUNE_BROWSER_TEST_NATIVE_INPUT === '1' });

// Tests that never open the Browser view (System Audio) run without a fixture origin.
const origin = process.env.EFFETUNE_BROWSER_FIXTURE_ORIGIN;
const fixtureDirectory = path.join(__dirname, '../fixtures/desktop-browser');
const certificate = fs.readFileSync(path.join(fixtureDirectory, 'cert.pem'), 'utf8').replace(/\s/g, '');
app.setAppPath(path.resolve(__dirname, '../..'));
process.on('uncaughtExceptionMonitor', error => {
  process.stderr.write(`Browser fixture uncaught exception: ${error.stack}\n`);
});
for (const event of ['before-quit', 'will-quit', 'quit']) {
  app.on(event, () => process.stderr.write(`Browser fixture lifecycle: ${event}\n`));
}
app.on('browser-window-created', (_event, window) => {
  const id = window.id;
  for (const event of ['close', 'closed']) {
    window.on(event, () => process.stderr.write(`Browser fixture window ${id}: ${event}\n`));
  }
});

// Trust the fixture before Chromium reaches production's certificate-error denial.
if (origin) app.whenReady().then(() => {
  const browserSession = session.fromPartition('persist:effetune-browser');
  browserSession.webRequest.onBeforeRequest({ urls: ['https://effetune.frieve.com/streaming/'] }, (_request, callback) => {
    callback({ redirectURL: `${origin}/source?default-start-page=1` });
  });
  browserSession.setCertificateVerifyProc((request, callback) => {
    callback(request.hostname === new URL(origin).hostname &&
      request.certificate.data.replace(/\s/g, '') === certificate ? 0 : -3);
  });
});

globalThis.browserFixture = {
  contents() {
    const mainWindow = getMainWindow();
    return mainWindow?.contentView.children.find(view =>
      view.webContents?.getURL().startsWith(`${origin}/`))?.webContents;
  },
  async createObserver(inputLabel) {
    const observer = new BrowserWindow({ show: false, webPreferences: {
      partition: 'browser-test-output-observer', sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false
    } });
    const observerContents = observer.webContents;
    const allowPermission = (sender, permission) => sender === observerContents &&
      (permission === 'media' || (!inputLabel && permission === 'display-capture'));
    observerContents.session.setPermissionCheckHandler(allowPermission);
    observerContents.session.setPermissionRequestHandler((sender, permission, callback) =>
      callback(allowPermission(sender, permission)));
    observerContents.session.setDisplayMediaRequestHandler((request, callback) => {
      const target = this.contents();
      if (inputLabel || request.frame !== observerContents.mainFrame || !request.audioRequested || !target) {
        callback({});
        return;
      }
      // System loopback is a measurement instrument only, never the app input.
      callback({ video: target.mainFrame, audio: 'loopback' });
    });
    try {
      await observer.loadFile(path.join(fixtureDirectory, 'observer.html'));
      globalThis.browserFixtureObserver = observer;
      const mode = inputLabel ? 'Virtual-device' : 'System-loopback';
      return await observerContents.executeJavaScript(`startObserver(${JSON.stringify(inputLabel)}).catch(error => {
        throw new Error('${mode} observer: ' + error.name + ': ' + error.message);
      })`, true);
    } catch (error) {
      observer.destroy();
      globalThis.browserFixtureObserver = null;
      throw error;
    }
  },
  async measureOutput() {
    return globalThis.browserFixtureObserver.webContents.executeJavaScript('measureOutput()');
  },
  async closeObserver() {
    const observer = globalThis.browserFixtureObserver;
    if (!observer || observer.isDestroyed()) return;
    await observer.webContents.executeJavaScript('stopObserver()');
    observer.destroy();
    globalThis.browserFixtureObserver = null;
  }
};

require('../../electron/main.js');
