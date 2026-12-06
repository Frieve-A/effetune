import { APP_AUDIO_INPUT_DEVICE_ID, NO_AUDIO_INPUT_DEVICE_ID } from '../audio/audio-device-constants.js';
import { ResumeKind } from '../audio/power-policy.js';

const prefix = 'dialog.audioConfig.appAudio.';
const activeStates = new Set(['preparing', 'processing', 'stopping']);

export class AppAudioInput extends EventTarget {
  constructor(manager, connection) {
    super();
    this.manager = manager;
    this.connection = connection;
    this.intent = 0;
    this.generation = 0;
    this.state = 'stopped';
    this.hasSelection = false;
  }

  get busy() { return activeStates.has(this.state) || this.reason === 'stopUnconfirmed'; }
  get waiting() { return this.state === 'waiting'; }
  get message() {
    const key = this.waiting ? 'waiting' : this.reason || (this.busy ? this.state : null);
    return key ? window.uiManager.t(prefix + key,{app:this.name, output:this.outputName}) : '';
  }

  list() { return this.manager.bridge.listApps(this.connection); }

  // A connected Browser capture or a paused player's gain node can stay in the graph
  // indefinitely. Only an active transport can take the configured input out of the mix.
  shouldMix() {
    const player = this.manager.powerPolicyController?.player ?? window.uiManager?.audioPlayer;
    if (!this.manager.filePlayback?.current && !player?.stateManager?.getStateSnapshot?.().isPlaying) return true;
    return player?.contextManager?.shouldMixInputWithPlayer?.() ??
      (this.manager.ioManager.browserInput?.selected === true || this.manager.preferences?.useInputWithPlayer === true);
  }

  syncMix() {
    const manager = this.manager;
    if (manager.preferences?.inputDeviceId !== APP_AUDIO_INPUT_DEVICE_ID || manager.openSettings?.inputDeviceId) return;
    const enabled = this.shouldMix();
    if (manager.inputMixEnabled !== enabled) manager.send({type:'setInputMix',enabled});
  }

  restore() {
    if (this.restoreConnection === this.connection) return;
    this.restoreConnection = this.connection;
    this.syncMix();
    const restored = this.manager.bridge.restoreApp?.(this.connection);
    restored?.catch(error => console.warn('App Audio selection restoration:',error));
  }

  async wake(generation) {
    if (!this.waiting || generation !== this.generation || this.waking === generation) return;
    const power = this.manager.powerPolicyController;
    if (!power?.started) return;
    this.waking = generation;
    const release = power.acquireLease('app-audio-wake',{mode:'force-active'});
    try {
      await power.ensureActive(ResumeKind.ROUTE_ACTIVATION,'app-audio-wake');
    } catch (error) { console.warn('App Audio wake:',error); }
    finally { release(); if (this.waking === generation) this.waking = null; }
  }

  update(state, reason) {
    this.state = state;
    this.reason = reason;
    if (state !== 'preparing' && state !== 'stopping') {
      this.releasePower?.();
      this.releasePower = null;
    }
    this.dispatchEvent(new Event('change'));
    if (state === 'preparing' || state === 'stopping') {
      if (!this.banner) {
        this.banner = document.createElement('div');
        this.banner.className = 'app-audio-connection';
        this.banner.setAttribute('role','status');
        this.bannerText = document.createElement('span');
        this.bannerButton = document.createElement('button');
        this.bannerButton.type = 'button';
        this.bannerButton.className = 'header-button';
        this.bannerButton.textContent = window.uiManager.t(prefix + 'cancel');
        this.bannerButton.addEventListener('click', () => void this.stop());
        this.banner.append(this.bannerText,this.bannerButton);
        document.body.appendChild(this.banner);
      }
      this.bannerText.textContent = this.message;
      this.bannerButton.disabled = state === 'stopping';
    } else {
      this.banner?.remove();
      this.banner = null;
      if (reason && !this.waiting) window.uiManager?.setError?.(prefix + reason,state === 'failed',{app:this.name,output:this.outputName});
    }
  }

  async select(app) {
    if (!app || this.state === 'stopping' || this.reason === 'stopUnconfirmed' || this.manager.failed) return false;
    this.restoreConnection = this.connection;
    const manager = this.manager;
    const replacing = this.hasSelection || this.busy;
    const intent = ++this.intent;
    // While replacing, only the owner knows when the previous app has actually stopped.
    if (!replacing) {
      this.name = app.name;
      this.outputName = app.outputName;
      if (manager.powerPolicyController?.started)
        this.releasePower = manager.powerPolicyController.acquireLease('app-audio-connect',{mode:'force-active'});
      this.update('preparing');
    }
    const reject = reason => {
      if (replacing) window.uiManager?.setError?.(prefix + reason,true,{app:app.name,output:app.outputName});
      else this.update('failed',reason);
      return false;
    };
    try {
      // Applying App Audio also releases the previously selected hardware input when the
      // candidate cannot start. The saved input kind must never silently leave a microphone live.
      if (manager.openSettings.inputDeviceId) {
        const result = await manager.replaceInput(NO_AUDIO_INPUT_DEVICE_ID);
        if (result.state !== 'none') throw new Error('Previous input was not released');
      }
      if (intent !== this.intent) return false;
      if (manager._networkOutputLocalDelay?.localEnabled === false) return reject('localDisabled');
      await manager.powerPolicyController?.ensureActive(ResumeKind.ROUTE_ACTIVATION,'app-audio-selection');
      if (intent !== this.intent) return false;
      this.syncMix();
      const result = await manager.bridge.selectApp(this.connection, app.token);
      if (intent !== this.intent) return false;
      if (!result?.ok) return reject(result?.reason || 'unconfirmed');
      return true;
    } catch (error) {
      console.warn('App Audio selection:',error);
      return intent === this.intent ? reject('unconfirmed') : false;
    }
  }

  receive({generation,state,reason,name,outputName}) {
    if (generation < this.generation || this.state === 'stopping' && ['preparing','processing'].includes(state)) return;
    this.generation = generation;
    this.name = name;
    this.outputName = outputName;
    this.hasSelection = !!name && state !== 'stopped';
    if (state === 'preparing' && !this.releasePower && this.manager.powerPolicyController?.started)
      this.releasePower = this.manager.powerPolicyController.acquireLease('app-audio-connect',{mode:'force-active'});
    this.update(state,reason);
    if (state === 'processing' || this.waiting || state === 'stopped' || state === 'failed') {
      this.manager.ioManager.setInput(state === 'processing' ? 'acquired' : 'none',true);
    }
  }

  stop(reason) {
    if (this.release) return this.release;
    if (!this.busy && reason) return Promise.resolve(true);
    this.restoreConnection = this.connection;
    ++this.intent;
    const terminal = reason || (this.state === 'preparing' ? 'cancelled' : 'stopped');
    this.update('stopping');
    this.release = Promise.resolve(this.manager.bridge.stopApp(this.connection,reason)).then(async result => {
      if (!result?.ok) throw new Error('The owning engine did not confirm release');
      if (result.restartRequired && !await this.manager.restoreAppAudioOwner()) return false;
      if (this.manager.failed) return false;
      if (!reason) this.hasSelection = false;
      if (this.state === 'stopping') this.update('stopped',terminal);
      if (result.restartRequired && reason) this.restore();
      return true;
    }).catch(error => {
      console.warn('App Audio release:',error);
      this.update('failed','stopUnconfirmed');
      return false;
    }).finally(() => { this.release = null; });
    return this.release;
  }
}
