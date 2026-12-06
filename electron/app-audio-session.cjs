'use strict';

const { randomUUID } = require('node:crypto');

const reasons = new Set(['permissionDenied','unconfirmed','targetEnded','outputChanged','inputLost',
  'localDisabled','conflict','cancelled','stopped','reselect','stopUnconfirmed']);

// All identifiers from HAL stay behind this particular child's control pipe. The dialog
// receives fresh handles even if two engine processes return identical candidate tokens.
class AppAudioSession {
  constructor({send, notify, terminate, localEnabled, targetStore}) {
    Object.assign(this, {send, notify, terminate, localEnabled, targetStore});
    this.serial = 0;
    this.intent = 0;
    this.candidates = new Map();
    this.generation = 0;
    this.waiting = null;
    this.outputGeneration = null;
    this.delayRequest = 0;
    this.localApplied = false;
  }

  invalidateList() {
    this.candidates.clear();
    this.listing?.finish([]);
  }

  list() {
    this.invalidateList();
    if (this.retiring) return Promise.resolve([]);
    const requestId = ++this.serial;
    return new Promise(resolve => {
      const finish = apps => {
        clearTimeout(timer);
        this.listing = null;
        resolve(apps);
      };
      const timer = setTimeout(() => finish([]), 5000);
      this.listing = {requestId, finish};
      this.send({type:'listTapApps', requestId});
    });
  }

  receiveList(message) {
    if (!this.listing || this.listing.requestId !== message.requestId) return;
    const apps = [];
    for (const item of Array.isArray(message.apps) ? message.apps : []) {
      if (typeof item?.name !== 'string' || typeof item.outputName !== 'string' ||
          typeof item.token !== 'string' || !item.token || typeof item.sameOutput !== 'boolean') continue;
      const token = randomUUID();
      const app = {token, name:item.name, outputName:item.outputName, sameOutput:item.sameOutput};
      this.candidates.set(token,{...app, token:item.token, identity:item.identity, incarnation:item.incarnation});
      apps.push(app);
    }
    this.listing.finish(apps);
  }

  canListen() {
    return this.localEnabled() && this.localApplied;
  }

  invalidateOutput() {
    this.outputGeneration = null;
    this.localApplied = false;
    this.awaitingLocalRequest = true;
    this.updateWatch();
  }

  localIntentChanged(enabled) {
    this.localApplied = false;
    this.awaitingLocalRequest = true;
    this.invalidateList();
    this.updateWatch();
    if (!enabled) return this.stop('localDisabled');
  }

  retire() {
    this.retiring = true;
    this.clearWaiting();
    return this.stop('outputChanged');
  }

  restore() {
    if (this.retiring || this.current || this.waiting) return {ok:false};
    const target = this.targetStore?.load();
    if (!target) return {ok:false};
    this.target = target;
    if (target.blocked) {
      const generation = ++this.generation;
      this.notify({type:'inputState', source:'processTap', state:'failed', generation,
        reason:target.blocked, name:target.name, outputName:target.outputName});
      return {ok:false,reason:target.blocked};
    }
    return this.waitForTarget();
  }

  waitForTarget(skipIncarnation) {
    if (!this.target || this.retiring) return {ok:false};
    const generation = ++this.generation;
    this.waiting = {generation, skipIncarnation};
    const {name, outputName} = this.target;
    this.notify({type:'inputState', source:'processTap', state:'waiting', generation, name, outputName});
    this.updateWatch();
    return {ok:true, generation};
  }

  updateWatch() {
    const wait = this.waiting;
    if (!wait) return;
    if (this.canListen() && !this.retiring && !wait.requestId) {
      wait.requestId = ++this.serial;
      this.send({type:'watchTapApp', requestId:wait.requestId, identity:this.target.identity,
        ...(wait.skipIncarnation && {skipIncarnation:wait.skipIncarnation})});
    } else if (wait.requestId && (!this.canListen() || this.retiring)) {
      wait.requestId = 0;
      this.send({type:'watchTapApp', requestId:0});
    }
  }

  clearWaiting(reason) {
    if (!this.waiting) return;
    const {generation, requestId} = this.waiting;
    if (requestId) this.send({type:'watchTapApp', requestId:0});
    this.waiting = null;
    if (reason) this.notify({type:'inputState', source:'processTap', state:'stopped',
      generation, reason, name:this.target?.name, outputName:this.target?.outputName});
  }

  select(token) {
    const app = this.candidates.get(token);
    this.invalidateList();
    if (!app || this.retiring) return {ok:false, reason:'reselect'};
    if (!app.sameOutput) return {ok:false, reason:'outputChanged'};
    if (this.current) {
      const intent = ++this.intent;
      const released = this.stop('reselect');
      return released.then(result => result.ok && !result.restartRequired && !this.retiring && this.intent === intent
        ? this.choose(app) : {ok:false,reason:'reselect'});
    }
    ++this.intent;
    return this.choose(app);
  }

  choose(app) {
    this.clearWaiting();
    if (app.identity) {
      this.target = {identity:app.identity, name:app.name, outputName:app.outputName};
      this.targetStore?.save(this.target);
    }
    if (!this.canListen()) return this.target ? this.waitForTarget() : {ok:false, reason:'localDisabled'};
    return this.prepare(app);
  }

  prepare(app) {
    // If the process exits inside the OS consent call, a restart must not prompt again.
    if (this.target) this.targetStore?.save({...this.target, blocked:'unconfirmed'});
    const generation = ++this.generation;
    this.current = {generation, app, state:'preparing'};
    this.publish('preparing');
    this.send({type:'prepareTap', generation, token:app.token});
    return {ok:true, generation};
  }

  publish(state, reason) {
    const {generation, app} = this.current;
    this.notify({type:'inputState', source:'processTap', generation, state,
      ...(reason && {reason}), name:app.name, outputName:app.outputName});
  }

  stop(reason) {
    this.invalidateList();
    if (!reason) {
      ++this.intent;
      this.clearWaiting('stopped');
      this.target = null;
      this.targetStore?.save(null);
    }
    const tap = this.current;
    if (!tap) return Promise.resolve(this.releaseResult || {ok:true});
    if (tap.release) return tap.release;
    tap.reason = reason || (tap.state === 'preparing' ? 'cancelled' : 'stopped');
    tap.state = 'stopping';
    this.publish('stopping');
    tap.release = new Promise(resolve => { tap.resolve = resolve; });
    // A consent dialog can block HAL indefinitely. Only the owning child's actual exit
    // can replace its cleanup acknowledgement. No other source may use this deadline as an ACK.
    tap.timer = setTimeout(() => this.endOwner(), 1200);
    this.send({type:'stopTap', generation:tap.generation,...(reason === 'localDisabled' && {reason})});
    return tap.release;
  }

  endOwner() {
    if (this.endingOwner) return;
    this.endingOwner = true;
    this.notify({type:'appAudioOwnerRetiring',reason:this.current.reason});
    this.terminate();
  }

  receive(message) {
    if (message.type === 'tapMatch' || message.type === 'tapWake') {
      const wait = this.waiting;
      if (wait?.requestId && wait.requestId === message.requestId && this.canListen() && !this.retiring) {
        if (message.type === 'tapWake') {
          this.notify({type:'appAudioWake',generation:wait.generation});
        } else {
          this.waiting = null; // The sidecar disarms itself when it delivers this token.
          this.prepare({...this.target, token:message.token, incarnation:message.incarnation,
            name:message.name, outputName:message.outputName});
        }
      }
      return true;
    }
    if (message.type === 'tapApps') { this.receiveList(message); return true; }
    const tap = this.current;
    if (message.type === 'tapPrepared') {
      // Registration includes the native consent probe. A normal reload after this
      // acknowledgement can restore the selection even before the first audio frames.
      if (this.target && tap?.generation === message.generation && this.target.identity === tap.app.identity) {
        const {identity, name, outputName} = tap.app;
        this.target = {identity, name, outputName};
        this.targetStore?.save(this.target);
      }
      if (tap?.generation === message.generation && tap.state === 'preparing') {
        if (this.canListen()) {
          tap.state = 'starting';
          this.send({type:'startTap', generation:tap.generation});
        } else void this.stop('localDisabled');
      }
      return true;
    }
    if (message.type === 'inputState' && message.source === 'processTap') {
      if (!tap || tap.generation !== message.generation) return true;
      if (message.reason === 'stopUnconfirmed') {
        if (!tap.release) void this.stop('reselect');
        this.endOwner();
      } else if (message.state === 'failed' || message.state === 'stopped') {
        const denied = message.reason === 'permissionDenied' || message.reason === 'unconfirmed';
        const reason = (denied && this.target && message.reason) || tap.reason || (reasons.has(message.reason) ? message.reason :
          message.state === 'failed' ? 'unconfirmed' : 'stopped');
        const transient = ['targetEnded','inputLost','outputChanged','localDisabled','conflict','suspended','cancelled'].includes(reason);
        if (this.target && transient) this.targetStore?.save(this.target);
        if (this.target && transient && !this.retiring) {
          this.released();
          this.waitForTarget(reason === 'inputLost' ? tap.app.incarnation : undefined);
        } else {
          if (this.target && !transient) {
            this.target.blocked = reason;
            this.targetStore?.save(this.target);
          }
          this.publish(message.state,reason);
          this.released();
        }
      } else if (message.state === 'processing' && tap.state === 'starting') {
        tap.state = 'processing';
        this.publish('processing');
      }
      return true;
    }
    if (message.type === 'sessionState' && message.state === 'open') {
      if (this.outputGeneration != null && this.outputGeneration !== message.outputGeneration)
        this.awaitingLocalRequest = true;
      this.outputGeneration = message.outputGeneration;
      this.localApplied = false;
      this.invalidateList();
    } else if (message.type === 'deviceReset' && message.direction === 'output') {
      this.invalidateOutput();
      void this.stop('outputChanged');
    } else if (message.type === 'networkDelayApplied' && !message.branch &&
        Number.isSafeInteger(this.outputGeneration) && message.outputGeneration === this.outputGeneration &&
        !this.awaitingLocalRequest && message.requestId === this.delayRequest) {
      this.localApplied = message.localEnabled === true;
    }
    this.updateWatch();
    return false;
  }

  outgoing(message) {
    if (message.type === 'setNetworkOutputLocalDelay' && !message.branch) {
      this.delayRequest = message.requestId ?? 0;
      this.localApplied = false;
      if (this.outputGeneration != null && message.localEnabled === this.localEnabled()) this.awaitingLocalRequest = false;
      if (message.localEnabled === false) void this.stop('localDisabled');
    } else if (message.type === 'openSession' || this.current && ['stopStream','replaceInput'].includes(message.type)) {
      if (message.type === 'openSession' && this.outputGeneration != null) this.invalidateOutput();
      void this.stop(message.type === 'stopStream' ? 'suspended' : 'outputChanged');
    }
    this.updateWatch();
  }

  released(result = {ok:true}) {
    clearTimeout(this.current?.timer);
    this.current?.resolve?.(result);
    this.current = null;
  }

  ownerExited() {
    this.waiting = null;
    this.invalidateList();
    this.releaseResult = this.endingOwner && !this.retiring ? {ok:true,restartRequired:true} : {ok:true};
    this.retiring = true;
    this.released(this.releaseResult);
  }
}

module.exports = { AppAudioSession };
