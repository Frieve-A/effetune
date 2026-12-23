import { NATIVE_COUNTERS, closeNativeCounterIntervals, recordDiagnosticEvent, recordNativeCounters } from '../diagnostics/diagnostic-log.js';
import { AudioManager } from '../audio-manager.js';
import { DSP_PARAM_PACKERS } from '../audio/dsp-params.generated.js';
import { APP_AUDIO_INPUT_DEVICE_ID, NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID } from '../audio/audio-device-constants.js';
import { saveAudioPreferences } from '../electron/audio-preference-store.js';
import { desktopBufferSettings } from '../audio/native-buffer-settings.js';
import { channelMapFor, outputChannelMapFor } from '../audio/device-channel-maps.js';
import { EnginePort, unpackSpectrumOverlay } from './engine-endpoint.js';
import { NativeInputAdapter } from './input-adapter.js';
import { unpackCheckpoints } from './instrument-transport.js';
import { audiblePlaybackPosition } from '../audio/visual-sync.js';
import { connectAudioEngine, DRIVER_RESPONSE_TIMEOUT_MS, waitForEvent } from './engine-connection.js';
import { NativeFilePlayback } from './file-playback.js';
import { AppAudioInput } from './app-audio-input.js';

const FEED_BATCH_FRAMES = 512;
const DEVICE_COMMANDS = new Set(['openSession','releaseRecovery','flushFeed','startStream','stopStream','replaceInput','asioControlPanel']);
const DEVICE_ERRORS = {unavailable:'unavailable',unsupportedFormat:'format',permission:'permission',busy:'busy',
  channelsUnavailable:'channelsUnavailable'};
const EXCLUSIVE_DEVICE_ERRORS = {busy:'exclusiveBusy',unsupportedFormat:'exclusiveFormat',exclusiveNotAllowed:'exclusiveNotAllowed'};

function outputErrorKey(reason, driver, wasapiExclusive, fallback) {
  const key = driver === 'asio' && (reason === 'unavailable' || reason === 'busy') ? 'asioUnavailable'
    : driver === 'wasapi' && wasapiExclusive && Object.hasOwn(EXCLUSIVE_DEVICE_ERRORS,reason) ? EXCLUSIVE_DEVICE_ERRORS[reason]
    : Object.hasOwn(DEVICE_ERRORS,reason) ? DEVICE_ERRORS[reason] : fallback;
  return 'dialog.audioConfig.driver.' + key;
}

// A specific hardware input that fails to open falls back to the system default.
// An ASIO input belongs to the output driver, so another device never replaces it.
// Missing channels need a new choice from the user, not another device.
const fallsBackToDefault = (id, reason) => reason !== 'permission' && reason !== 'channelsUnavailable' &&
  !!id && id !== 'default' && !id.startsWith('asio:') &&
  id !== NO_AUDIO_INPUT_DEVICE_ID && id !== SYSTEM_AUDIO_INPUT_DEVICE_ID && id !== APP_AUDIO_INPUT_DEVICE_ID;

export class NativeAudioManager extends AudioManager {
  get isElectronNative() { return true; }
  connectEngine(driver,options) { return connectAudioEngine(driver,options); }
  requestMicrophoneAccess() { return window.electronAPI.requestMicrophoneAccess(); }

  constructor(pipelineManager, {bridge = window.electronAPI.audioEngine} = {}) {
    super(pipelineManager, {externalInput:true});
    // Plugin payloads and execution reports use the sidecar's parameter layouts from startup.
    window.dspParamPackers = DSP_PARAM_PACKERS;
    this.bridge = bridge;
    this.filePlayback = new NativeFilePlayback(this);
    this.ioManager = new NativeInputAdapter(this);
    this.pipelineProcessor.ioManager = this.ioManager;
    this.engineEvents = new EventTarget();
    if (this.isIOSCoreAudio) this.contextManager.requiresWebAudioFeed = () => this.webFeedSources?.size > 0;
    this.engineLifetime = new AbortController();
    this.endpoints = [];
    this.feedGeneration = 0;
    this.inputRequest = 0;
    this.parallelRequest = 0;
    this.clockOffsets = [];
    this.presentationOffset = null;
    this.heldPresentationSeconds = null;
    this.contextManager.suspendForPowerPolicy = async () => {
      if (this.failed || !await this.streamState(false)) return false;
      this.contextManager._intentionalPowerSuspend = true;
      if (this.audioContext.state !== 'suspended') await this.audioContext.suspend();
      return true;
    };
    this.contextManager.resumeForPowerPolicy = async () => {
      if (!this.control || this.failed) return false;
      if (!this.isIOSCoreAudio || this.webFeedSources?.size) await this.audioContext.resume();
      this.contextManager._intentionalPowerSuspend = false;
      return this.streamState(true);
    };
  }
  send(message) {
    if (message.type === 'fadeOutput') {
      if (!message.branch) {
        this.outputTarget = message.gain;
        if (this.endpoints[1]) this.send({...message,branch:1});
      }
      if (this.capacityOutputHeld) message = {...message,gain:0};
    }
    if (message.type === 'setInputMix') {
      if (this.preferences?.inputDeviceId === APP_AUDIO_INPUT_DEVICE_ID && this.appAudio && !this.openSettings?.inputDeviceId)
        message = {...message,enabled:this.appAudio.shouldMix()};
      this.inputMixEnabled = message.enabled;
      if (message.enabled && !this.ioManager.inputMixAllowed()) message = {...message,enabled:false};
    }
    const branch = message.branch || 0;
    const epoch = this.ready?.[branch]?.endpointEpoch;
    if (branch && !epoch) {
      this.endpoints[branch]?.port.pendingCommands?.push(message);
      return;
    }
    // Device-wide commands stay valid across endpoint rebuilds; scoping them
    // would make the sidecar answer endpointRetired, which these waits ignore.
    const scoped = epoch && !DEVICE_COMMANDS.has(message.type);
    this.control?.postMessage(scoped ? {...message,endpointEpoch:epoch} : message);
  }
  waitFor(type, accept, timeoutMs) {
    return waitForEvent(this.engineEvents,type,event => accept(event.detail),timeoutMs,this.engineLifetime.signal);
  }
  async request(message, type, accept = () => true) {
    const reply = this.waitFor(type,accept);
    this.send(message);
    return (await reply).detail;
  }
  async streamState(start) {
    if (!start && this.appAudio?.busy && !await this.appAudio.stop('suspended')) return false;
    this.streamRequested = start;
    const desired = start ? 'running' : 'stopped';
    const reply = await this.request({type:start ? 'startStream' : 'stopStream'}, 'sessionState',
      state => state.state === desired || state.state === 'failed');
    if (reply.state === desired && !start) this.resetClock();
    return reply.state === desired;
  }
  resetClock() {
    if (this.clock) this.heldPresentationSeconds = this.getPresentationRenderSeconds();
    this.clock = null;
    this.clockOffsets.length = 0;
    this.frameOffset = 0;
    this.telemetryHub?.clearVisualSyncQueue?.();
  }
  waitForNativeClock(timeoutMs) {
    if (this.clock) return;
    if (!this.nativeClockWait) {
      let finish;
      const promise = new Promise(resolve => {
        finish = () => {
          clearTimeout(timer);
          this.nativeClockWait = null;
          resolve();
        };
        const timer = setTimeout(finish,timeoutMs);
      });
      this.nativeClockWait = {promise,finish};
    }
    return this.nativeClockWait.promise;
  }
  observeClock(data) {
    const context = this.audioContext;
    const pipelineFrame = data.clockPipelineFrame ?? data.pipelineFrame;
    const timeNs = data.clockTimeNs ?? data.timeNs;
    if (!context || !Number.isFinite(pipelineFrame) || !(timeNs > 0)) return;
    const now = performance.now();
    const engineMs = timeNs / 1e6;
    this.clockOffsets.push(now - engineMs);
    if (this.clockOffsets.length > 100) this.clockOffsets.shift();
    const time = engineMs + Math.min(...this.clockOffsets);
    this.frameOffset = Math.round((context.currentTime - (now - time) / 1000) * context.sampleRate - pipelineFrame);
    this.presentationOffset ??= this.frameOffset;
    this.clock = {...this.clock,...(data.clockTimeNs ? {} : data),pipelineFrame,time};
    this.nativeClockWait?.finish();
  }
  getEngineClock() {
    if (!this.clock) return null;
    return {frame:this.clock.pipelineFrame,time:this.clock.time};
  }
  getNativeRenderFrameAt(time) {
    if (!this.clock) return null;
    // pipelineFrame is the session position at the start of the observed device callback.
    return this.clock.pipelineFrame + (time - this.clock.time) * this.audioContext.sampleRate / 1000 + this.frameOffset;
  }
  toEngineFrame(frame) { return Math.max(0,Math.round(frame - (this.frameOffset || 0))); }
  _getDeviceLatencyFrames(context) {
    if (!context || !this.session) return 0;
    const frames = this.clock?.outputLatencyFrames ?? this.session.outputLatencyFrames ?? 0;
    return frames * context.sampleRate / this.session.deviceRate + (this.clock?.outputConverterDelayFrames || 0);
  }
  getOutputLatencySeconds(includeFeed = false) {
    if (!this.audioContext) return 0;
    const feed = includeFeed ? FEED_BATCH_FRAMES + (this.clock?.feedDelayFrames || 0) : 0;
    return (this._getDeviceLatencyFrames(this.audioContext) + feed) / this.audioContext.sampleRate;
  }
  // The render origin lives for the engine timeline, until the next primary dspReady.
  _presentationShiftSeconds() {
    return this.presentationOffset != null ? (this.presentationOffset - this.frameOffset) / this.audioContext.sampleRate : 0;
  }
  getPresentationRenderSeconds(time = performance.now()) {
    const frame = this.getNativeRenderFrameAt(time);
    if (frame === null) return this.heldPresentationSeconds ?? (this.audioContext?.currentTime || 0);
    return frame / this.audioContext.sampleRate + this._presentationShiftSeconds();
  }
  getAudibleContextMs(time) {
    return (this.getPresentationRenderSeconds(time) - this.getOutputLatencySeconds()) * 1000;
  }
  _visualSyncNow() {
    const network = this.visualSyncEnabled && (this.networkRoute?.receiveId != null ||
      this._networkOutputLocalDelay?.active && (this.networkRoute?.sendId != null || this._appliedNetworkDelay?.syncDelayMs > 0));
    return network ? this.getPresentationRenderSeconds() * 1000 : this.getAudibleContextMs();
  }
  _resolveVisualSyncDue(...args) {
    const due = super._resolveVisualSyncDue(...args);
    // Native port delivery resolves the deadline synchronously with frame conversion.
    return Number.isFinite(due) ? due + this._presentationShiftSeconds() * 1000 : due;
  }
  // A MIDI `frame` is the engine frame at which `position` was rendered; the engine clock
  // carries it to the heard frame so the position advances smoothly between reports.
  getAudiblePlaybackPosition(position,playbackSpeed,{source,frame} = {}) {
    const midi = source === 'midi';
    const context = this.audioContext;
    if (midi && Number.isFinite(frame) && this.clock && context) {
      const rate = context.sampleRate;
      const heard = this.clock.pipelineFrame + (performance.now() - this.clock.time) * rate / 1000 -
        this._getDeviceLatencyFrames(context);
      return position + (heard - this.getTotalPipelineLatencySamples() - frame) / rate * playbackSpeed;
    }
    const file = !midi && this.filePlayback?.current;
    const converter = file && this.clock?.fileTrack === file.track ? this.clock.fileConverterDelayFrames || 0 : 0;
    return audiblePlaybackPosition({position,playbackSpeed,latencySeconds:this.getOutputLatencySeconds(!midi && !file) +
      (context ? (this.getTotalPipelineLatencySamples() + converter) / context.sampleRate : 0)});
  }
  setNetworkOutputPort(port) { port?.close(); }
  setNetworkOutputLocalDelay(active,delayMs,localEnabled = true,syncDelayMs = 0,syncRevision = 0) {
    const changed = this._networkOutputLocalDelay?.localEnabled !== localEnabled;
    super.setNetworkOutputLocalDelay(active,delayMs,localEnabled,syncDelayMs,syncRevision);
    if (this.appAudio && changed) {
      if (!localEnabled && this.appAudio.busy) void this.appAudio.stop('localDisabled');
      this.appAudio.dispatchEvent(new Event('change'));
    }
  }
  getNativeSampleRate() { return this.session?.sampleRate || this.audioContext?.sampleRate || 48000; }
  failOutput(reason) {
    if (this.failed) return;
    this.failed = true;
    if (this.appAudio?.busy) this.appAudio.update('failed',this.replacingAppAudioOwner ? 'unconfirmed' : 'stopUnconfirmed');
    closeNativeCounterIntervals();
    this.diagnosticActivity = 'stopped';
    this.ioManager.endSystemAudio(true);
    void this.bridge.stop(this.connectionToken).catch(error => console.warn('Audio driver shutdown:',error));
    this.engineLifetime.abort(new Error('The audio driver stopped'));
    this._cancelPendingDspControlRequests();
    this.resetClock();
    this.dspCapabilities = window.dspCapabilities = null;
    this.outputErrorKey = outputErrorKey(reason,this.preferences?.audioDriver,this.openSettings?.wasapiExclusive,'stopped');
    window.uiManager?.setError?.(this.outputErrorKey,true);
  }
  _setAudioPreferencesMirror(preferences) {
    super._setAudioPreferencesMirror(preferences);
    this.preferences = preferences;
  }
  // ASIO has no default output, and switching to an unrelated driver would hide the failure.
  get fallsBackToDefaultOutput() {
    return this.preferences?.audioDriver !== 'asio' && this.openSettings?.outputDeviceId !== 'default';
  }
  async openDefaultOutput() {
    if (this.appAudio?.busy && !await this.appAudio.stop('outputChanged')) throw new Error('App Audio release failed');
    const settings = {...this.openSettings,outputDeviceId:'default',outputChannelMap:undefined};
    if (settings.inputDeviceId === SYSTEM_AUDIO_INPUT_DEVICE_ID &&
        !(await this.ioManager.evaluateSystemAudioGuard(settings.outputDeviceId)).allowed) settings.inputDeviceId = '';
    let result;
    try {
      result = await this.request(settings,'sessionState',s => s.state === 'open' || s.state === 'failed');
    } catch (error) {
      this.ioManager._recordOutputFallback?.(this.preferences, 'deviceUnavailable', 'unknown', {errorName:error?.name});
      throw error;
    }
    this.ioManager._recordOutputFallback?.(this.preferences, 'deviceUnavailable',
      result.state === 'open' ? 'success' : 'failed', {failureReason:result.reason});
    if (result.state === 'open') {
      this.openSettings = settings;
      this.ioManager.currentOutputDeviceId = 'default';
      // Keep the selected device in preferences so the next session can reopen it.
    }
    return result;
  }
  async attachPorts(driver, previousToken) {
    this.diagnosticVariant = 'unknown';
    try {
      const {ports,variant,connectionToken,appAudioConnection} = await this.connectEngine(driver,
        {bridge:this.bridge,signal:this.engineLifetime.signal,previousToken});
      this.connectionToken = connectionToken;
      if (appAudioConnection) {
        if (this.appAudio) {
          this.appAudio.connection = appAudioConnection;
          this.appAudio.generation = 0;
        } else this.appAudio = new AppAudioInput(this,appAudioConnection);
      }
      this.diagnosticVariant = variant ?? 'single';
      [this.control,this.feedPort,this.filePort] = ports;
    } catch (error) {
      this.diagnosticVariant = error?.variant ?? 'unknown';
      throw error;
    }
    const control = this.control;
    control.onmessage = ({data}) => { if (control === this.control) this.receive(data); };
  }
  // A blocked consent call can require ending the owning process. Reuse the renderer
  // context, feed tap, and pending transport, but rebuild the native output and graph.
  async restoreAppAudioOwner() {
    this.replacingAppAudioOwner = true;
    const oldConnection = this.appAudio.connection;
    this.control = null;
    this.engineLifetime.abort(new Error('The previous audio engine closed'));
    this.engineLifetime = new AbortController();
    this._cancelPendingDspControlRequests();
    this.ready = [];
    this.resetClock();
    try {
      await this.attachPorts(this.preferences.audioDriver,oldConnection);
      if (this.appAudio.connection === oldConnection) throw new Error('Replacement engine lacks App Audio');
      const settings = {...this.openSettings,inputDeviceId:'',inputChannelMap:undefined};
      delete settings.loopbackEndpointId;
      this.openSettings = settings;
      const [opened, {detail:ready}] = await Promise.all([
        this.request(settings,'sessionState',s => s.state === 'open' || s.state === 'failed').then(state => {
          if (state.state !== 'open') throw new Error('Replacement output could not open');
          return state;
        }),
        this.waitFor('dspReady',s => !s.branch)
      ]);
      this.control.postMessage({type:'fadeOutput',gain:0,duration:0});
      this.inputMixEnabled = false;
      this.ioManager.setInput('none',true);
      this.send({type:'flushFeed',generation:++this.feedGeneration});
      this.tap.port.postMessage({port:this.feedPort,channels:opened.width,generation:this.feedGeneration},[this.feedPort]);
      this.feedPort = null;
      if (!await this.restorePrimary(ready,true) || this.failed || this.session.outputGeneration !== opened.outputGeneration)
        throw new Error('Replacement output changed during startup');
      return true;
    } catch (error) {
      console.warn('App Audio output restoration:',error);
      this.failOutput();
      return false;
    } finally { this.replacingAppAudioOwner = false; }
  }
  getDiagnosticNativeState() {
    const s = this.session;
    const settings = this.openSettings;
    const c = this.clock;
    return {
      variant:this.diagnosticVariant || 'notStarted',
      lastNotification:this.diagnosticNotification ?? null,
      confirmedActivity:this.diagnosticActivity || 'unknown',
      lastFailure:this.diagnosticFailure ?? null,
      session:s && {sampleRate:s.sampleRate,deviceRate:s.deviceRate,captureRate:s.captureRate,
        inputChannels:s.inputChannels,outputChannels:s.outputChannels,inputFailed:s.inputFailed,
        backend:s.backend,periodFrames:s.periodFrames,outputBufferFrames:s.outputBufferFrames,
        width:s.width,inputLatencyFrames:s.inputLatencyFrames,outputLatencyFrames:s.outputLatencyFrames},
      // The engine clock reports these only while the stream runs.
      latency:c && {outputLatencyFrames:c.outputLatencyFrames,inputLatencyFrames:c.inputLatencyFrames,
        outputConverterDelayFrames:c.outputConverterDelayFrames,captureTargetFrames:c.captureTargetFrames,
        captureConverterDelayFrames:c.captureConverterDelayFrames,
        feedFrames:FEED_BATCH_FRAMES + (c.feedDelayFrames || 0)},
      // Input frames consumed per pipeline frame; the input FIFO adjusts it to follow the output clock.
      captureRatio:c?.captureRatio ?? null,
      openSettings:settings && {sampleRate:settings.sampleRate,outputChannels:settings.outputChannels,
        outputChannelMap:settings.outputChannelMap,inputChannelMap:settings.inputChannelMap,
        resamplingQuality:settings.resamplingQuality,
        wasapiExclusive:!!settings.wasapiExclusive,...desktopBufferSettings(settings)},
      counters:this.diagnosticCounters ?? {}
    };
  }
  receive(data) {
    if (data.type === 'appAudioWake') {
      void this.appAudio?.wake(data.generation);
      return;
    }
    if (data.type === 'appAudioOwnerRetiring') {
      if (this.appAudio) void this.appAudio.stop(data.reason);
      return;
    }
    if (data.type === 'inputState' && data.source === 'processTap') {
      this.appAudio?.receive(data);
      return;
    }
    if (data.type === 'clock' || data.type === 'powerObservation') {
      this.diagnosticCounters ??= {};
      for (const key of NATIVE_COUNTERS) {
        if (Number.isFinite(data[key])) this.diagnosticCounters[key] = data[key];
      }
      recordNativeCounters(data);
      if (data.type === 'clock' && Number.isFinite(data.pipelineFrame)) {
        if (this.diagnosticActivity !== 'stopped' && data.pipelineFrame > this.diagnosticFrame) {
          this.diagnosticActivity = 'running';
        }
        this.diagnosticFrame = data.pipelineFrame;
      }
    } else if (data.type === 'sessionState') {
      const epochMs = Date.now();
      this.diagnosticNotification = {state:data.state,epochMs};
      this.diagnosticFrame = undefined;
      this.diagnosticActivity = ['closed','stopped'].includes(data.state) ? 'stopped' : 'unknown';
      if (data.state === 'failed') this.diagnosticFailure = {
        reason:['unavailable','busy','unsupportedFormat','exclusiveNotAllowed','permission','channelsUnavailable','internal'].includes(data.reason)
          ? data.reason : 'unknown',
        epochMs
      };
      if (data.state === 'closed') closeNativeCounterIntervals();
      recordDiagnosticEvent('sessionState', {state:data.state,reason:data.reason});
    } else if (data.type === 'deviceReset' || data.type === 'engineFailure' ||
        data.type === 'dspFailure' || data.type === 'inputState') {
      recordDiagnosticEvent(data.type, {state:data.state,reason:data.reason,stage:data.stage,
        direction:data.direction,reasons:data.reasons});
    }
    // The channel dialog offers these, also after an open failed for a missing channel.
    if (data.type === 'sessionState' && ['open','failed'].includes(data.state)) this.physicalOutputs = data.physicalOutputs;
    if (data.type === 'inputState') this.physicalInputs = data.physicalInputs;
    this.observeClock(data);
    if (this.fileRecoveryNeeded && this.filePlayback?.current?.generation !== this.fileRecoveryNeeded) {
      this.fileRecoveryNeeded = null;
    }
    if (data.type === 'clock' && this.clock && !this.fileRecoveryNeeded) this.filePlayback?.update(this.clock);
    if (data.type === 'fileEnded') this.filePlayback?.ended(data);
    if (data.type === 'fileNextResult') this.filePlayback?.reserveNext(data);
    if (Array.isArray(data.checkpoints)) {
      try { data = unpackCheckpoints(data); }
      catch (error) { console.warn('Audio sampler response:',error); return; }
    }
    if (data.type === 'sessionState' && data.state === 'open') {
      const widthChanged = this.tap && this.session.width !== data.width;
      const outputChanged = this.session && this.session.outputGeneration !== data.outputGeneration;
      this.expectRecovery = false;
      this.session = data;
      this.contextManager.outputChannelCount = data.width;
      if (widthChanged) {
        // Preserve the player's AudioContext, source connections and feed port.
        // The new generation discards any partially collected old-width PCM.
        this.tap.channelCount = data.width;
        for (const endpoint of this.endpoints) if (endpoint) endpoint.channelCount = data.width;
        this.flushFeed();
        if (!this.replacingAppAudioOwner) this.fileRecoveryNeeded ??= this.filePlayback?.current?.generation ?? null;
      }
      // A compatible output reopen reuses the DSP endpoint and therefore has
      // no dspReady or releaseRecovery notification to finish file recovery.
      if (this.fileRecoveryNeeded && !data.recoveryId) this.restoreFilePlayback();
      if (this.appAudio && outputChanged && !data.recoveryId && !this.replacingAppAudioOwner) {
        const delay = this._networkOutputLocalDelay;
        this.setNetworkOutputLocalDelay(delay.active,delay.delayMs,delay.localEnabled,delay.syncDelayMs,delay.syncRevision);
      }
    } else if (data.type === 'deviceReset' && data.direction === 'output') {
      this.expectRecovery = true;
      this.fileRecoveryNeeded = this.filePlayback?.current?.generation ?? null;
      this.resetClock();
    } else if (data.type === 'sessionState' && data.state === 'failed' && this.expectRecovery) {
      this.expectRecovery = false;
      if (data.reason === 'unavailable' && this.fallsBackToDefaultOutput) {
        // Dispatch this failed open before registering the fallback open's waiter.
        void Promise.resolve().then(() => this.openDefaultOutput()).then(result => {
          if (result.state !== 'open') this.failOutput(result.reason);
          else return this.powerPolicyController?.handleSystemAudioOutputChange();
        }).catch(error => { console.warn('Audio output recovery:',error); this.failOutput(); });
      } else this.failOutput(data.reason);
    } else if (data.type === 'dspReady') {
      if (!data.branch) {
        this.resetClock();
        this.presentationOffset = null;
        this.heldPresentationSeconds = null;
      }
      if (data.branch && (data.requestId !== this.parallelRequest || !this.endpoints[data.branch])) return;
      this.ready ??= [];
      this.ready[data.branch || 0] = data;
      const endpoint = this.endpoints[data.branch || 0];
      if (endpoint?.port.pendingCommands) {
        for (const message of endpoint.port.pendingCommands) this.send(message);
        delete endpoint.port.pendingCommands;
      }
      if (!data.branch && endpoint && data.recoveryId > 0) {
        this.startPrimaryRecovery(data);
      } else if (endpoint && (data.branch || !this.replacingAppAudioOwner)) this.restoreEndpoint(endpoint,data);
    } else if (data.type === 'inputState') {
      if (this.session) {
        // The sidecar reports the actual stream even if a newer selection already owns the UI.
        const acquired = data.state === 'acquired';
        const {inputChannels,captureRate,inputLatencyFrames} = this.session;
        this.session = {...this.session,inputFailed:data.state === 'failed',
          inputChannels:acquired ? data.inputChannels ?? inputChannels : 0,
          captureRate:acquired ? data.captureRate ?? captureRate : 0,
          inputLatencyFrames:acquired ? data.inputLatencyFrames ?? inputLatencyFrames : 0};
        // Keep the shared output timeline while waiting for this input's first observation.
        if (this.clock) {
          for (const key of ['inputLatencyFrames','captureRatio','captureTargetFrames','captureConverterDelayFrames',
            'captureFifoState','captureUnderruns']) delete this.clock[key];
        }
      }
      if (!data.requestId || data.requestId === this.inputRequest) {
        if (!this.ioManager.inputStream)
          this.ioManager.setInput(data.state,!data.requestId && !!this.tap,data.reopened);
        if (data.state === 'acquired') this.inputWarning = null;
        const fallback = data.requestId && fallsBackToDefault(this.requestedInputId,data.reason);
        if (data.state === 'failed' && !fallback && this.preferences.inputDeviceId !== SYSTEM_AUDIO_INPUT_DEVICE_ID) {
          this.inputWarning = data.reason === 'permission' ? 'error.microphoneAccessDenied'
            : data.reason === 'channelsUnavailable' ? 'dialog.audioConfig.inputChannelsUnavailable' : 'browser.deviceError';
          window.uiManager?.showTransientMessage?.(this.inputWarning,true,{},3000);
        }
      }
    } else if (data.type === 'dspTelemetry') {
      const offset = this.frameOffset || 0;
      data.contextFrameOffset = (data.contextFrameOffset || 0) + offset;
      if (Number.isFinite(data.endFrame)) data.endFrame += offset;
      if (Number.isFinite(data.mixerEndFrame)) data.mixerEndFrame += offset;
      this.endpoints[data.branch || 0]?.port.receive(data);
    } else if (data.type === 'spectrumOverlay') {
      const message = unpackSpectrumOverlay(data);
      if (message && !data.branch) {
        const offset = this.frameOffset || 0;
        message.endFrame += offset;
        if (message.timing) message.timing.captureEndFrame = Math.max(0,message.timing.captureEndFrame + offset);
        this.endpoints[0]?.port.receive(message);
      }
    } else if (data.type === 'engineFailure') {
      console.error('Native audio engine stopped:',data.reason);
      this.failOutput();
    } else if (data.type !== 'commandRejected' && data.type !== 'endpointRetired') {
      if (data.type === 'processBufferSynced' && Number.isFinite(data.endFrame)) data.endFrame += this.frameOffset || 0;
      this.endpoints[data.branch || 0]?.port.receive(data);
    }
    this.engineEvents.dispatchEvent(new CustomEvent(data.type,{detail:data}));
  }

  restoreFilePlayback() {
    const generation = this.fileRecoveryNeeded;
    this.fileRecoveryNeeded = null;
    if (this.filePlayback?.current?.generation === generation) this.filePlayback.recover();
  }
  async initAudio(preferences = null) {
    try {
      this.preferences = preferences || await this.contextManager._loadAudioPreferences() || {};
      this.contextManager.captureDiagnosticRequest?.(this.preferences, true);
      await this.attachPorts(this.preferences.audioDriver);
      const contextError = await this.contextManager.initAudioContext(this.preferences,{nativeFeed:true});
      if (contextError) throw new Error(contextError);
      this.audioContext = this.contextManager.audioContext;
      const input = this.preferences.inputDeviceId || 'default';
      const hardwareInput = ![NO_AUDIO_INPUT_DEVICE_ID,SYSTEM_AUDIO_INPUT_DEVICE_ID,APP_AUDIO_INPUT_DEVICE_ID].includes(input);
      const permission = !hardwareInput || await this.requestMicrophoneAccess();
      const outputDeviceId = this.preferences.outputDeviceId || (this.preferences.audioDriver === 'asio' ? '' : 'default');
      let capture = null;
      if (input === SYSTEM_AUDIO_INPUT_DEVICE_ID) {
        try { capture = await this.ioManager.prepareSystemAudio(outputDeviceId); }
        catch (error) { console.warn('System Audio input preparation:',error); }
      }
      const settings = {type:'openSession',sampleRate:this.audioContext.sampleRate,
        ...(this.isElectronNative && {resamplingQuality:this.preferences.resamplingQuality ?? 'standard'}),
        ...(capture && {loopbackEndpointId:capture.groupId}),
        outputChannels:this.preferences.outputChannels || 2,outputDeviceId,
        inputDeviceId:capture || (hardwareInput && permission) ? input : '',
        outputChannelMap:outputChannelMapFor(this.preferences,outputDeviceId),
        inputChannelMap:channelMapFor(this.preferences,'input',input),
        wasapiExclusive:!!this.preferences.wasapiExclusive,...desktopBufferSettings(this.preferences)};
      this.openSettings = settings;
      let opened = await this.request(settings,'sessionState');
      if (opened.state !== 'open' && opened.reason === 'unavailable' && this.fallsBackToDefaultOutput) {
        opened = await this.openDefaultOutput();
        if (capture) await this.ioManager.endSystemAudio();
        capture = null;
      }
      if (opened.state !== 'open') {
        this.outputErrorKey = outputErrorKey(opened.reason,this.preferences.audioDriver,settings.wasapiExclusive,'startFailed');
        throw new Error(`Audio device could not open: ${opened.reason}`);
      }
      this.send({type:'fadeOutput',gain:0,duration:0});
      this.ioManager.currentOutputDeviceId = this.openSettings.outputDeviceId;
      const inputState = opened.inputFailed ? 'failed' : opened.inputChannels ? 'acquired':'none';
      this.ioManager.setInput(inputState);
      if (opened.inputFailed && permission && fallsBackToDefault(input,opened.inputReason)) {
        await this.fallBackToDefaultInput(input,'openFailed')
          .catch(error => console.warn('Native default input fallback:',error));
      }
      if (input === SYSTEM_AUDIO_INPUT_DEVICE_ID) {
        try {
          if (!capture) throw new Error('System Audio input is unavailable');
          await this.ioManager.confirmSystemAudio(capture,inputState);
        } catch (error) {
          this.ioManager.markSystemAudioDisabled();
          if (!error.systemAudioNotified)
            window.uiManager?.showTransientMessage?.('error.systemAudioStopped',true,{},5000);
        }
      }
      await this.audioContext.audioWorklet.addModule(new URL('./feed-worklet.js',import.meta.url));
      this.tap = new AudioWorkletNode(this.audioContext,'effetune-native-feed',{
        numberOfInputs:1,numberOfOutputs:1,outputChannelCount:[1],
        channelCount:opened.width,channelCountMode:'explicit',channelInterpretation:'discrete',
        processorOptions:{channels:opened.width,frames:FEED_BATCH_FRAMES}
      });
      this.feedDestination = this.isIOSCoreAudio ? this.audioContext.createMediaStreamDestination() : this.audioContext.destination;
      this.tap.connect(this.feedDestination);
      this.tap.port.postMessage({port:this.feedPort,generation:this.feedGeneration},[this.feedPort]);
      this.feedPort = null;
      this.contextManager.workletNode = this.makeEndpoint(0);
      window.workletNode = this.contextManager.workletNode;
      this.updateExposedProperties();
      this._primaryWorkletEpoch++;
      this._advanceAudioGraphGeneration();
      this.telemetryHub.setPort(this.workletNode.port);
      this._networkOutputPortRequester?.();
      if (this.ready?.[0]) this.restoreEndpoint(this.workletNode,this.ready[0]);
      if (!permission) this.inputWarning = 'error.microphoneAccessDenied';
      if (this.isElectronNative) await this.audioContext.resume();
      this.failed = false;
      return '';
    } catch (error) {
      this.failed = true;
      this.ioManager.endSystemAudio(true);
      this.engineLifetime.abort(error);
      console.warn('Native audio initialization:',error);
      await this.bridge.stop();
      closeNativeCounterIntervals();
      this.diagnosticActivity = 'stopped';
      this.outputErrorKey ||= 'dialog.audioConfig.driver.startFailed';
      return 'Audio Error: ' + this.outputErrorKey;
    }
  }
  makeEndpoint(branch) {
    const port = new EnginePort(this,branch);
    const endpoint = {port,context:this.audioContext,channelCount:this.getOutputChannelCount()};
    port.onmessage = event => {
      if (event.data.type === 'dspReady') return;
      if (branch) this._handleParallelWorkletMessage(event,endpoint);
      else this.handleWorkletMessage(event,endpoint);
    };
    this.endpoints[branch] = endpoint;
    return endpoint;
  }
  restoreEndpoint(endpoint,data,configure = !this._parallelPreparing) {
    this._dspCapabilitiesByNode.set(endpoint,data);
    this._nextDspReadyToken(endpoint);
    if (!endpoint.port.branch) window.dspCapabilities = this.dspCapabilities = data;
    if (configure && endpoint.port.configure()) {
      const plugins = endpoint.port.branch ? this.pipelineB || [] : this.pipeline;
      this._syncWasmAssetMembership(endpoint,plugins,{replayNew:false});
      this._replayPipelineWasmAssets(endpoint,plugins,{trackState:!endpoint.port.branch});
    }
    this._postNetworkOutputLocalDelay(endpoint);
    this._postNetworkReceiveSession(endpoint);
    endpoint.port.postMessage({type:'dspSetTelemetryRate',hz:this.getDspTelemetryRate()});
    if (!endpoint.port.branch) {
      this._postVisualizerSources(endpoint);
      // The native engine starts here instead of initializeAudioWorklet, which installs it for Web Audio.
      this._installVisualSyncResolver();
    }
    endpoint.port.postMessage({type:'setVisualSync',enabled:this.visualSyncEnabled});
    this._appliedOutputDelayFrames?.delete(endpoint);
    void this._applyWorkletOutputDelays([endpoint]);
    this.powerPolicyController?._configureWorklets?.();
    endpoint.port.receive(data);
    this.dispatchEvent('dspReady', data);
  }
  startPrimaryRecovery(data) {
    const control = this.control;
    const outputGeneration = this.session.outputGeneration;
    const current = () => this.control === control && this.session.outputGeneration === outputGeneration &&
      this.session.recoveryId === data.recoveryId && !this.failed;
    void this.restorePrimary(data).then(restored => {
      if (restored && current() && this.fileRecoveryNeeded) this.restoreFilePlayback();
    }).catch(error => {
      if (!current()) return;
      console.warn('Native audio recovery:',error);
      this.failOutput();
    });
  }
  async restorePrimary(data, freshOwner = false) {
    const control = this.control;
    const outputGeneration = this.session.outputGeneration;
    const current = () => this.control === control && this.session.outputGeneration === outputGeneration &&
      (freshOwner || this.session.recoveryId === data.recoveryId) && !this.failed;
    const progress = {recoveryId:data.recoveryId ?? null,outputGeneration,phase:'restore-endpoint'};
    this.outputRecoveryProgress = progress;
    try {
      const previousGraph = this.workletNode?.port.appliedGraph;
      for (const node of this.endpoints) node?.port.close();
      this.endpoints.length = 0;
      this._parallelWorkletB = null;
      this._parallelPreparing = this._parallelActive = false;
      const primary = this.makeEndpoint(0);
      primary.port.recovering = true;
      if (previousGraph?.playable) primary.port.recoveryGraph = previousGraph;
      this.contextManager.workletNode = window.workletNode = primary;
      this.updateExposedProperties();
      this._primaryWorkletEpoch++;
      this._advanceAudioGraphGeneration();
      this._pruneInactiveDspWorklets();
      this.telemetryHub.setPort(primary.port);
      this.networkRoute = this.networkPaths = null;
      this.telemetryHub.routeRevision = -1;
      this.restoreEndpoint(primary,data,false);
      this.send({type:'setInputMix',enabled:this.inputMixEnabled === true});
      // The device keeps its recovery gate closed while real callbacks install
      // assets, prepare instruments and settle both Double-Blind Test branches.
      progress.phase = 'start-stream';
      const stream = await this.request({type:'startStream'},'sessionState',s => s.state === 'running' || s.state === 'failed');
      if (!current()) return;
      if (stream.state !== 'running') throw new Error('The replacement audio stream could not start');
      progress.phase = 'prepare-pipeline';
      const ready = this.parallelIntent ? await this.enableParallelPipelines(this.parallelIntent) : await this.preparePrimary(primary);
      if (!current()) return;
      if (!ready) throw new Error('Pipeline recovery failed');
      progress.phase = 'start-instruments';
      if (!await this.waitForSfzRuntimeStarts()) throw new Error('Instrument recovery failed');
      if (!current()) return;
      const player = window.uiManager?.audioPlayer?.contextManager;
      progress.phase = 'restore-midi';
      if (player?.midiTimeline && !await player.restoreMidiAfterDeviceReset(current))
        throw new Error('MIDI transport recovery failed');
      if (!current()) return;
      this.resumeSfzRuntimes();
      this._syncLiveMidiInputTargets();
      progress.phase = 'apply-output-delays';
      await this._applyWorkletOutputDelays([...this._getActiveDspWorklets()]);
      if (!current()) return;
      progress.phase = 'register-network-output';
      if (await this._networkOutputPortRequester?.() === false) throw new Error('Network audio registration failed');
      if (!current()) return;
      progress.phase = 'apply-network-delay';
      const delay = this._networkOutputLocalDelay;
      const requestId = this._networkDelayRequestId + 1;
      const localReady = this.waitFor('networkDelayApplied',m => !m.branch && m.requestId >= requestId &&
        (!this.appAudio || m.outputGeneration === outputGeneration));
      this.setNetworkOutputLocalDelay(delay.active,delay.delayMs,delay.localEnabled,delay.syncDelayMs,delay.syncRevision);
      await localReady;
      if (!current()) return;
      progress.phase = 'await-output-ready';
      if (!await this._requestDspControl(primary,'awaitOutputReady','outputReady',{},DRIVER_RESPONSE_TIMEOUT_MS))
        throw new Error('Replacement audio output did not become ready');
      if (!current()) return;
      if (primary.port.appliedGraph?.playable || primary.port.appliedGraph?.bypass || this._parallelActive)
        this.capacityOutputHeld = false;
      primary.port.recovering = false;
      delete primary.port.recoveryGraph;
      this.send({type:'fadeOutput',gain:this.outputTarget ?? 0,duration:0});
      if (!freshOwner) {
        progress.phase = 'release-output';
        const result = await this.request({type:'releaseRecovery',recoveryId:data.recoveryId},'recoveryReleased',
          m => m.recoveryId === data.recoveryId);
        if (!current()) return;
        recordDiagnosticEvent('recoveryReleased', {accepted:result.accepted === true});
        if (!result.accepted) throw new Error('Replacement audio output was not released');
        if (!this.streamRequested) {
          progress.phase = 'stop-stream';
          await this.streamState(false);
        }
      }
      return current();
    } catch (cause) {
      throw new Error(`Native output recovery ${progress.recoveryId ?? 'new-owner'} failed at ${progress.phase}: ${cause.message}`, {cause});
    } finally {
      if (this.outputRecoveryProgress === progress) this.outputRecoveryProgress = null;
    }
  }
  async preparePrimary(primary) {
    const deadline = Date.now() + 15000;
    do {
      const snapshot = this._createBlindBranchSnapshot(this.pipeline);
      const bypass = this.masterBypass;
      const stillRequested = () => this.masterBypass === bypass && this._isBlindBranchSnapshotCurrent(snapshot,this.pipeline);
      let ready;
      if (!primary.port.checkCapacity(primary.port.describePipeline(snapshot.pluginData,bypass).items)) {
        ready = await this.prepareCapacityFallback(primary,deadline);
      } else {
        const assetsReady = await this._waitForPendingExternalAssetDescriptors(snapshot.assetReadinessPlugins,deadline);
        if (primary !== this.workletNode) return false;
        if (!stillRequested()) continue;
        if (!assetsReady) return false;
        ready = await this.prepareBranch(primary,snapshot,deadline);
      }
      if (primary !== this.workletNode) return false;
      if (stillRequested()) return ready;
    } while (Date.now() < deadline);
    return false;
  }
  async prepareCapacityFallback(primary, deadline) {
    const previous = primary.port.recoveryGraph;
    if (previous) {
      const snapshot = this._createBlindBranchSnapshot(previous.plugins,previous.pluginData);
      if (await this.prepareBranch(primary,snapshot,deadline,previous)) return true;
      if (primary !== this.workletNode) return false;
    }
    this.holdCapacityOutput();
    const empty = {plugins:[],playable:false};
    if (!await this.applyBranchPipeline(primary,[],empty)) return false;
    this._syncWasmAssetMembership(primary,[],{replayNew:false});
    return true;
  }
  initializeAudioWorklet() { return this.failed ? 'Audio Error: unavailable' : ''; }
  _syncRealtimeOutputKeepalive() {
    // The sidecar owns the hardware sink. The renderer context only feeds it.
    return false;
  }
  prefetchDspModule() { return Promise.resolve(null); }
  getOfflineDspModuleInfo() {
    // The sidecar owns live DSP. Renderer workers load the matching module on demand.
    return this._loadEnabledDspModule(this.preferences);
  }
  registerPipelineProcessors() {}
  isDspReady() { return !!this.dspCapabilities && !this.failed; }
  _buildBlindPluginData(pipeline) {
    const data = super._buildBlindPluginData(pipeline);
    for (const [index,item] of data.entries()) item.assetPending = pipeline[index].externalAssetInfo?.pending === true;
    return data;
  }
  _createBlindBranchSnapshot(pipeline, pluginData = null) {
    const snapshot = super._createBlindBranchSnapshot(pipeline,pluginData);
    const port = this.workletNode?.port;
    if (!port) return snapshot;
    const {items} = port.describePipeline(snapshot.pluginData,false);
    const skipped = new Set(items.filter(item => item.skip).map(item => item.id));
    // A skipped effect can replay assets for later use without waiting for a kernel to activate them.
    snapshot.assetReadinessPlugins = snapshot.assetReadinessPlugins.filter(plugin => !skipped.has(plugin.id));
    for (const record of snapshot.records) {
      if (skipped.has(record.id)) record.requiresAssetReadiness = false;
    }
    return snapshot;
  }
  async waitForDspActivationBeforeOutput() {
    if (!this.control || this.failed) return false;
    try {
      if (!this.isDspReady()) await this.waitFor('dspReady',data => !data.branch);
      // Instrument preparation also waits for the engine here, before its
      // descriptor exists. Output activation waits for the resulting assets.
      if (this.streamRequested || await this.streamState(true)) return true;
    } catch (error) { console.warn('Native audio startup:',error); }
    if (!this.failed) this.failOutput();
    return false;
  }
  async fadeInOutputWhenReady() {
    if (this.failed || !this.control) return;
    const owner = this._captureOutputOwner();
    try {
      if (!await this.streamState(true)) throw new Error('The output stream did not start');
      // During normal startup each effect already publishes its assets to this
      // endpoint. A missing measurement affects its effect, not the output device.
      const primary = this.workletNode;
      const configured = await this.applyBranchPipeline(primary);
      if (!configured) {
        const previous = primary.port.submittedGraph;
        if (!previous?.playable && !this.masterBypass) this.holdCapacityOutput();
        if (!previous?.playable || previous.bypass !== this.masterBypass) {
          const fallback = previous?.playable ? previous : {pluginData:[],plugins:[],playable:false};
          if (!await this.applyBranchPipeline(primary,fallback.pluginData,fallback))
            throw new Error('The output fallback could not be configured');
        }
      }
      if (!await this._requestDspControl(primary,'awaitOutputReady','outputReady',{},DRIVER_RESPONSE_TIMEOUT_MS))
        throw new Error('The audio engine did not confirm the published output');
      if (primary !== this.workletNode || this.failed) return;
      this.outputStartupComplete = true;
      if (configured && primary.port.appliedGraph) primary.port.appliedGraph.playable = true;
      if (primary.port.appliedGraph?.playable || primary.port.appliedGraph?.bypass)
        this.capacityOutputHeld = false;
      if (!this.failed) this._fadeInOutputIfOwned(owner);
      if (this.preferences?.inputDeviceId === APP_AUDIO_INPUT_DEVICE_ID) this.appAudio?.restore();
    } catch (error) {
      if (!this.failed && this._isOutputOwnerCurrent(owner)) {
        console.error('Native audio output activation failed:',error);
        this.failOutput();
      }
    }
  }
  holdCapacityOutput() {
    if (this.capacityOutputHeld) return;
    this.capacityOutputHeld = true;
    // The capacity hold is independent of the owner's requested fade target.
    this._setAudioProcessingOverloadMonitoring(false);
    this.send({type:'fadeOutput',gain:this.outputTarget ?? 0,duration:.05});
  }
  nativePipelineCapacityRejected(port, bypass) {
    if (!this.outputStartupComplete || port.recovering) return;
    const previous = port.submittedGraph;
    if (!previous?.playable && !bypass) this.holdCapacityOutput();
    if ((previous?.bypass ?? false) === bypass) return;
    const fallback = previous?.playable ? previous : {pluginData:[],plugins:[],playable:false};
    port.configure(fallback.pluginData,bypass,true,fallback);
  }
  nativePipelineApplied(port) {
    if (port.recovering || !this.outputStartupComplete || !this.capacityOutputHeld) return;
    const graph = port.appliedGraph;
    if (!graph.playable && !graph.bypass) return;
    const primary = this.workletNode;
    if (primary?.port !== port) return;
    void this._requestDspControl(primary,'awaitOutputReady','outputReady',{},DRIVER_RESPONSE_TIMEOUT_MS).then(ready => {
      if (!ready || this.failed || primary !== this.workletNode || port.submittedGraph !== graph) return;
      this.capacityOutputHeld = false;
      if (this.outputTarget === 1) this.fadeInOutput();
    });
  }
  fadeInOutput(duration = .05) {
    this.ioManager.powerOutputStructurallyZero = false;
    this.send({type:'fadeOutput',gain:1,duration});
    this._setAudioProcessingOverloadMonitoring(!this.capacityOutputHeld,duration);
  }
  fadeOutOutput(duration = .05) {
    this._setAudioProcessingOverloadMonitoring(false);
    this.send({type:'fadeOutput',gain:0,duration});
    return ++this._outputFadeToken;
  }
  validatePresetPipeline(plugins) {
    const port = this.workletNode?.port;
    if (!port || port.closed) return true;
    return port.checkCapacity(port.describePipeline(this._buildBlindPluginData(plugins),false).items);
  }
  async rebuildPipeline(_isInitializing = false, {gate = false} = {}) {
    if (!this.workletNode || this.workletNode.port.closed) return '';
    this.updateExposedProperties();
    this._configureOwnedPipelineWasmAssetResolvers();
    if (!this.workletNode.port.configure(undefined,undefined,gate)) return 'error.pipelineTooLarge';
    if (gate) this._recordOutputGate(this.workletNode, 'unconfirmed');
    this.syncPrimaryWasmAssetMembership?.();
    this.powerPolicyController?.notifyTopologyChanged?.('pipeline-rebuild');
    return '';
  }
  syncPrimaryWasmAssetMembership(pipeline = this.pipeline) {
    const graph = this.workletNode?.port.submittedGraph;
    return super.syncPrimaryWasmAssetMembership(!this._parallelActive && !this._parallelPreparing && graph
      ? graph.plugins : pipeline);
  }
  connectSourceToPipeline(node) {
    if (!node || !this.tap) return false;
    if (node === this.ioManager.silentSource) return true;
    if (node === this.ioManager.deviceSource) {
      this.send({type:'setInputMix',enabled:true});
      this.ioManager.inputRouteConnected = true;
    } else if (!this._connectedPipelineSources.has(node)) {
      if (!(this.isIOSCoreAudio && node.nativeFileSource)) {
        node.connect(this.tap);
        if (this.isIOSCoreAudio) {
          (this.webFeedSources ??= new Set()).add(node);
          void this.audioContext.resume().catch(error => console.warn('Native audio feed activation:',error));
        }
      }
      this._connectedPipelineSources.add(node);
      if (node === this.ioManager.inputSourceNode) this.ioManager.inputRouteConnected = true;
    }
    return true;
  }
  isSourceConnectedToPipeline(node) {
    if (node === this.ioManager.silentSource) return true;
    if (node === this.ioManager.deviceSource) return this.ioManager.inputRouteConnected;
    return super.isSourceConnectedToPipeline(node);
  }
  disconnectSourceFromPipeline(node) {
    if (!node || node === this.ioManager.silentSource) return;
    if (node === this.ioManager.deviceSource) this.send({type:'setInputMix',enabled:false});
    else if (this._connectedPipelineSources.delete(node)) {
      if (!(this.isIOSCoreAudio && node.nativeFileSource)) {
        try { node.disconnect(this.tap); } catch { /* Edge already disconnected by its owner. */ }
        if (this.webFeedSources?.delete(node) && !this.webFeedSources.size) {
          void this.audioContext.suspend().catch(error => console.warn('Native audio feed release:',error));
        }
      }
    }
    if (node === this.ioManager.inputSourceNode) this.ioManager.inputRouteConnected = false;
  }
  async replaceInput(id,timeoutMs = 15000) {
    if (id === APP_AUDIO_INPUT_DEVICE_ID) id = NO_AUDIO_INPUT_DEVICE_ID;
    const requestId = ++this.inputRequest;
    const allowed = id === NO_AUDIO_INPUT_DEVICE_ID || id === SYSTEM_AUDIO_INPUT_DEVICE_ID ||
      await this.requestMicrophoneAccess();
    if (requestId !== this.inputRequest) throw this.ioManager._createStaleInputAcquisitionError();
    const result = this.waitFor('inputState',data => data.requestId === requestId,timeoutMs);
    const inputDeviceId = allowed && id !== NO_AUDIO_INPUT_DEVICE_ID ? id : '';
    this.requestedInputId = inputDeviceId;
    const loopbackEndpointId = inputDeviceId === SYSTEM_AUDIO_INPUT_DEVICE_ID ? this.ioManager.nativeCapture?.groupId : undefined;
    const inputChannelMap = channelMapFor(this.preferences,'input',inputDeviceId);
    this.send({type:'replaceInput',inputDeviceId,loopbackEndpointId,inputChannelMap,requestId});
    const {detail} = await result;
    if (requestId !== this.inputRequest) throw this.ioManager._createStaleInputAcquisitionError();
    this.openSettings = {...this.openSettings,inputDeviceId,loopbackEndpointId,inputChannelMap};
    if (!allowed) throw new DOMException('Microphone access denied','NotAllowedError');
    if (detail.state === 'failed' && fallsBackToDefault(inputDeviceId,detail.reason))
      return this.fallBackToDefaultInput(inputDeviceId,detail.reason,timeoutMs);
    return detail;
  }
  // Matches the Standard path: retry once with the default input and keep the
  // saved preference unchanged.
  async fallBackToDefaultInput(id,errorName,timeoutMs) {
    console.warn('Saved audio input is unavailable, falling back to default:',errorName);
    const result = await this.replaceInput('default',timeoutMs);
    const match = result.state === 'acquired' ? 'fellBackToDefault' : 'fallbackFailed';
    this.ioManager.diagnosticFallbackInput = {id,match};
    recordDiagnosticEvent('inputFallback',{errorName,result:match,inputDeviceLabel:this.preferences.inputDeviceLabel});
    return result;
  }
  flushFeed() {
    this.feedGeneration++;
    this.send({type:'flushFeed',generation:this.feedGeneration});
    this.tap?.port.postMessage({generation:this.feedGeneration,channels:this.tap.channelCount});
  }
  async reset(preferences = null) {
    if (this.appAudio?.busy || this.appAudio?.waiting) {
      const input = preferences?.inputDeviceId ?? this.preferences?.inputDeviceId;
      if (!await this.appAudio.stop(input === APP_AUDIO_INPUT_DEVICE_ID ? 'outputChanged' : undefined))
        return 'Audio Error: settings';
    }
    const saved = window.electronIntegration?.audioPreferences || window.audioPreferences;
    if (!this.failed && this._canApplySilentInputInPlace(saved,preferences)) {
      return super._executeReset(preferences);
    }
    if (preferences) {
      if (!await saveAudioPreferences(this.isElectronNative,preferences)) return 'Audio Error: settings';
      if (!this.isElectronNative) await window.app.reloadWithPipelineState();
    } else await window.app.reloadWithPipelineState();
    return '';
  }
  async applyBranchPipeline(endpoint,pluginData,fallback) {
    const port = endpoint.port;
    if (!port.configure(pluginData,undefined,false,fallback)) return false;
    const revision = port.revision;
    await this.waitFor('pipelineApplied',data => data.branch === port.branch && data.revision === revision);
    return true;
  }
  async prepareBranch(endpoint,snapshot,deadline,fallback) {
    const port = endpoint.port;
    if (!await this.applyBranchPipeline(endpoint,snapshot.pluginData,fallback)) return false;
    const generation = this._audioGraphGeneration;
    this._syncWasmAssetMembership(endpoint,snapshot.plugins,{generation,replayNew:false});
    const target = await this._prepareWasmAssetMapsForTarget(endpoint,snapshot.plugins,
      {generation,assetMaps:snapshot.assetMaps});
    if (!target) return false;
    const expected = this._replayPipelineWasmAssets(endpoint,snapshot.plugins,{generation,
      assetMaps:target.assetMaps,assetReadinessPlugins:snapshot.assetReadinessPlugins,trackState:!port.branch});
    if (expected === null || !await this._waitForWasmAssetsActive(endpoint,expected,generation,deadline - Date.now()))
      return false;
    return this._waitForPluginHostSettled(port,deadline);
  }
  // Each branch has its own plug-in host processes; a branch is ready once none is still loading.
  async _waitForPluginHostSettled(port,deadline) {
    while (!port.pluginHostSettled()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      try { await this.waitFor('pluginHostState',data => (data.branch || 0) === port.branch,remaining); }
      catch { return false; }
    }
    return true;
  }
  async enableParallelPipelines(selection = 'A') {
    if (!this.isDspReady()) return false;
    this.parallelIntent = selection;
    if (this._parallelActive) { this.setBlindSelection(selection); return true; }
    this._parallelWorkletB = this.makeEndpoint(1);
    const requestId = ++this.parallelRequest;
    this.ready[1] = null;
    this._parallelWorkletB.port.pendingCommands = [];
    this._parallelPreparing = true;
    const snapshot = this._createParallelBranchSnapshot();
    const deadline = Date.now() + 15000;
    const primary = this.workletNode, secondary = this._parallelWorkletB;
    const barrier = this._createParallelDspBarrier([primary,secondary]);
    try {
      await this.request({type:'startParallel',selection:'A',requestId},'dspReady',
        m => m.branch === 1 && m.requestId === requestId);
      if (secondary !== this._parallelWorkletB) return false;
      this.send({type:'fadeOutput',branch:1,gain:this.outputTarget ?? 0,duration:0});
      this._postNetworkOutputSendPaused(primary,true);
      if (!await this._waitForParallelBranchAssets(snapshot,deadline)) throw new Error('Branch assets unavailable');
      const prepared = await Promise.all([this.prepareBranch(primary,snapshot.pipelineA,deadline),
        this.prepareBranch(secondary,snapshot.pipelineB,deadline)]);
      if (!prepared.every(Boolean) || !this._isParallelBranchSnapshotCurrent(snapshot) ||
          !await this._alignParallelPipelineLatency(barrier,primary,secondary,deadline))
        throw new Error('Branches could not be aligned');
      this._parallelActive = true;
      this._settleParallelDspBarrier(barrier,'native');
      this.setBlindSelection(this.parallelIntent,0);
      this.powerPolicyController?._configureWorklets?.();
      return true;
    } catch (error) {
      if (secondary === this._parallelWorkletB) {
        console.warn('Parallel audio startup:',error);
        await this.disableParallelPipelines();
      }
      return false;
    } finally { if (secondary === this._parallelWorkletB) this._parallelPreparing = false; }
  }
  setBlindSelection(selection,duration = .03) {
    if (!this._parallelActive) return;
    this.send({type:'setBlindSelection',branch:1,selection,duration});
    this._parallelSelection = this.parallelIntent = selection;
  }
  async disableParallelPipelines() {
    this.parallelIntent = null;
    if (this._parallelWorkletB) {
      this.send({type:'stopParallel',branch:this.ready?.[1] ? 1 : 0});
      this._parallelWorkletB.port.close();
      this._wasmAssetMembershipByNode?.delete(this._parallelWorkletB);
      this._dbtOutputDelayFrames?.delete(this._parallelWorkletB);
    }
    if (this._parallelDspBarrier) this._settleParallelDspBarrier(this._parallelDspBarrier,'cancelled');
    this._parallelDspBarrier = null;
    this._disposeParallelBranchSnapshot(this._parallelBranchSnapshot);
    this.endpoints.length = 1;
    this._parallelWorkletB = null;
    this._parallelActive = false;
    this._parallelPreparing = false;
    this._pruneInactiveDspWorklets();
    this._dbtOutputDelayFrames?.delete(this.workletNode);
    this._postNetworkOutputSendPaused(this.workletNode,false);
    await this.rebuildPipeline();
    if (this.workletNode) await this._applyWorkletOutputDelays([this.workletNode]);
    this.powerPolicyController?._configureWorklets?.();
    return true;
  }
}
