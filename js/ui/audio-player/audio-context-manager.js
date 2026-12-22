/**
 * AudioContextManager - Handles Web Audio API integration and metadata processing
 * Manages media sources and audio connections
 * UNIFIED STATE MANAGEMENT: All state managed in StateManager only
 */
import { recordDiagnosticEvent, rememberDiagnosticTrack } from '../../diagnostics/diagnostic-log.js';
import { midiPlaybackMethods } from './midi-playback.js';
import { audioContextManagerMetadataMethods, isFileObject, isLocalFilePath } from './audio-context-manager-metadata.js';
import { computeReplayGainFactor, getReplayGainTrackKey, readReplayGain } from './replay-gain.js';
import { isPwaNetworkMediaUrl } from '../../network-music/pwa-connection.js';
import { IOS_ORIGIN } from '../../ios/bridge.js';
import {
  clampLogicalTime,
  getPlaybackPhysicalSourceKey,
  getPlaybackRegion,
  getRegionEndTime,
  getRegionStartTime,
  hasPlaybackRegionDescriptor,
  isRegionPlayableInMedia,
  logicalTimeToMediaTime,
  mediaTimeToLogicalTime
} from './playback-region.js';
import {
  choosePlaybackMode,
  getPlaybackFilePath,
  isVideoPlaybackSource,
  normalizePlaybackSourceDescriptor
} from './playback-source-policy.js';
import { PCM16_STEREO_44100_TO_96000_PROFILE } from './rolling-pcm-core.js';
import { RollingPcmTransport } from './rolling-pcm-transport.js';
import { getDsdPlaybackErrorKey, isDsdSource, isProbeableDsdUrl, openDsdRangeSource } from './dsd-source.js';
import { probeDsdSource } from '../../audio/dsd/dsd-parser.js';
import {
  createCanonicalPlaybackSourceSnapshot,
  detectRollingLifecycle,
  detectRollingRuntime,
  getCanonicalPlaybackSourceIdentity,
  hasRollingMatrixCandidate,
  normalizeGaplessPlayback,
  FULL_BUFFER_PCM_BYTE_CAP,
  PRODUCTION_ROLLING_ENABLED_MATRIX,
  PRODUCTION_ROLLING_POLICY_MODE,
  ROLLING_CANDIDATE_TRANSIENT_BYTE_CAP,
  ROLLING_COMPRESSED_SOURCE_BYTE_CAP,
  RollingPcmAdmissionLedger,
  RollingPolicyMode,
  selectPlaybackBackend
} from './rolling-pcm-policy.js';

function recordMediaError(element, stage) {
  if (element.error) recordDiagnosticEvent('mediaError', {
    stage, code: element.error.code, message: element.error.message
  });
}

function iosNativeFileRangeUrl(source) {
  if (typeof source !== 'string') return null;
  try {
    const url = new URL(source);
    if (url.origin === IOS_ORIGIN && ['/media', '/upnp-media', '/subsonic/stream'].includes(url.pathname)) return url.href;
  } catch { /* A local Blob or an unresolvable media path is not an iOS relay URL. */ }
  return null;
}

function createIOSNativeFileRangeReader(sourceUrl, knownFormat) {
  const source = new URL(sourceUrl);
  if (source.pathname === '/media') {
    if (knownFormat === 'flac') source.searchParams.set('pcm', '1');
    return signal => openDsdRangeSource({ mediaSource: source.href }, { signal });
  }
  let stage;
  let readers = 0;
  return signal => {
    const url = new URL(source.href);
    stage ??= crypto.randomUUID();
    url.search += `&stage=${stage}`;
    readers++;
    let released = false;
    return openIOSRemoteFileRange(url, signal, () => {
      if (released) return;
      released = true;
      if (--readers !== 0) return;
      stage = null;
      url.search += '&release=1';
      void fetch(url.href, { cache: 'no-store', keepalive: true }).then(response => response.body?.cancel()).catch(() => {});
    });
  };
}

async function openIOSRemoteFileRange(source, signal, release) {
  const open = () => openDsdRangeSource({ mediaSource: source.href }, { signal });
  let reader;
  try {
    reader = await open();
    const originalFormat = source.pathname === '/upnp-media' || ['raw', 'flac'].includes(source.searchParams.get('format') ?? 'raw');
    if (originalFormat) {
      const header = String.fromCharCode(...await reader.read(0, Math.min(4, reader.size)));
      if (header === 'DSD ' || header === 'FRM8') {
        throw Object.assign(new Error('DSD stream requires the DSD decoder'), { recognizedDsd: true });
      }
      const flac = header === 'fLaC' || (header.startsWith('ID3') && /^audio\/(?:x-)?flac$/i.test(reader.contentType));
      if (flac) {
        await reader.dispose();
        source.search += '&pcm=1';
        reader = await open();
      }
    }
    return { ...reader, async dispose() { await reader.dispose(); release(); } };
  } catch (error) {
    await reader?.dispose();
    release();
    throw error;
  }
}

const MEDIA_CANDIDATE_READY_TIMEOUT_MS = 15000;
const MEDIA_START_TIMEOUT_MS = 15000;
const PLAYBACK_FADE_SECONDS = 0.02;
const FULL_DECODE_RESERVATION_PROFILE = Object.freeze({
  compressedSourceByteCap: ROLLING_COMPRESSED_SOURCE_BYTE_CAP,
  currentPcmByteCap: FULL_BUFFER_PCM_BYTE_CAP,
  nextPcmByteCap: FULL_BUFFER_PCM_BYTE_CAP
});
const PLAYBACK_BACKEND_ADAPTERS = Object.freeze({
  networkLive: Object.freeze({ play: 'playNetworkLive', pause: 'pauseNetworkLive', stop: 'stopNetworkLive',
    seek: 'stopNetworkLive', getSource: manager => manager.audioPlayer.openHomePlaybackAdapter?.networkLive?.source ?? null,
    getTime: () => 0 }),
  midi: Object.freeze({ play: 'playMidi', pause: 'pauseMidi', stop: 'stopMidi', seek: 'seekMidi',
    getSource: manager => manager.midiSource, getTime: manager => manager.getCurrentMidiTime() }),
  bufferSource: Object.freeze({
    play: 'playBufferSource',
    pause: 'pauseBufferSource',
    stop: 'stopBufferSource',
    seek: 'seekBufferSource',
    getSource: manager => manager.currentBufferSource,
    getTime: manager => manager.getCurrentBufferTime()
  }),
  rollingPcm: Object.freeze({
    play: 'playRollingPcm',
    pause: 'pauseRollingPcm',
    stop: 'stopRollingPcm',
    seek: 'seekRollingPcm',
    getSource: manager => manager.rollingTransport?.sourceNode ?? null,
    getTime: manager => manager.rollingTransport?.currentTime ?? 0
  }),
  audioElement: Object.freeze({
    play: 'playAudioElement',
    pause: 'pauseAudioElement',
    stop: 'stopAudioElement',
    seek: 'seekAudioElement',
    getSource: manager => manager.mediaSource,
    getTime: (manager, state) => mediaTimeToLogicalTime(
      manager.getActivePlaybackRegion(),
      Number.isFinite(manager.audioPlayer.audioElement?.currentTime)
        ? manager.audioPlayer.audioElement.currentTime
        : state?.currentTrackPosition
    )
  })
});

export class AudioContextManager {
  constructor(audioPlayer, audioManager) {
    this.audioPlayer = audioPlayer;
    this.audioManager = audioManager;
    this.mediaSource = null;
    this.originalSourceNode = null;
    this.currentObjectURL = null;
    this.currentArtworkURL = null;
    this.videoPresentation = { generation: 0, source: null, resetToken: 0, naturalEnd: null };
    
    // Store event handler references for proper removal
    this.eventHandlers = {
      ended: null,
      timeupdate: null,
      error: null,
      loadedmetadata: null,
      ratechange: null,
      waiting: null,
      playing: null
    };
    this.waitingAudioElement = null;
    
    // Store original source node for restoration
    const canonicalInputSource = audioManager.ioManager?.inputSourceNode || audioManager.sourceNode;
    if (canonicalInputSource) {
      this.originalSourceNode = canonicalInputSource;
    }
    
    // Buffer management (only for audio processing, not state)
    this.currentBuffer = null;
    this.nextBuffer = null;
    this.currentBufferSource = null;
    this.pendingBufferSource = null;
    this.scheduledBufferTransition = null;
    this.bufferStartTime = 0;
    this.bufferDuration = 0;
    this.finiteStreamEndFrame = null;
    this.sourceGenerationSequence = 0;
    this.partialDecodeFallbackAuthorities = new WeakMap();
    this.partialDecodeBufferReservations = new WeakMap();
    this.activeSourceGeneration = 0;
    this.mediaSourceGeneration = 0;
    this.pendingMediaActivation = null;
    this.pendingMediaCandidateReadiness = new Set();
    this.openHomeCorsElements = new WeakSet();
    this.privatePipelineSourceGates = new WeakMap();
    this.playerVolumeGains = new WeakMap();
    this.playerVolumeNodes = new Set();
    // Player volume node -> track whose ReplayGain applies, and track -> its read ReplayGain values.
    this.playerVolumeTracks = new WeakMap();
    this.replayGains = new WeakMap();
    this.playerVolume = 100;
    this.playerMute = false;
    this.pendingPause = null;
    this.pendingHarmonyMediaSeek = null;
    this.pauseRequestToken = 0;
    this.playbackStereoFloors = new WeakMap();
    
    // Instance tracking for cleanup
    this.currentInstanceId = 0;
    this.playbackInstanceId = 0;
    
    // UI monitoring
    this.bufferMonitoringInterval = null;

    this.loadRequestToken = 0;
    this.activeLoadRequest = null;
    this.metadataRequestToken = 0;
    this.activeMetadataRequest = null;
    this.resolvedProviderTracks = new WeakSet();
    this.nextBufferRequestToken = 0;
    this.activeNextBufferRequest = null;
    this.transitionRequestToken = 0;
    this.activeTransitionRequest = null;
    this.stopRequestToken = 0;
    this.graphRebuildGeneration = 0;
    this.activeGraphRebuildRequest = null;
    this.activeRegion = null;
    this.pendingRegionMetadata = null;
    this.regionBoundaryTimer = null;
    this.regionBoundaryArmToken = 0;
    this.currentPlaybackDecision = null;
    this.rollingTransport = null;
    this.nextRollingTransport = null;
    this.scheduledRollingTransition = null;
    this.rollingLegacyFallbackLock = false;
    this.rollingFallbackLockTrack = null;
    this.rollingPolicyMode = PRODUCTION_ROLLING_POLICY_MODE;
    this.rollingEnabledMatrix = PRODUCTION_ROLLING_ENABLED_MATRIX;
    this.rollingReservationLedger = new RollingPcmAdmissionLedger();
    this.rollingTransports = new Set();
    this.dsdPreparations = new Set();
    this.rollingTransportCleanupPromises = new WeakMap();
    this.canonicalRollingSourceSnapshots = new WeakMap();
    this.rollingCleanupBarrier = Promise.resolve();
    this.rollingCleanupPendingCount = 0;
    this.rollingSeekRequestToken = 0;
    this.rollingSeekFadeOwner = null;
    // Transport whose seek is in flight, including the cleanup waits that run
    // before the transport raises its own pendingSeek.
    this.rollingSeekInFlight = null;
    this.gaplessPreferenceOperationToken = 0;
  }

  // ===== CORE AUDIO METHODS =====

  createPlaybackMediaElement(track) {
    if (!isVideoPlaybackSource(track)) return new Audio();
    const element = document.createElement('video');
    element.playsInline = true;
    element.preload = 'auto';
    element.className = 'player-video';
    return element;
  }

  getVideoPresentation() {
    const contextTime = this.audioPlayer.audioContext?.currentTime ?? 0;
    const end = this.videoPresentation.naturalEnd;
    if (end && contextTime >= end.contextTimeAtEnd +
        Math.max(0, end.endPosition - end.targetAtEnd) / end.playbackSpeed) {
      this.videoPresentation.naturalEnd = null;
    }
    return { ...this.videoPresentation, contextTime };
  }

  setVideoPresentationSource(source) {
    this.videoPresentation.source = source;
    this.videoPresentation.generation += 1;
  }

  cancelVideoNaturalEnd() {
    this.videoPresentation.naturalEnd = null;
    this.videoPresentation.resetToken += 1;
  }

  captureVideoNaturalEnd() {
    const presentation = this.videoPresentation;
    const element = this.audioPlayer.audioElement;
    if (!presentation.source || !element ||
        presentation.naturalEnd?.generation === presentation.generation) return;
    const endPosition = getRegionEndTime(this.getActivePlaybackRegion()) ?? element.duration;
    if (!Number.isFinite(endPosition)) return;
    const playbackSpeed = this.getCurrentState()?.playbackSpeed || 1;
    presentation.naturalEnd = {
      generation: presentation.generation,
      source: presentation.source,
      endPosition,
      playbackSpeed,
      targetAtEnd: this.audioManager.getAudiblePlaybackPosition?.(endPosition, playbackSpeed) ?? endPosition,
      contextTimeAtEnd: this.audioPlayer.audioContext?.currentTime ?? 0
    };
  }

  getPlaybackBackendAdapter(mode = this.getCurrentState()?.playbackMode) {
    return PLAYBACK_BACKEND_ADAPTERS[mode] ?? PLAYBACK_BACKEND_ADAPTERS.audioElement;
  }

  dispatchPlaybackBackend(operation, ...args) {
    const method = this.getPlaybackBackendAdapter()[operation];
    if (typeof this[method] !== 'function') {
      throw new Error(`Unsupported playback backend operation: ${operation}`);
    }
    const direct = Boolean(this.rollingTransport?.nativeFile);
    const result = this[method](...args);
    if (!direct && this.audioManager?.flushFeed && ['pause','stop','seek'].includes(operation)) {
      return Promise.resolve(result).then(value => {
        this.audioManager.flushFeed();
        return value;
      });
    }
    return result;
  }

  async playNetworkLive(_stopToken, isCurrent) {
    return this.audioPlayer.openHomePlaybackAdapter?.playClassifiedLive?.(isCurrent) ?? false;
  }

  async stopNetworkLive() {
    this.audioPlayer.openHomePlaybackAdapter?.networkLive?.stop();
    this.updateState({ currentTrackPosition: 0, isPlaying: false, isPaused: false, isStopped: true,
      isTransitioning: false, transitionType: null }, 'Network live playback stopped');
  }

  async pauseNetworkLive() {
    this.audioPlayer.openHomePlaybackAdapter?.networkLive?.stop();
    this.updateState({ isPlaying: false, isPaused: true, isStopped: false,
      isTransitioning: false, transitionType: null }, 'Network live playback paused');
  }

  /**
   * Ensure that a source reaches every active pipeline input.
   */
  ensurePipelineSourceConnected(sourceNode) {
    const pipelineSourceNode = this.getPipelineSourceNode(sourceNode);
    if (!pipelineSourceNode || !this.audioManager.workletNode) return false;
    if (typeof this.audioManager.ensureSourceConnectedToPipeline === 'function') {
      return this.audioManager.ensureSourceConnectedToPipeline(pipelineSourceNode) === true;
    }
    const canVerifyConnection =
      typeof this.audioManager.isSourceConnectedToPipeline === 'function';
    if (canVerifyConnection &&
        this.audioManager.isSourceConnectedToPipeline(pipelineSourceNode) === true) {
      return true;
    }

    let connected = false;
    try {
      connected = this.audioManager.connectSourceToPipeline?.(pipelineSourceNode) === true;
    } catch (error) {
      return false;
    }
    return connected && (!canVerifyConnection ||
      this.audioManager.isSourceConnectedToPipeline(pipelineSourceNode) === true);
  }

  getPipelineSourceNode(sourceNode) {
    return this.privatePipelineSourceGates.get(sourceNode) || this.playerVolumeGains.get(sourceNode) ||
      sourceNode;
  }

  getPlayerVolume() { return this.playerVolume; }
  getPlayerMute() { return this.playerMute; }

  setPlayerVolume(volume) {
    if (!Number.isInteger(volume) || volume < 0 || volume > 100) throw new RangeError('Invalid player volume');
    this.playerVolume = volume;
    this.applyPlayerVolume();
  }

  setPlayerMute(mute) {
    if (typeof mute !== 'boolean') throw new TypeError('Invalid player mute');
    this.playerMute = mute;
    this.applyPlayerVolume();
  }

  getPlayerGain(volume, track = this.playerVolumeTracks.get(volume)) {
    if (this.playerMute) return 0;
    return this.playerVolume / 100 *
      computeReplayGainFactor(track ? this.replayGains.get(track) : null, this.audioPlayer.replayGain);
  }

  applyPlayerGains() {
    for (const node of this.playerVolumeNodes) node.gain.value = this.getPlayerGain(node);
    this.scheduleRegionGain();
    for (const transport of this.rollingTransports ?? []) {
      if (transport.nativeFile) this.applyNativeFileGain(transport);
    }
  }

  applyNativeFileGain(transport) {
    const volume = this.playerVolumeGains.get(transport.sourceNode);
    transport.setNativeGain(this.getPlayerGain(volume));
  }

  /**
   * Read the ReplayGain values of a track so its source node starts at the right gain.
   * Resolves to null without reading while ReplayGain is off; score files never carry it.
   * `readTags` replaces the default tag reader for sources it cannot open.
   */
  readPlaybackReplayGain(track, readTags) {
    const { mode, source } = this.audioPlayer.replayGain ?? {};
    if ((mode !== 'track' && mode !== 'album') || !track || this.isMidiTrack(track)) return null;
    const reading = readReplayGain(track, { source, readTags });
    return this.audioPlayer.replayGainReady
      ? Promise.all([reading, this.audioPlayer.replayGainReady]).then(([value]) => value)
      : reading;
  }

  rememberReplayGain(replayGain, ...tracks) {
    for (const track of tracks) {
      const key = getReplayGainTrackKey(track);
      if (key) this.replayGains.set(key, replayGain);
    }
  }

  async applyReplayGainPreference() {
    const state = this.getCurrentState();
    const tracks = new Set([state?.currentTrack, this.nextBuffer?.playableTrack, this.nextBuffer?.track]);
    tracks.add(this.activeRegion?.transportPlan?.nextTrack);
    for (const node of this.playerVolumeNodes) tracks.add(this.playerVolumeTracks.get(node));
    await Promise.all([...tracks].map(async track => {
      const reading = this.readPlaybackReplayGain(track);
      if (reading) this.rememberReplayGain(await reading, track);
    }));
    this.applyPlayerGains();
  }

  applyPlayerVolume() {
    this.applyPlayerGains();
    if (this.midiTimeline) for (const node of this.getMidiWorklets()) {
      node.port.postMessage({ type: 'midiGain', gain: this.playerMute ? 0 : this.playerVolume / 100 });
    }
    this.updateState({ playerVolume: this.playerVolume, playerMute: this.playerMute,
      volume: this.playerVolume, volumeMax: 100 }, 'Player volume changed');
  }

  /**
   * Route a source through its own player volume node. A source for another song than the
   * current one names its track so that song's ReplayGain applies from the first sample.
   */
  preparePlaybackSource(sourceNode, track = this.getCurrentState()?.currentTrack) {
    if (!sourceNode) return null;
    const existingVolume = this.playerVolumeGains.get(sourceNode);
    if (existingVolume) return existingVolume;

    const audioContext = this.audioPlayer.audioContext;
    const volume = audioContext.createGain();
    if (sourceNode.nativeFileSource === true) volume.nativeFileSource = true;
    const trackKey = getReplayGainTrackKey(track);
    if (trackKey) this.playerVolumeTracks.set(volume, trackKey);
    volume.gain.value = this.getPlayerGain(volume);
    // The pipeline worklet reads discrete channels, so a mono source would reach channel 0 only.
    // A silent explicit-stereo input lifts the volume node's mixing count to at least two, and its
    // speaker upmix then copies mono to L and R at unity while wider sources pass through. This
    // needs no channel metadata, which media elements cannot expose before rendering.
    const stereoFloor = audioContext.createGain();
    stereoFloor.channelCount = 2;
    stereoFloor.channelCountMode = 'explicit';
    stereoFloor.gain.value = 0;
    sourceNode.connect(stereoFloor);
    stereoFloor.connect(volume);
    sourceNode.connect(volume);
    this.playbackStereoFloors.set(sourceNode, stereoFloor);
    this.playerVolumeGains.set(sourceNode, volume);
    this.playerVolumeNodes.add(volume);
    return volume;
  }

  isPipelineSourceConnected(sourceNode) {
    const pipelineSourceNode = this.getPipelineSourceNode(sourceNode);
    return !!pipelineSourceNode &&
      this.audioManager.isSourceConnectedToPipeline?.(pipelineSourceNode) === true;
  }

  setPrivatePipelineSourceMuted(sourceNode, muted, fadeIn = false, startTime = null) {
    const gate = this.privatePipelineSourceGates.get(sourceNode);
    if (!gate) return muted === false;

    try {
      const gain = gate.gain;
      gain.cancelScheduledValues?.(0);
      if (!muted && fadeIn && typeof gain.linearRampToValueAtTime === 'function') {
        const now = this.audioPlayer.audioContext.currentTime;
        const begin = Math.max(now, Number.isFinite(startTime) ? startTime : now);
        gain.setValueAtTime(0, now);
        // Keep the gate silent before a reserved source start as well. A zero
        // event only at that boundary can leave its first sample unprotected.
        if (begin > now) gain.setValueAtTime(0, begin);
        gain.linearRampToValueAtTime(1, begin + PLAYBACK_FADE_SECONDS);
      } else {
        gain.value = muted ? 0 : 1;
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  connectPrivatePipelineSource(sourceNode, { replaceDirectRoute = false, muted = true } = {}) {
    const existingGate = this.privatePipelineSourceGates.get(sourceNode);
    if (existingGate) {
      return this.setPrivatePipelineSourceMuted(sourceNode, muted) &&
        this.ensurePipelineSourceConnected(sourceNode);
    }

    let gate;
    let directRouteRemoved = false;
    let sourceConnectedToGate = false;
    let sourceOutputNode;
    try {
      sourceOutputNode = this.preparePlaybackSource(sourceNode);
      // Keep an unverified candidate private without muting unrelated sources
      // or changing the master output gain.
      gate = this.audioPlayer.audioContext.createGain();
      if (sourceOutputNode.nativeFileSource === true) gate.nativeFileSource = true;
      gate.gain.value = muted ? 0 : 1;
      if (replaceDirectRoute) {
        this.audioManager.disconnectSourceFromPipeline?.(sourceOutputNode);
        directRouteRemoved = true;
      }
      sourceOutputNode.connect(gate);
      sourceConnectedToGate = true;
      if (this.audioManager.connectSourceToPipeline?.(gate) !== true) {
        throw new Error('private-pipeline-source-connect-failed');
      }
      this.privatePipelineSourceGates.set(sourceNode, gate);
      return true;
    } catch (error) {
      if (sourceConnectedToGate) {
        try { sourceOutputNode.disconnect(gate); } catch (_) { /* not connected */ }
      }
      try { gate?.disconnect(); } catch (_) { /* not connected */ }
      if (directRouteRemoved) {
        try { this.audioManager.connectSourceToPipeline?.(sourceOutputNode); } catch (_) { /* unavailable */ }
      }
      return false;
    }
  }

  fadeOutPlaybackSource(sourceNode) {
    if (this.rollingTransport?.nativeFile && this.rollingTransport.sourceNode === sourceNode) {
      this.rollingTransport.flushNativeFile();
      return new Promise(resolve => setTimeout(resolve, PLAYBACK_FADE_SECONDS * 1000));
    }
    const audioContext = this.audioPlayer.audioContext;
    if (!sourceNode || audioContext?.state !== 'running') return null;
    if (!this.privatePipelineSourceGates.has(sourceNode) &&
        !this.connectPrivatePipelineSource(sourceNode, { replaceDirectRoute: true, muted: false })) {
      return null;
    }
    const gate = this.privatePipelineSourceGates.get(sourceNode);
    const gain = gate.gain;
    if (typeof gain.linearRampToValueAtTime !== 'function') return null;
    if (!this.getUseInputWithPlayer()) this.setManagedSourceNode(this.getPipelineSourceNode(sourceNode));

    const now = audioContext.currentTime;
    // Hold an unfinished resume ramp so a quick pause does not jump to full volume.
    if (typeof gain.cancelAndHoldAtTime === 'function') {
      gain.cancelAndHoldAtTime(now);
    } else {
      const value = gain.value;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(value, now);
    }
    const endTime = now + PLAYBACK_FADE_SECONDS;
    gain.linearRampToValueAtTime(0, endTime);
    return new Promise(resolve => {
      const waitForRenderedFade = () => {
        const remaining = endTime - audioContext.currentTime;
        if (audioContext.state !== 'running' || remaining <= 0) resolve();
        else setTimeout(waitForRenderedFade, remaining * 1000);
      };
      // Wall time can advance while a busy render thread is still fading.
      setTimeout(waitForRenderedFade, PLAYBACK_FADE_SECONDS * 1000);
    });
  }

  /**
   * Create and connect silent gain node for pipeline maintenance
   */
  createSilentGain() {
    try {
      const ioManager = this.audioManager.ioManager;
      const runningSilentSource = ioManager?.ensureSilentSourceFallback?.() || null;
      if (runningSilentSource) {
        if (!this.ensurePipelineSourceConnected(runningSilentSource)) return null;
        return runningSilentSource;
      }

      // Compatibility fallback for hosts without AudioIOManager. Production
      // uses its looping stereo buffer source so the worklet receives quanta.
      const silentGain = this.audioPlayer.audioContext.createGain();
      silentGain.gain.value = 0;
      if (this.audioManager.workletNode) {
        silentGain.connect(this.audioManager.workletNode);
      }
      return silentGain;
    } catch (e) {
      return null;
    }
  }

  /**
   * Keep AudioManager's exposed source and IO source synchronized.
   */
  setManagedSourceNode(sourceNode) {
    this.audioManager.sourceNode = sourceNode;
    if (this.audioManager.ioManager) {
      // sourceNode is the active compatibility route. Never overwrite the
      // canonical inputSourceNode retained by AudioIOManager.
      this.audioManager.ioManager.sourceNode = sourceNode;
    }
  }

  handoffInputToSilentSource() {
    const previousSource = this.originalSourceNode;
    const silentSource = this.createSilentGain();
    if (!silentSource) return null;
    if (previousSource && previousSource !== silentSource) {
      this.releasePipelineSource(previousSource);
    }
    this.setManagedSourceNode(silentSource);
    return silentSource;
  }

  preparePlayerSourceOwnership() {
    if (this.getUseInputWithPlayer()) {
      return { useInputWithPlayer: true, silentSource: null };
    }
    const previousManagerSource = this.audioManager.sourceNode;
    const previousIoSource = this.audioManager.ioManager?.sourceNode;
    const silentSource = this.createSilentGain();
    return silentSource ? {
      useInputWithPlayer: false,
      silentSource,
      previousManagerSource,
      previousIoSource,
      centrallyManagedSilent: this.audioManager.ioManager?.sourceNode === silentSource
    } : null;
  }

  rollbackPlayerSourceOwnership(ownership) {
    if (ownership?.useInputWithPlayer !== false) return;
    this.audioManager.sourceNode = ownership.previousManagerSource;
    if (this.audioManager.ioManager) {
      this.audioManager.ioManager.sourceNode = ownership.previousIoSource;
    }
    if (!ownership.centrallyManagedSilent &&
        ownership.silentSource !== ownership.previousManagerSource &&
        ownership.silentSource !== ownership.previousIoSource) {
      this.releasePipelineSource(ownership.silentSource);
    }
  }

  commitPlayerSourceOwnership(sourceNode, ownership) {
    if (ownership?.useInputWithPlayer !== false) return;
    const previousSource = this.originalSourceNode;
    if (previousSource && previousSource !== ownership.silentSource && previousSource !== sourceNode) {
      this.releasePipelineSource(previousSource);
    }
    this.setManagedSourceNode(sourceNode || ownership.silentSource);
  }

  replaceCanonicalInputSource(sourceNode) {
    if (this.shouldMixInputWithPlayer() && sourceNode &&
        !this.ensurePipelineSourceConnected(sourceNode)) {
      return false;
    }
    this.originalSourceNode = sourceNode || null;
    return true;
  }

  getDiagnosticSourceState() {
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
    const source = this.audioPlayer.airPlayPlayback?.active ? this.audioPlayer.airPlayPlayback.source :
      (state?.isPlaying || state?.isTransitioning ? this.getPlaybackBackendAdapter(state.playbackMode).getSource(this) : null);
    const gate = this.privatePipelineSourceGates.get(source);
    return {
      playerMute: this.playerMute, playerVolume: this.playerVolume, replayGainMode: this.audioPlayer.replayGain?.mode,
      volumeGain: this.playerVolumeGains.get(source)?.gain.value ?? null, hasPrivateGate: !!gate,
      privateGateGain: gate?.gain.value ?? null, directFile: !!this.rollingTransport?.nativeFile,
      nativeGain: this.rollingTransport?.nativeFile ? this.rollingTransport.nativeGain : null
    };
  }

  getPowerSourceStatus() {
    const live = this.audioPlayer.airPlayPlayback;
    if (live?.active) return { state: this.isPipelineSourceConnected(live.source) ? 'connected' : 'disconnected', sourcePresent: true };
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.() || null;
    const required = state?.isPlaying === true || state?.isTransitioning === true;
    if (!required) return { state: 'not-required', sourcePresent: false };
    const source = this.getPlaybackBackendAdapter(state?.playbackMode).getSource(this);
    if (!source) return { state: 'disconnected', sourcePresent: false };
    const connected = this.isPipelineSourceConnected(source);
    return {
      state: connected ? 'connected' : 'disconnected',
      sourcePresent: true
    };
  }

  releasePipelineSource(sourceNode, stop = false) {
    if (!sourceNode) return;

    const gate = this.privatePipelineSourceGates.get(sourceNode) || null;
    const volume = this.playerVolumeGains.get(sourceNode) || null;
    const stereoFloor = this.playbackStereoFloors.get(sourceNode) || null;
    const pipelineSourceNode = gate || volume || sourceNode;

    if (stop) {
      sourceNode.onended = null;
      try {
        sourceNode.stop();
      } catch (error) {
        // Continue releasing manager-owned edges when the source is already stopped.
      }
    }

    try {
      this.audioManager.disconnectSourceFromPipeline?.(pipelineSourceNode);
    } catch (error) {
      // Source teardown must continue even if manager-owned edge cleanup fails.
    }

    try {
      sourceNode.disconnect();
    } catch (error) {
      // Source teardown is complete even when the underlying node was already disconnected.
    }

    if (gate) {
      try { gate.disconnect(); } catch (_) { /* already disconnected */ }
      this.privatePipelineSourceGates.delete(sourceNode);
    }
    if (volume) {
      try { volume.disconnect(); } catch (_) { /* Already disconnected. */ }
      this.playerVolumeGains.delete(sourceNode);
      this.playerVolumeNodes.delete(volume);
    }
    if (stereoFloor) {
      try { stereoFloor.disconnect(); } catch (_) { /* Already disconnected. */ }
      this.playbackStereoFloors.delete(sourceNode);
    }
  }

  getUseInputWithPlayer() {
    if (this.audioManager.ioManager?.browserInput?.selected) return true;
    const integration = window.electronIntegration;
    const isElectron = !!(integration?.isElectronEnvironment?.() || integration?.isElectron);
    const preferences = isElectron
      ? (integration?.audioPreferences || window.audioPreferences)
      : (window.audioPreferences || integration?.audioPreferences);
    return preferences?.useInputWithPlayer === true;
  }

  shouldMixInputWithPlayer() {
    const route = this.audioManager.networkRoute;
    const session = this.audioManager._networkReceiveSession;
    const receiving = route?.receiveActive === true && route.receiveId != null &&
      session?.active === true && route.generation === session.generation;
    return this.getUseInputWithPlayer() && !receiving;
  }

  getPlaybackResumeKind() {
    return this.shouldMixInputWithPlayer() ? 'mixed-play' : 'player-only-play';
  }

  getPlaybackIntentIdentity(sourceGeneration, intendedPosition = 0, intent = null) {
    const state = this.getCurrentState();
    const track = intent?.track || state?.currentTrack || null;
    const fileName = typeof track?.file?.name === 'string' ? track.file.name : '';
    const trackKey = String(
      track?.libraryTrackId || track?.id || track?.path || fileName || track?.name || ''
    );
    return {
      playerIntentGeneration: sourceGeneration,
      sourceGeneration,
      trackKey,
      trackIndex: Number.isInteger(intent?.targetIndex)
        ? intent.targetIndex
        : (Number.isInteger(state?.currentTrackIndex) ? state.currentTrackIndex : -1),
      intendedPosition: Number.isFinite(intendedPosition) ? intendedPosition : 0
    };
  }

  async stagePlaybackActivation(backend, sourceGeneration, intendedPosition = 0, intent = null) {
    if (!this.audioManager?.isStagedAudioActivationEnabled?.()) return null;
    const powerPolicyController = this.audioManager.powerPolicyController;
    const releaseLease = powerPolicyController?.acquireLease?.(
      'player-activation',
      { mode: 'force-active' }
    ) || null;
    try {
      // The lease changes policy facts immediately, but an automatic-monitoring
      // command chosen before the lease was acquired may still be in flight.
      // Do not request the activation proof until reconciliation has consumed
      // the force-active lease and restored full processing.
      if (releaseLease && typeof powerPolicyController.requestReconcile === 'function') {
        await powerPolicyController.requestReconcile('player-activation-lease-barrier');
      }
      const stage = await this.audioManager.stageAudioActivation({
        intentKind: 'player',
        intentIdentity: this.getPlaybackIntentIdentity(sourceGeneration, intendedPosition, intent),
        resumeKind: this.getPlaybackResumeKind(),
        backend,
        requiredResourceKeys: ['audio-context', 'output-bridge', 'player-source', 'worklet'],
        activationAffectingConfig: {
          useInputWithPlayer: this.getUseInputWithPlayer(),
          outputChannels: window.audioPreferences?.outputChannels || 2
        }
      });
      if (stage && releaseLease) {
        Object.defineProperty(stage, '_releasePlayerActivationLease', {
          configurable: true,
          value: releaseLease
        });
      } else if (!stage) {
        releaseLease?.();
      }
      return stage;
    } catch (error) {
      releaseLease?.();
      throw error;
    }
  }

  releasePlaybackActivationStage(stage) {
    const releaseLease = stage?._releasePlayerActivationLease;
    if (typeof releaseLease !== 'function') return;
    delete stage._releasePlayerActivationLease;
    releaseLease();
  }

  async resumePlaybackAudioContext(userInitiated = true) {
    const controller = this.audioManager?.powerPolicyController;
    if (controller?.enabled) {
      if (!userInitiated) {
        if (typeof controller.ensureActiveForAutomaticPlayback !== 'function') return false;
        return await controller.ensureActiveForAutomaticPlayback() !== false;
      }
      if (typeof controller.ensureActive === 'function') {
        return await controller.ensureActive(this.getPlaybackResumeKind()) !== false;
      }
    }
    const contextManager = this.audioManager?.contextManager;
    if (typeof contextManager?.resumeAudioContext === 'function') {
      await contextManager.resumeAudioContext();
      return true;
    }

    const audioContext = this.audioPlayer?.audioContext;
    if (audioContext?.state === 'suspended' && typeof audioContext.resume === 'function') {
      try {
        await audioContext.resume();
      } catch (error) {
        console.warn('[AudioContextManager] AudioContext resume before playback failed:', error);
      }
    }
    return audioContext?.state !== 'suspended';
  }
  
  /**
   * Connect buffer source to audio manager
   */
  connectBufferSource(bufferSource, { privateUntilCommit = false } = {}) {
    const useInputWithPlayer = this.getUseInputWithPlayer();
    if (!this.audioManager.workletNode) {
      console.warn('[AudioContextManager] Worklet node unavailable; refusing direct destination playback.');
      return false;
    }
    this.preparePlaybackSource(bufferSource);
    if (!useInputWithPlayer && !this.handoffInputToSilentSource()) return false;
    const connected = privateUntilCommit
      ? this.connectPrivatePipelineSource(bufferSource)
      : this.ensurePipelineSourceConnected(bufferSource);
    if (!connected) return false;
    if (!useInputWithPlayer) this.setManagedSourceNode(this.getPipelineSourceNode(bufferSource));
    return true;
  }

  connectScheduledBufferSource(bufferSource) {
    if (!bufferSource || !this.audioManager.workletNode) return false;
    this.preparePlaybackSource(bufferSource);
    return this.ensurePipelineSourceConnected(bufferSource);
  }
  
  /**
   * Connect media source to audio manager
   */
  connectMediaSource(mediaSource) {
    const useInputWithPlayer = this.getUseInputWithPlayer();
    if (!this.audioManager.workletNode) return false;
    this.preparePlaybackSource(mediaSource);
    if (!useInputWithPlayer && !this.handoffInputToSilentSource()) return false;
    if (!this.ensurePipelineSourceConnected(mediaSource)) return false;
    if (!useInputWithPlayer) this.setManagedSourceNode(this.getPipelineSourceNode(mediaSource));
    return true;
  }
  
  /**
   * Create and configure buffer source with common settings
   */
  createBufferSource(buffer, instanceId, activation = null) {
    const bufferSource = this.audioPlayer.audioContext.createBufferSource();
    bufferSource.buffer = buffer;
    if (!this.connectBufferSource(bufferSource, {
      privateUntilCommit: activation?.privateUntilCommit === true
    })) {
      this.releasePipelineSource(bufferSource);
      throw new Error('pipeline-source-connect-failed');
    }
    
    bufferSource.onended = () => {
      this.releasePipelineSource(bufferSource);
      if (activation && activation.isCommitted?.() !== true) {
        activation.onPendingEnded?.();
        return;
      }
      if (this.commitScheduledBufferTransitionForSource(bufferSource)) return;
      const state = this.audioPlayer.stateManager?.getStateSnapshot();
      if (this.currentInstanceId === instanceId && !state?.isTransitioning && !state?.isStopped) {
        this.handleTrackEnded();
      }
    };
    
    return bufferSource;
  }

  advancePlaybackInstanceToken() {
    this.currentInstanceId++;
    this.playbackInstanceId = this.currentInstanceId;
    return this.currentInstanceId;
  }
  
  /**
   * Maintain silent source for pipeline when useInputWithPlayer is false
   */
  maintainSilentSource() {
    const useInputWithPlayer = this.getUseInputWithPlayer();
    if (!useInputWithPlayer) {
      this.handoffInputToSilentSource();
    }
  }

  getActivePlaybackRegion() {
    return this.activeRegion?.sourceGeneration === this.activeSourceGeneration
      ? this.activeRegion.region
      : null;
  }

  getCurrentPlaybackTime() {
    const state = this.getCurrentState();
    if (state?.liveInputActive || this.audioPlayer.playbackManager?.isUnloadedPlaybackSession?.(state)) {
      return state.currentTrackPosition || 0;
    }
    return this.getPlaybackBackendAdapter(state?.playbackMode).getTime(this, state);
  }

  async restartAudioElementPlayback(userInitiated = true) {
    if (userInitiated) this.cancelVideoNaturalEnd();
    this.invalidateAutomaticMoveForManualCommand();
    const audioElement = this.audioPlayer.audioElement;
    if (!audioElement) return false;
    this.setVideoPresentationSource(this.videoPresentation.source);

    const previousRegion = this.activeRegion;
    if (previousRegion?.sourceGeneration === this.activeSourceGeneration) {
      this.clearRegionBoundaryTimer();
      this.settlePendingRegionMetadata(false);
      const sourceGeneration = Math.max(
        this.sourceGenerationSequence,
        this.activeSourceGeneration
      ) + 1;
      this.sourceGenerationSequence = sourceGeneration;
      this.activeSourceGeneration = sourceGeneration;
      this.activeRegion = {
        region: previousRegion.region,
        track: previousRegion.track,
        sourceGeneration,
        physicalSourceKey: previousRegion.physicalSourceKey,
        boundaryCommitted: false,
        endedRecoveryPromise: null,
        transportPlan: null,
        transportPlanPending: false,
        transportPlanPromise: null,
        metadataValidated: true,
        metadataPromise: Promise.resolve(true)
      };
      this.updateState({
        currentTrackDuration: previousRegion.region.durationSec,
        currentTrackPosition: 0
      }, 'Playback region restarted');
      this.prepareRegionTransportPlan(this.activeRegion);
    }

    await this.seekAudioElement(0, { notifyHarmony: false });
    this.notifyStreamBoundary();
    return true;
  }

  clearRegionBoundaryTimer() {
    this.regionBoundaryArmToken += 1;
    this.regionBoundaryTime = null;
    this.cancelRegionGain();
    if (this.regionBoundaryTimer !== null) {
      clearTimeout(this.regionBoundaryTimer);
      this.regionBoundaryTimer = null;
    }
  }

  cancelRegionGain() {
    const volume = this.regionGainNode;
    if (!volume) return;
    volume.gain.cancelScheduledValues(0);
    volume.gain.value = this.getPlayerGain(volume);
    this.regionGainNode = null;
  }

  getContiguousRegion(activeRegion, track) {
    if (!activeRegion?.physicalSourceKey ||
        activeRegion.physicalSourceKey !== getPlaybackPhysicalSourceKey(track)) return null;
    try {
      const next = getPlaybackRegion(track);
      return next && activeRegion.region.endFrame === next.startFrame &&
        isRegionPlayableInMedia(next, this.audioPlayer.audioElement?.duration) ? next : null;
    } catch {
      return null;
    }
  }

  scheduleRegionGain() {
    this.cancelRegionGain();
    const plan = this.activeRegion?.transportPlan;
    if (!plan || !Number.isFinite(this.regionBoundaryTime) ||
        !['track', 'album'].includes(this.audioPlayer.replayGain?.mode) ||
        !this.audioPlayer.playbackManager?.isPlannedRegionMoveCurrent?.(plan) ||
        !this.getContiguousRegion(this.activeRegion, plan.nextTrack)) return;
    const volume = this.playerVolumeGains.get(this.mediaSource);
    if (!volume) return;
    this.regionGainNode = volume;
    volume.gain.setValueAtTime(this.getPlayerGain(volume, getReplayGainTrackKey(plan.nextTrack)), this.regionBoundaryTime);
  }

  settlePendingRegionMetadata(value) {
    const pending = this.pendingRegionMetadata;
    if (!pending) return;
    this.pendingRegionMetadata = null;
    pending.resolve(value === true);
  }

  clearActiveRegion() {
    this.clearRegionBoundaryTimer();
    this.settlePendingRegionMetadata(false);
    this.activeRegion = null;
  }

  beginActiveRegion(track, sourceGeneration) {
    const region = getPlaybackRegion(track);
    this.clearActiveRegion();
    if (!region) return null;

    let resolveMetadata;
    const metadataPromise = new Promise(resolve => { resolveMetadata = resolve; });
    const activeRegion = {
      region,
      track,
      sourceGeneration,
      physicalSourceKey: getPlaybackPhysicalSourceKey(track),
      boundaryCommitted: false,
      endedRecoveryPromise: null,
      transportPlan: null,
      transportPlanPending: false,
      transportPlanPromise: null,
      metadataValidated: false,
      metadataPromise
    };
    this.activeRegion = activeRegion;
    this.pendingRegionMetadata = {
      activeRegion,
      resolve: resolveMetadata
    };
    return activeRegion;
  }

  setValidatedActiveRegion(track, sourceGeneration) {
    const region = getPlaybackRegion(track);
    this.clearActiveRegion();
    if (!region) return null;
    this.activeRegion = {
      region,
      track,
      sourceGeneration,
      physicalSourceKey: getPlaybackPhysicalSourceKey(track),
      boundaryCommitted: false,
      endedRecoveryPromise: null,
      transportPlan: null,
      transportPlanPending: false,
      transportPlanPromise: null,
      metadataValidated: true,
      metadataPromise: Promise.resolve(true)
    };
    return this.activeRegion;
  }

  waitForActiveRegionMetadata(sourceGeneration) {
    const activeRegion = this.activeRegion;
    if (!activeRegion || activeRegion.sourceGeneration !== sourceGeneration) return Promise.resolve(true);
    return activeRegion.metadataPromise;
  }

  handleRegionLoadedMetadata(audioElement) {
    const activeRegion = this.activeRegion;
    if (!activeRegion || activeRegion.sourceGeneration !== this.activeSourceGeneration) return false;
    if (!isRegionPlayableInMedia(activeRegion.region, audioElement.duration)) {
      this.settlePendingRegionMetadata(false);
      return true;
    }

    try {
      audioElement.currentTime = getRegionStartTime(activeRegion.region);
    } catch (error) {
      this.settlePendingRegionMetadata(false);
      return true;
    }

    activeRegion.metadataValidated = true;
    this.updateState({
      currentTrackDuration: activeRegion.region.durationSec,
      currentTrackPosition: 0
    }, 'Playback region metadata validated');
    this.settlePendingRegionMetadata(true);
    this.prepareRegionTransportPlan(activeRegion);
    return true;
  }

  prepareRegionTransportPlan(activeRegion = this.activeRegion) {
    if (!activeRegion || activeRegion !== this.activeRegion ||
        activeRegion.sourceGeneration !== this.activeSourceGeneration) return Promise.resolve(null);
    if (activeRegion.transportPlanPending) return activeRegion.transportPlanPromise;
    activeRegion.transportPlan = null;
    const playbackManager = this.audioPlayer.playbackManager;
    if (typeof playbackManager?.preparePlannedRegionMove !== 'function') return Promise.resolve(null);
    activeRegion.transportPlanPending = true;
    const planPromise = playbackManager.preparePlannedRegionMove(activeRegion.track).then(async plan => {
      if (this.getContiguousRegion(activeRegion, plan?.nextTrack)) {
        const reading = this.readPlaybackReplayGain(plan.nextTrack);
        if (reading) this.rememberReplayGain(await reading, plan.nextTrack);
      }
      if (activeRegion === this.activeRegion &&
          activeRegion.sourceGeneration === this.activeSourceGeneration &&
          activeRegion.transportPlanPromise === planPromise &&
          !activeRegion.boundaryCommitted) {
        activeRegion.transportPlan = plan;
        this.scheduleRegionGain();
      }
      return plan;
    }).catch(error => {
      if (activeRegion === this.activeRegion) {
        console.warn('[AudioContextManager] Next playback region preparation failed:', error);
      }
      return null;
    }).finally(() => {
      if (activeRegion.transportPlanPromise === planPromise) {
        activeRegion.transportPlanPending = false;
      }
    });
    activeRegion.transportPlanPromise = planPromise;
    return planPromise;
  }

  refreshActiveRegionTransportPlan() {
    const activeRegion = this.activeRegion;
    if (!activeRegion) {
      const state = this.getCurrentState();
      const cleanup = this.clearNextTrackBuffer();
      const invalidationToken = this.nextBufferRequestToken;
      if (this.isGaplessPlaybackEnabled() &&
          ['bufferSource', 'rollingPcm', 'audioElement'].includes(state?.playbackMode) &&
          state?.isPlaying === true && state.isStopped !== true) {
        void cleanup.then(() => {
          const currentState = this.getCurrentState();
          if (this.nextBufferRequestToken !== invalidationToken ||
              !this.isGaplessPlaybackEnabled() ||
              !['bufferSource', 'rollingPcm', 'audioElement'].includes(currentState?.playbackMode) ||
              currentState?.isPlaying !== true || currentState.isStopped === true) return;
          void this.prepareNextTrackBufferWithRepeatMode();
        });
        return true;
      }
      return false;
    }
    if (!activeRegion || activeRegion.sourceGeneration !== this.activeSourceGeneration ||
        activeRegion.boundaryCommitted || activeRegion.metadataValidated !== true) {
      return false;
    }
    const currentTrack = this.getCurrentState()?.currentTrack;
    if (!samePlaybackEntry(activeRegion.track, currentTrack)) return false;

    this.cancelRegionGain();
    activeRegion.transportPlan = null;
    activeRegion.transportPlanPending = false;
    activeRegion.transportPlanPromise = null;
    this.prepareRegionTransportPlan(activeRegion);
    return true;
  }

  isActiveRegionPlayback(activeRegion, sourceGeneration, armToken) {
    const state = this.getCurrentState();
    return activeRegion === this.activeRegion &&
      activeRegion?.sourceGeneration === sourceGeneration &&
      activeRegion.boundaryCommitted !== true &&
      armToken === this.regionBoundaryArmToken &&
      state?.playbackMode === 'audioElement' &&
      state.isTransitioning !== true &&
      state.isPlaying === true &&
      state.isPaused !== true &&
      state.isStopped !== true &&
      this.waitingAudioElement !== this.audioPlayer.audioElement;
  }

  armRegionBoundaryTimer() {
    this.clearRegionBoundaryTimer();
    this.announceFiniteStreamEnd();
    const activeRegion = this.activeRegion;
    const audioElement = this.audioPlayer.audioElement;
    const endTime = getRegionEndTime(activeRegion?.region);
    if (!activeRegion || activeRegion.boundaryCommitted || endTime === null ||
        !audioElement || !this.isActiveRegionPlayback(
          activeRegion,
          activeRegion.sourceGeneration,
          this.regionBoundaryArmToken
        ) || audioElement.paused === true) return;

    const playbackRate = Number(audioElement.playbackRate);
    if (!Number.isFinite(playbackRate) || playbackRate <= 0) return;
    const remaining = endTime - audioElement.currentTime;
    const sourceGeneration = activeRegion.sourceGeneration;
    const armToken = this.regionBoundaryArmToken;
    if (remaining <= 0) {
      queueMicrotask(() => this.commitRegionBoundary(sourceGeneration, armToken));
      return;
    }
    this.regionBoundaryTime = this.audioPlayer.audioContext?.currentTime + remaining / playbackRate;
    this.scheduleRegionGain();
    this.regionBoundaryTimer = setTimeout(() => {
      this.regionBoundaryTimer = null;
      this.commitRegionBoundary(sourceGeneration, armToken);
    }, (remaining / playbackRate) * 1000);
  }

  commitRegionBoundary(sourceGeneration, armToken = this.regionBoundaryArmToken) {
    const activeRegion = this.activeRegion;
    const audioElement = this.audioPlayer.audioElement;
    if (!audioElement || !this.isActiveRegionPlayback(activeRegion, sourceGeneration, armToken)) return false;
    const endTime = getRegionEndTime(activeRegion.region);
    if (endTime === null) return false;
    if (audioElement.currentTime < endTime) {
      this.armRegionBoundaryTimer();
      return false;
    }

    activeRegion.boundaryCommitted = true;
    const playbackManager = this.audioPlayer.playbackManager;
    const plan = activeRegion.transportPlanPending !== true &&
      playbackManager?.isPlannedRegionMoveCurrent?.(activeRegion.transportPlan) === true
      ? activeRegion.transportPlan
      : null;
    const nextTrack = plan?.nextTrack ?? null;
    const nextRegion = this.getContiguousRegion(activeRegion, nextTrack);
    if (nextRegion &&
        playbackManager?.commitPlannedRegionMove?.(plan, {
          position: mediaTimeToLogicalTime(nextRegion, audioElement.currentTime),
          duration: nextRegion.durationSec
        }) === true) {
      const volume = this.playerVolumeGains.get(this.mediaSource);
      if (volume) {
        this.playerVolumeTracks.set(volume, getReplayGainTrackKey(nextTrack));
        volume.gain.value = this.getPlayerGain(volume);
      }
      this.clearRegionBoundaryTimer();
      const nextSourceGeneration = ++this.sourceGenerationSequence;
      this.cancelPendingHarmonyMediaSeek(audioElement);
      this.activeSourceGeneration = nextSourceGeneration;
      this.activeRegion = {
        region: nextRegion,
        track: nextTrack,
        sourceGeneration: nextSourceGeneration,
        physicalSourceKey: activeRegion.physicalSourceKey,
        boundaryCommitted: false,
        endedRecoveryPromise: null,
        transportPlan: null,
        transportPlanPending: false,
        transportPlanPromise: null,
        metadataValidated: true,
        metadataPromise: Promise.resolve(true)
      };
      this.loadMetadata(nextTrack, null, plan.nextOrdinal);
      this.prepareRegionTransportPlan(this.activeRegion);
      this.armRegionBoundaryTimer();
      this.audioPlayer.ui?.updatePlayerUIState?.();
      return true;
    }

    this.clearRegionBoundaryTimer();
    this.captureVideoNaturalEnd();
    try {
      audioElement.pause();
      audioElement.currentTime = endTime;
    } catch (_) {
      // Normal transport still owns recovery when the media element cannot be clamped.
    }
    this.updateState({
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentTrackPosition: activeRegion.region.durationSec
    }, 'Playback region boundary reached');
    void this.advancePastTrackEnd(this.createPreparedAutomaticMove(plan));
    return true;
  }

  handlePrematureRegionEnded() {
    const activeRegion = this.activeRegion;
    if (!activeRegion || getRegionEndTime(activeRegion.region) === null) {
      return false;
    }
    if (activeRegion.endedRecoveryPromise) return true;
    if (activeRegion.boundaryCommitted) return false;
    activeRegion.boundaryCommitted = true;
    this.clearRegionBoundaryTimer();
    const error = new Error('Playback source ended before the logical track boundary');
    error.code = 'mediaLoadFailed';
    const failedIndex = this.audioPlayer.stateManager?.getCurrentTrackIndex?.();
    const playbackManager = this.audioPlayer.playbackManager;
    const recovery = playbackManager?.catalogSequence &&
        typeof playbackManager.recoverCatalogTrackLoadFailure === 'function'
      ? playbackManager.recoverCatalogTrackLoadFailure(error, failedIndex)
      : this.completeTrackLoadFailure(
          error,
          error,
          () => activeRegion !== this.activeRegion,
          failedIndex
        );
    activeRegion.endedRecoveryPromise = Promise.resolve(recovery).catch(recoveryError => {
      console.error('[AudioContextManager] Playback region end recovery failed:', recoveryError);
      return false;
    });
    return true;
  }

  /**
   * Capture the most accurate playback position before replacing graph nodes.
   */
  getPlaybackPositionForGraphRebind(state) {
    let position = Number.isFinite(state?.currentTrackPosition) ? state.currentTrackPosition : 0;

    if (state?.playbackMode === 'bufferSource' && this.currentBufferSource && this.audioPlayer.audioContext) {
      try {
        const duration = this.bufferDuration || state.currentTrackDuration || 0;
        const elapsedTime = this.audioPlayer.audioContext.currentTime - this.bufferStartTime;
        if (Number.isFinite(elapsedTime)) {
          position = duration > 0 ? Math.max(0, Math.min(elapsedTime, duration)) : Math.max(0, elapsedTime);
        }
      } catch (e) {
        // Fall back to StateManager's last known position.
      }
    } else if (state?.playbackMode === 'midi') {
      const pending = this.midiPreparation;
      position = pending && pending.timeline === this.midiTimeline && !pending.preservePresentation
        ? pending.position : this.getCurrentMidiTime();
    } else if (state?.playbackMode === 'rollingPcm' && this.rollingTransport) {
      position = this.rollingTransport.currentTime;
    } else if (state?.playbackMode === 'audioElement' && this.audioPlayer.audioElement) {
      const elementTime = this.audioPlayer.audioElement.currentTime;
      if (Number.isFinite(elementTime)) {
        position = mediaTimeToLogicalTime(this.getActivePlaybackRegion(), elementTime);
      }
    }

    return Math.max(0, position);
  }

  /**
   * Resolve the track that should remain attached across an audio graph reset.
   */
  getTrackForGraphRebind(state) {
    if (state?.currentTrack) {
      return state.currentTrack;
    }

    const currentIndex = this.audioPlayer.stateManager?.getCurrentTrackIndex?.() ??
      this.audioPlayer.playbackManager?.currentTrackIndex ??
      -1;

    if (currentIndex >= 0) {
      return this.audioPlayer.playbackManager?.getTrack?.(currentIndex) || null;
    }

    return null;
  }

  getDisplayTrackName(track) {
    track = track?.presentationTrack ?? track;
    const title = track?.meta?.title;
    const artist = track?.meta?.artist;
    if (title && artist) return `${artist} - ${title}`;
    if (title) return title;
    return track?.name || '';
  }

  /**
   * Stop and detach the current backend before rebinding playback.
   */
  detachCurrentGraphNodesForRebind() {
    this.cancelPendingHarmonyMediaSeek();
    this.clearRegionBoundaryTimer();
    if (this.pendingBufferSource) {
      this.releasePipelineSource(this.pendingBufferSource, true);
      this.pendingBufferSource = null;
    }
    this.pendingMediaActivation = null;
    if (this.currentBufferSource) {
      this.releasePipelineSource(this.currentBufferSource, true);
      this.currentBufferSource = null;
    }

    if (this.rollingTransport) {
      const transport = this.rollingTransport;
      this.rollingTransport = null;
      void this.disposeRollingTransport(transport);
    }

    if (this.mediaSource) {
      this.releasePipelineSource(this.mediaSource);
      this.mediaSource = null;
    }

    if (this.audioPlayer.audioElement) {
      try {
        this.audioPlayer.audioElement.pause();
      } catch (e) {
        // Silent fail
      }
    }

    this.clearBufferMonitoring();
    this.advancePlaybackInstanceToken();
  }

  /**
   * Drop an element bound to an old AudioContext so fallback playback can bind
   * a fresh MediaElementSource to the new context.
   */
  removeAudioElementEventHandlers(audioElement) {
    if (!audioElement) return;
    this.cancelPendingHarmonyMediaSeek(audioElement);
    const handlers = [
      ['ended', this.eventHandlers.ended],
      ['timeupdate', this.eventHandlers.timeupdate],
      ['error', this.eventHandlers.error],
      ['loadedmetadata', this.eventHandlers.loadedmetadata],
      ['ratechange', this.eventHandlers.ratechange],
      ['waiting', this.eventHandlers.waiting],
      ['playing', this.eventHandlers.playing]
    ];

    handlers.forEach(([eventName, handler]) => {
      if (handler) {
        try {
          audioElement.removeEventListener(eventName, handler);
        } catch (e) {
          // Silent fail
        }
      }
    });

    this.eventHandlers = {
      ended: null,
      timeupdate: null,
      error: null,
      loadedmetadata: null,
      ratechange: null,
      waiting: null,
      playing: null
    };
    if (this.waitingAudioElement === audioElement) this.waitingAudioElement = null;
  }

  detachAudioElement(audioElement, { clearSource = false, clearPlayerReference = false } = {}) {
    if (!audioElement) return;

    this.removeAudioElementEventHandlers(audioElement);

    try {
      audioElement.pause();
    } catch (e) {
      // Silent fail
    }

    if (clearSource) {
      try {
        audioElement.src = '';
      } catch (e) {
        // Silent fail
      }
    }

    if (clearPlayerReference && this.audioPlayer.audioElement === audioElement) {
      this.audioPlayer.audioElement = null;
    }
  }

  detachAudioElementForGraphRebuild() {
    this.detachAudioElement(this.audioPlayer.audioElement, {
      clearPlayerReference: true
    });
  }

  /**
   * Rebind an existing player to a freshly recreated AudioContext/Worklet graph.
   */
  async handleAudioGraphRebuilt() {
    if (this.audioPlayer.airPlayPlayback?.source || this.audioPlayer.airPlayPlayback?.preparing) {
      await this.audioPlayer.airPlayPlayback.stopSession();
    }
    const newAudioContext = this.audioManager.contextManager?.audioContext ??
      this.audioManager.audioContext;
    if (!newAudioContext) {
      return;
    }
    return this.rebindCurrentPlayback({ stopCurrentFirst: false, newAudioContext });
  }

  async rebindCurrentPlayback({ stopCurrentFirst, newAudioContext = null, restoreState = null }) {
    this.supersedeRollingSeekCandidate();

    const state = this.getCurrentState();
    if (this.audioPlayer.playbackManager?.isUnloadedPlaybackSession?.(state)) {
      if (newAudioContext) {
        this.audioPlayer.audioContext = newAudioContext;
        this.originalSourceNode = this.audioManager.ioManager?.inputSourceNode ||
          this.audioManager.ioManager?.sourceNode || this.audioManager.sourceNode || null;
      }
      return;
    }
    const currentTrack = this.getTrackForGraphRebind(state);
    const playbackState = restoreState ?? state;
    const wasPlaying = !!playbackState?.isPlaying;
    const wasPaused = !!playbackState?.isPaused;
    const wasStopped = !!playbackState?.isStopped;
    const restorePosition = restoreState
      ? restoreState.currentTrackPosition
      : this.getPlaybackPositionForGraphRebind(state);
    const captured = this.midiRebindCheckpoint;
    this.midiRebindCheckpoint = null;
    let midiCheckpoint = null;
    if (captured) {
      if (captured.timeline === this.midiTimeline && captured.position === restorePosition &&
          captured.stopToken === this.stopRequestToken && captured.generation === this.midiGeneration) {
        midiCheckpoint = captured;
      }
    }
    if (!midiCheckpoint && this.midiCheckpointAvailable && this.midiCheckpointTimeline === this.midiTimeline &&
        this.midiCheckpointPosition === restorePosition) {
      midiCheckpoint = { available: true, position: restorePosition, timeline: this.midiTimeline };
    }
    const currentTrackIndex = state?.currentTrackIndex;
    if (state?.playbackMode === 'midi' && this.midiTimeline) {
      this.postMidiTransport(false, restorePosition, { mode: midiCheckpoint ? 'pause' : 'reset' });
    }
    void this.disposeRollingPreparationsForOwner(this.activeGraphRebuildRequest);
    const graphRebuildGeneration = ++this.graphRebuildGeneration;
    const graphRebuildRequest = currentTrack ? {
      generation: graphRebuildGeneration,
      transportCommandGeneration: state?.transportCommandGeneration ?? 0,
      track: currentTrack,
      trackIndex: currentTrackIndex,
      position: restorePosition,
      midiCheckpoint,
      transportIntent: {
        isPlaying: wasPlaying,
        isPaused: wasPaused,
        isStopped: wasStopped,
        command: null,
        position: restorePosition
      }
    } : null;
    this.activeGraphRebuildRequest = graphRebuildRequest;
    if (stopCurrentFirst) {
      this.stopRequestToken++;
      this.detachCurrentGraphNodesForRebind();
      this.maintainSilentSource();
    }
    this.cancelPendingMediaCandidateReadiness();
    this.clearNextTrackBuffer();
    this.clearRegionBoundaryTimer();
    this.clearBufferMonitoring();
    const isGraphRebuildOwnerCurrent = () => {
      if (graphRebuildRequest) return this.isGraphRebuildRequestOwnerCurrent(graphRebuildRequest);
      return graphRebuildGeneration === this.graphRebuildGeneration;
    };
    const isGraphRebuildCurrent = () => {
      if (!isGraphRebuildOwnerCurrent()) {
        return false;
      }
      const currentState = this.getCurrentState();
      const expectedTrackIndex = graphRebuildRequest?.trackIndex ?? currentTrackIndex;
      if (Number.isInteger(expectedTrackIndex) && currentState?.currentTrackIndex !== expectedTrackIndex) {
        return false;
      }
      return !currentState?.currentTrack || samePlaybackEntry(currentState.currentTrack, currentTrack);
    };
    const settleGraphRebindFailure = () => {
      const transportIntent = graphRebuildRequest?.transportIntent ?? {
        isPlaying: false,
        isPaused: !wasStopped,
        isStopped: wasStopped,
        command: null
      };
      this.detachCurrentGraphNodesForRebind();
      this.detachAudioElementForGraphRebuild();
      this.revokeCurrentObjectURL();
      this.clearActiveRegion();
      this.releasePartialDecodeBufferReservation(this.currentBuffer);
      this.currentBuffer = null;
      this.currentPlaybackDecision = null;
      this.updateState({
        currentBuffer: null,
        nextBuffer: null,
        ...(transportIntent.command
          ? { currentTrackPosition: transportIntent.isStopped ? 0 : graphRebuildRequest.position }
          : {}),
        isTransitioning: false,
        transitionType: null,
        isPlaying: false,
        isPaused: !transportIntent.isStopped,
        isStopped: transportIntent.isStopped
      }, 'Audio graph rebind failed');
    };

    if (newAudioContext) {
      this.audioPlayer.audioContext = newAudioContext;
      this.originalSourceNode = this.audioManager.ioManager?.inputSourceNode ||
        this.audioManager.ioManager?.sourceNode || this.audioManager.sourceNode || null;
    }

    if (!currentTrack) {
      this.detachCurrentGraphNodesForRebind();
      this.releasePartialDecodeBufferReservation(this.currentBuffer);
      this.currentBuffer = null;
      this.clearNextTrackBuffer();
      this.updateState({
        currentBuffer: null,
        nextBuffer: null,
        isTransitioning: false,
        transitionType: null
      }, 'Audio graph rebuilt without active track');
      return;
    }

    this.updateState({
      isTransitioning: true,
      transitionType: 'audio-reset'
    }, 'Audio graph rebuild rebinding playback');

    let rebuildTrack = currentTrack;
    let rebuildDescriptor = null;
    let rebuildDecisionRecord = null;
    let rebuildBuffer = null;
    let backendCommitted = false;
    try {
      const revalidation = currentTrack.sourceKind === 'electron-file'
        ? await this.audioPlayer.playbackManager?.prepareCatalogTrackForGraphRebuild?.(currentTrack)
        : null;
      if (Number.isSafeInteger(revalidation?.ordinal) &&
          samePlaybackEntry(revalidation.track ?? currentTrack, graphRebuildRequest.track)) {
        graphRebuildRequest.trackIndex = revalidation.ordinal;
      }
      if (revalidation?.handled) {
        if (isGraphRebuildCurrent()) settleGraphRebindFailure();
        return;
      }
      if (!isGraphRebuildCurrent()) return;
      const isStale = typeof revalidation?.isCurrent === 'function'
        ? () => !isGraphRebuildCurrent() || !revalidation.isCurrent()
        : () => !isGraphRebuildCurrent();
      let playableTrack = this.resolveTrackProvider(revalidation?.track ?? currentTrack);
      if (playableTrack instanceof Promise) playableTrack = await playableTrack;
      rebuildTrack = playableTrack;
      if (isStale()) return;
      const descriptor = this.createPlaybackSourceDescriptor(playableTrack);
      if (this.isMidiTrack(playableTrack)) {
        const prepared = await this.prepareTrackTransitionRequest(playableTrack,
          graphRebuildRequest.trackIndex, isStale, null, null, graphRebuildRequest);
        if (!prepared || isStale()) return;
        const checkpoint = graphRebuildRequest.midiCheckpoint;
        if (checkpoint?.timeline) prepared.midiTimeline = checkpoint.timeline;
        const candidate = this.prepareMidiTransitionCandidate(prepared, ++this.sourceGenerationSequence);
        candidate.preserveMidiCheckpoint = !!checkpoint;
        if (!this.commitPreparedTrackCandidate(candidate, prepared, null, isStale, false)) {
          this.cleanupPreparedTransitionCandidate(candidate);
          return;
        }
        const intent = graphRebuildRequest.transportIntent;
        this.postMidiTransport(false, intent.isStopped ? 0 : graphRebuildRequest.position,
          { mode: checkpoint ? 'pause' : 'reset' });
        if (checkpoint) {
          if (checkpoint.position > this.midiTimeline.duration) throw new Error('MIDI checkpoint song changed');
          this.midiCheckpointAvailable = checkpoint.available;
          this.midiCheckpointTimeline = this.midiTimeline;
          this.midiCheckpointPosition = checkpoint.position;
          this.midiPosition = checkpoint.position;
        }
        this.activeGraphRebuildRequest = null;
        this.updateState({ isPaused: intent.isPaused || intent.isPlaying, isStopped: intent.isStopped,
          currentTrackPosition: this.midiPosition }, 'MIDI rebound after audio graph rebuild');
        if (intent.isPlaying) await this.playMidi();
        else if (!restoreState && !intent.command && checkpoint?.draining && checkpoint.available) {
          await this.playMidi(this.stopRequestToken, null, { draining: true });
        }
        backendCommitted = true;
        return;
      }
      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      if (isStale()) return;
      const previousDecision = this.currentPlaybackDecision;
      const reusableFallbackBuffer = this.isGaplessPlaybackEnabled() &&
        previousDecision?.partialDecodeFallbackAdmission &&
        samePlaybackEntry(previousDecision.playableTrack, currentTrack)
        ? this.currentBuffer
        : null;
      let decisionRecord = previousDecision?.mediaFallbackLocked === true &&
          samePlaybackEntry(previousDecision.playableTrack, currentTrack)
        ? {
            ...previousDecision,
            playableTrack,
            descriptor,
            committedMode: 'media',
            mediaFallbackLocked: true
          }
        : reusableFallbackBuffer
          ? {
              ...previousDecision,
              playableTrack,
              descriptor,
              committedMode: 'buffer',
              rollingTransport: null
            }
          : this.preparePlaybackDecisionRecord(
            playableTrack,
            descriptor,
            isStale,
            'candidate',
            graphRebuildRequest.position,
            graphRebuildRequest
          );
      if (decisionRecord instanceof Promise) decisionRecord = await decisionRecord;
      if (!decisionRecord || isStale()) return;
      rebuildDescriptor = descriptor;
      rebuildDecisionRecord = decisionRecord;

      if (decisionRecord.committedMode === 'unavailable') {
        throw new Error('Playback source is unavailable after audio graph rebuild');
      }
      if (decisionRecord.committedMode === 'rolling') {
        const transport = decisionRecord.rollingTransport;
        const adoptedFrame = transport.positionFrame;
        if (!isStale() && !transport.failed && Number.isSafeInteger(adoptedFrame) &&
            adoptedFrame >= 0 && adoptedFrame <= transport.metadata.totalFrames) {
          const prepared = {
            track: playableTrack,
            playableTrack,
            descriptor,
            decisionRecord,
            rollingTransport: transport,
            targetIndex: graphRebuildRequest.trackIndex
          };
          const candidate = await this.prepareTransitionCandidate(
            prepared,
            ++this.sourceGenerationSequence,
            isStale
          );
          if (!candidate) return;
          candidate.initialFrame = adoptedFrame;
          const transportIntent = graphRebuildRequest.transportIntent;
          if (this.commitPreparedTrackCandidate(
            candidate,
            prepared,
            null,
            isStale,
            transportIntent.isPlaying
          )) {
            if (!transportIntent.isPlaying) {
              this.clearBufferMonitoring();
              this.maintainSilentSource();
              this.updateState({
                currentTrackPosition: transportIntent.isStopped
                  ? 0
                  : adoptedFrame / transport.metadata.sampleRate * (transport.metadata.playbackSpeed ?? 1),
                isPlaying: false,
                isPaused: transportIntent.isPaused,
                isStopped: transportIntent.isStopped,
                isTransitioning: false,
                transitionType: null
              }, 'Audio graph rebuild settled latest rolling transport');
            }
            if (!transportIntent.isStopped) void this.prepareNextTrackBufferWithRepeatMode();
            backendCommitted = true;
            return;
          }
          this.cleanupPreparedTransitionCandidate(candidate);
        } else await this.disposeRollingTransport(transport);
        const fallback = decisionRecord.decision?.fallback;
        if (!fallback || fallback.mode === 'unavailable') {
          throw new Error('Rolling PCM candidate could not be prepared after audio graph rebuild');
        }
        decisionRecord = {
          ...decisionRecord,
          decision: fallback,
          committedMode: fallback.mode,
          rollingTransport: null
        };
        rebuildDecisionRecord = decisionRecord;
      }
      if (decisionRecord.committedMode === 'media') {
        const rebound = await this.rebindAudioElementAfterGraphRebuild(
          playableTrack,
          graphRebuildRequest.position,
          wasPlaying,
          wasPaused,
          wasStopped,
          isStale,
          descriptor,
          true,
          () => graphRebuildRequest.transportIntent
        );
        if (!rebound) {
          if (isStale()) return;
          throw new Error('Media candidate could not be committed after audio graph rebuild');
        }
        if (!isStale()) {
          this.commitPlaybackDecision(decisionRecord);
          backendCommitted = true;
        }
        return;
      }

      rebuildBuffer = reusableFallbackBuffer ?? await this.prepareTrackBuffer(
        playableTrack,
        isStale,
        true,
        descriptor,
        decisionRecord
      );
      const buffer = rebuildBuffer;
      if (isStale() || !buffer) return;
      // Revalidation can replace the track object while decoding waits, so settle its current
      // ReplayGain preference before publishing that identity or preparing its playback source.
      const replayGain = this.readPlaybackReplayGain(playableTrack);
      if (replayGain) this.rememberReplayGain(await replayGain, playableTrack);
      if (isStale()) return;
      const duration = Number.isFinite(buffer.duration) ? buffer.duration : 0;
      const transportIntent = graphRebuildRequest.transportIntent;
      const clampedPosition = transportIntent.isStopped
        ? 0
        : Math.max(0, Math.min(graphRebuildRequest.position, duration));

      this.detachCurrentGraphNodesForRebind();
      this.clearNextTrackBuffer();
      this.commitPlaybackDecision(decisionRecord);
      this.currentBuffer = buffer;
      this.activeSourceGeneration = ++this.sourceGenerationSequence;
      this.updateState({
        currentTrack: playableTrack.presentationTrack ?? playableTrack,
        currentTrackName: this.getDisplayTrackName(playableTrack),
        currentBuffer: buffer,
        nextBuffer: null,
        currentTrackDuration: duration,
        currentTrackPosition: clampedPosition,
        playbackMode: 'bufferSource',
        isTransitioning: false,
        transitionType: null,
        isPlaying: false,
        isPaused: transportIntent.isPaused || transportIntent.isPlaying,
        isStopped: transportIntent.isStopped
      }, 'Audio graph rebuilt and buffer rebound');

      let latestIntent = graphRebuildRequest.transportIntent;
      while (latestIntent.isPlaying) {
        const intentSnapshot = latestIntent;
        const activationSucceeded = await this.playBufferSource();
        if (!isGraphRebuildCurrent()) return;
        latestIntent = graphRebuildRequest.transportIntent;
        if (activationSucceeded && latestIntent.isPlaying) break;
        if (latestIntent === intentSnapshot) {
          throw new Error('Buffer playback activation failed after audio graph rebuild');
        }
      }

      if (!latestIntent.isPlaying) {
        if (this.currentBufferSource) {
          if (latestIntent.isStopped) await this.stopBufferSource();
          else await this.pauseBufferSource();
        } else {
          this.maintainSilentSource();
        }
        this.updateState({
          currentBufferSource: null,
          currentTrackPosition: graphRebuildRequest.position,
          isPlaying: false,
          isPaused: latestIntent.isPaused,
          isStopped: latestIntent.isStopped,
          isTransitioning: false,
          transitionType: null
        }, 'Audio graph rebuild settled latest buffer transport');
      }

      latestIntent = graphRebuildRequest.transportIntent;
      if (!latestIntent.isStopped) {
        this.prepareNextTrackBufferWithRepeatMode();
      }
      backendCommitted = true;
    } catch (error) {
      if (!isGraphRebuildCurrent()) return;
      if (error?.localPlaybackSourceFailure) {
        settleGraphRebindFailure();
        this.reportPlaybackSourceFailure(error);
        return;
      }
      const playableTrack = rebuildTrack;
      const descriptor = rebuildDescriptor ?? this.createPlaybackSourceDescriptor(playableTrack);
      const decisionRecord = rebuildDecisionRecord ??
        this.createPlaybackDecisionRecord(playableTrack, descriptor, choosePlaybackMode(descriptor));
      if (decisionRecord.committedMode === 'media' ||
          !decisionRecord.decision.allowMediaFallback || decisionRecord.mediaFallbackLocked === true) {
        console.error('[AudioContextManager] Audio graph rebind failed:', error);
        settleGraphRebindFailure();
        return;
      }
      console.warn('[AudioContextManager] Buffer rebind after audio graph rebuild failed, falling back to audio element:', error);
      try {
        const fallbackRecord = decisionRecord;
        fallbackRecord.committedMode = 'media';
        fallbackRecord.mediaFallbackLocked = true;
        const rebound = await this.rebindAudioElementAfterGraphRebuild(
          playableTrack,
          graphRebuildRequest.position,
          wasPlaying,
          wasPaused,
          wasStopped,
          () => !isGraphRebuildCurrent(),
          descriptor,
          true,
          () => graphRebuildRequest.transportIntent
        );
        if (!rebound) {
          if (!isGraphRebuildCurrent()) return;
          throw new Error('Fallback media candidate could not be committed after audio graph rebuild');
        }
        if (isGraphRebuildCurrent()) {
          this.commitPlaybackDecision(fallbackRecord);
          backendCommitted = true;
        }
      } catch (fallbackError) {
        if (!isGraphRebuildCurrent()) return;
        console.error('[AudioContextManager] Audio element rebind after graph rebuild failed:', fallbackError);
        settleGraphRebindFailure();
      }
    } finally {
      this.releasePartialDecodeBufferReservation(rebuildBuffer, this.currentBuffer);
      const shouldConverge = backendCommitted && isGraphRebuildCurrent();
      if (this.activeGraphRebuildRequest === graphRebuildRequest) {
        this.activeGraphRebuildRequest = null;
      }
      if (shouldConverge) this.convergePlaybackSpeedBackend();
    }
  }

  /**
   * Fallback path for tracks that cannot be decoded into an AudioBuffer.
   */
  async rebindAudioElementAfterGraphRebuild(
    track,
    position,
    wasPlaying,
    wasPaused,
    wasStopped,
    isStale = null,
    descriptor = null,
    alreadyResolved = false,
    getTransportIntent = null
  ) {
    if (isStale?.()) return false;
    const playableTrack = alreadyResolved ? track : await this.resolveTrackProvider(track);
    if (isStale?.() || !playableTrack) return false;
    const playbackDescriptor = descriptor ?? this.createPlaybackSourceDescriptor(playableTrack);
    const sourceGeneration = ++this.sourceGenerationSequence;
    const prepared = { playableTrack, descriptor: playbackDescriptor, decisionRecord: { committedMode: 'media' } };
    let candidate = null;
    let preflight = null;
    let mediaStart = null;
    try {
      candidate = await this.prepareTransitionCandidate(
        prepared,
        sourceGeneration,
        () => isStale?.() === true
      );
      if (!candidate || isStale?.()) return false;

      const duration = Number.isFinite(candidate.element.duration) ? candidate.element.duration : 0;
      const applyTransportIntent = () => {
        const transportIntent = getTransportIntent?.() ?? {
          isPlaying: wasPlaying,
          isPaused: wasPaused,
          isStopped: wasStopped,
          position
        };
        const logicalPosition = transportIntent.isStopped
          ? 0
          : clampLogicalTime(candidate.region, transportIntent.position);
        const mediaPosition = logicalTimeToMediaTime(candidate.region, logicalPosition);
        candidate.element.currentTime = duration > 0
          ? Math.max(0, Math.min(mediaPosition, duration))
          : Math.max(0, mediaPosition);
        if (!transportIntent.isPlaying && candidate.element.paused === false) {
          candidate.element.pause();
        }
        return { logicalPosition, transportIntent };
      };

      let commitIntent = applyTransportIntent();
      if (commitIntent.transportIntent.isPlaying) {
        mediaStart = this.startMediaElementPlayback(candidate.element, {
          isCurrent: () => isStale?.() !== true,
          forcePauseOnLateResolution: true
        });
        await mediaStart.finished;
      }
      if (isStale?.() || candidate.element.error || candidate.mediaObservation?.failure || mediaStart?.failed) {
        return false;
      }
      commitIntent = applyTransportIntent();

      preflight = this.prepareMutedCandidateCommit(candidate, true);
      if (!preflight) return false;
      if (isStale?.()) {
        this.rollbackPlayerSourceOwnership(preflight.ownership);
        preflight = null;
        return false;
      }
      commitIntent = applyTransportIntent();

      const statePatch = {
        currentTrack: playableTrack.presentationTrack ?? playableTrack,
        currentTrackName: this.getDisplayTrackName(playableTrack),
        artworkUrl: '',
        currentBuffer: null,
        nextBuffer: null,
        currentTrackDuration: candidate.region?.durationSec ?? duration,
        currentTrackPosition: commitIntent.logicalPosition,
        playbackMode: 'audioElement',
        isTransitioning: false,
        transitionType: null,
        isPlaying: commitIntent.transportIntent.isPlaying,
        isPaused: commitIntent.transportIntent.isPaused,
        isStopped: commitIntent.transportIntent.isStopped
      };

      this.teardownCommittedBackendForTransition(candidate);
      this.setPrivatePipelineSourceMuted(candidate.source, false);
      this.commitPlayerSourceOwnership(preflight.managedSource, preflight.ownership);
      this.currentBuffer = null;
      this.clearNextTrackBuffer();
      this.activeSourceGeneration = sourceGeneration;
      this.audioPlayer.audioElement = candidate.element;
      this.mediaSource = candidate.source;
      this.mediaSourceGeneration++;
      this.currentObjectURL = candidate.objectURL;
      this.setupEventHandlers();
      this.applyPlaybackSpeedToElement(candidate.element);
      this.setValidatedActiveRegion(playableTrack, sourceGeneration);
      this.setupMediaSessionHandlers();
      this.updateState(statePatch, 'Audio graph rebuilt and audio element rebound');

      candidate.committed = true;
      this.loadMetadata(playableTrack, null, this.getCurrentState()?.currentTrackIndex);
      if (this.activeRegion) {
        this.prepareRegionTransportPlan(this.activeRegion);
      }
      this.armRegionBoundaryTimer();
      return true;
    } finally {
      if (preflight && !candidate?.committed) {
        this.rollbackPlayerSourceOwnership(preflight.ownership);
      }
      mediaStart?.dispose();
      candidate?.mediaObservation?.dispose();
      if (candidate && !candidate.committed) this.cleanupPreparedTransitionCandidate(candidate);
    }
  }
  
  // ===== STATE MANAGEMENT =====
  
  /**
   * Get current state from StateManager (single source of truth)
   */
  getCurrentState() {
    return this.audioPlayer.stateManager?.getStateSnapshot() || null;
  }
  
  /**
   * Update StateManager state (single source of truth)
   */
  updateState(updates, logMessage = null) {
    if (updates?.isPlaying === true) updates = { ...updates, playbackErrorTrack: null };
    if (!this.audioPlayer.stateManager) {
      return;
    }
    if (updates &&
      Object.prototype.hasOwnProperty.call(updates, 'artworkUrl') &&
      this.currentArtworkURL &&
      updates.artworkUrl !== this.currentArtworkURL) {
      this.clearArtworkURL();
    }
    if (updates?.currentTrack && Object.hasOwn(updates, 'currentTrackDuration')) {
      this.audioPlayer.playbackManager?.notePlaybackSessionMediaTrack?.(updates.currentTrack);
    }
    this.audioPlayer.stateManager.updateState(updates, logMessage);
  }

  isGaplessPlaybackEnabled() {
    return normalizeGaplessPlayback({ gaplessPlayback: this.audioPlayer?.gaplessPlayback }) &&
      (this.getCurrentState()?.playbackSpeed ?? 1) === 1;
  }

  canUseIOSDirectFileAtCurrentSpeed(iosRemoteFile) {
    return iosRemoteFile || (this.getCurrentState()?.playbackSpeed ?? 1) === 1;
  }

  applyPlaybackSpeedToElement(element) {
    if (!element) return;
    const state = this.getCurrentState();
    const speed = state?.playbackSpeed ?? 1;
    const preservePitch = state?.preservePitch ?? true;
    element.defaultPlaybackRate = speed;
    element.playbackRate = speed;
    // WebKit may only honor the prefixed property.
    element.preservesPitch = preservePitch;
    element.webkitPreservesPitch = preservePitch;
  }

  applyPlaybackSpeed() {
    if (this.getCurrentState()?.playbackMode === 'midi') {
      this.setMidiPlaybackSpeed();
      return;
    }
    this.applyPlaybackSpeedToElement(this.audioPlayer.audioElement);
    void this.clearNextTrackBuffer();
    this.convergePlaybackSpeedBackend();
  }

  get requiresNormalSpeed() {
    return this.getCurrentState()?.playbackMode === 'rollingPcm' && this.currentPlaybackDecision?.iosRemoteFile === true &&
      !this.currentPlaybackDecision.sourceSnapshot?.dsd;
  }

  convergePlaybackSpeedBackend() {
    const state = this.getCurrentState();
    const dsdMetadata = this.currentPlaybackDecision?.sourceSnapshot?.dsd ? this.rollingTransport?.metadata : null;
    const speedMatches = dsdMetadata
      ? dsdMetadata.playbackSpeed === (state?.playbackSpeed ?? 1) &&
        dsdMetadata.preservePitch === (state?.preservePitch ?? true)
      : (state?.playbackSpeed ?? 1) === 1;
    if (speedMatches ||
        !['bufferSource', 'rollingPcm'].includes(state?.playbackMode) ||
        !state.currentTrack || state.isTransitioning ||
        this.activeGraphRebuildRequest || this.rollingSeekInFlight) return;
    if (this.requiresNormalSpeed) {
      // The remote gateway requires native file playback, which runs PCM at its original speed.
      this.audioPlayer.playbackManager.setPlaybackSpeed(1);
      return;
    }
    void this.rebindCurrentPlayback({ stopCurrentFirst: true });
  }

  async applyGaplessPlaybackPreference(enabled) {
    const operationToken = ++this.gaplessPreferenceOperationToken;
    this.audioPlayer.gaplessPlayback = enabled !== false;
    // Invalidate the next generation before any asynchronous cleanup so an
    // already prepared source can never become current after OFF is applied.
    const cleanup = this.clearNextTrackBuffer();
    await cleanup;
    if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
    const state = this.getCurrentState();
    if (operationToken === this.gaplessPreferenceOperationToken &&
        this.isGaplessPlaybackEnabled() && state?.isPlaying && !state?.isTransitioning) {
      void this.prepareNextTrackBufferWithRepeatMode();
    }
    return true;
  }

  getPlaylist() {
    return this.audioPlayer.playbackManager?.playlist || [];
  }

  normalizePlaylistIndex(index) {
    const playlist = this.getPlaylist();
    if (Number.isInteger(index) && index >= 0 && index < playlist.length) {
      return index;
    }
    return -1;
  }

  getPlaylistIdentityIndex(track) {
    const playbackManager = this.audioPlayer.playbackManager;
    if (typeof playbackManager?.getTrackIndex === 'function') {
      return playbackManager.getTrackIndex(track, true);
    }
    const playlist = this.getPlaylist();
    return typeof playlist.findIndex === 'function'
      ? playlist.findIndex(playlistTrack => playlistTrack === track)
      : -1;
  }

  getPlaylistTrackAt(index) {
    const normalizedIndex = this.normalizePlaylistIndex(index);
    if (normalizedIndex < 0) return null;
    return this.audioPlayer.playbackManager?.getTrack?.(normalizedIndex) ??
      this.getPlaylist()[normalizedIndex] ??
      null;
  }

  playbackEntriesMatch(left, right, targetIndex = null) {
    if (!left || !right) return false;

    const normalizedTargetIndex = this.normalizePlaylistIndex(targetIndex);
    const targetTrack = this.getPlaylistTrackAt(targetIndex);
    if (targetTrack) {
      const leftIndex = this.getPlaylistIdentityIndex(left);
      const rightIndex = this.getPlaylistIdentityIndex(right);
      if (leftIndex >= 0 && leftIndex !== normalizedTargetIndex) return false;
      if (rightIndex >= 0 && rightIndex !== normalizedTargetIndex) return false;
      if (left === right && leftIndex < 0 && rightIndex < 0) return true;
      return (left === targetTrack || samePlaybackEntry(left, targetTrack)) &&
        (right === targetTrack || samePlaybackEntry(right, targetTrack));
    }

    if (left === right) return true;

    const leftIndex = this.getPlaylistIdentityIndex(left);
    const rightIndex = this.getPlaylistIdentityIndex(right);
    if (leftIndex >= 0 && rightIndex >= 0) {
      return leftIndex === rightIndex;
    }

    return samePlaybackEntry(left, right);
  }

  beginLoadRequest(track, targetIndex = null) {
    this.supersedeRollingSeekCandidate();
    void this.disposeRollingPreparationsForOwner(this.activeGraphRebuildRequest);
    this.activeGraphRebuildRequest = null;
    this.graphRebuildGeneration += 1;
    this.cancelPendingMediaCandidateReadiness();
    void this.disposeRollingPreparationsForOwner(this.activeLoadRequest);
    const request = {
      token: ++this.loadRequestToken,
      track,
      targetIndex: this.normalizePlaylistIndex(targetIndex),
      sourceGeneration: ++this.sourceGenerationSequence
    };
    this.activeLoadRequest = request;
    this.clearNextTrackBuffer();
    return request;
  }

  cancelPendingMediaCandidateReadiness() {
    for (const cancel of [...this.pendingMediaCandidateReadiness]) cancel();
  }

  isActiveLoadRequest(request) {
    return !!request &&
      this.activeLoadRequest?.token === request.token &&
      this.activeLoadRequest?.sourceGeneration === request.sourceGeneration &&
      this.playbackEntriesMatch(this.activeLoadRequest.track, request.track, request.targetIndex);
  }

  beginTransitionRequest(track, targetIndex = null) {
    this.supersedeRollingSeekCandidate();
    void this.disposeRollingPreparationsForOwner(this.activeGraphRebuildRequest);
    this.activeGraphRebuildRequest = null;
    this.graphRebuildGeneration += 1;
    this.cancelPendingMediaCandidateReadiness();
    this.clearRegionBoundaryTimer();
    this.cancelScheduledBufferTransition();
    void this.disposeRollingPreparationsForOwner(this.activeTransitionRequest);
    const request = {
      token: ++this.transitionRequestToken,
      track,
      targetIndex: this.normalizePlaylistIndex(targetIndex),
      sourceGeneration: ++this.sourceGenerationSequence
    };
    this.activeTransitionRequest = request;
    return request;
  }

  invalidateAutomaticMoveForManualCommand() {
    if (this.activeRegion) {
      this.cancelRegionGain();
      this.activeRegion.transportPlan = null;
      this.activeRegion.transportPlanPromise = null;
      this.activeRegion.transportPlanPending = false;
    }
    void this.disposeRollingPreparationsForOwner(this.activeLoadRequest);
    this.loadRequestToken++;
    this.activeLoadRequest = null;
    this.clearNextTrackBuffer();
    this.invalidatePendingTransitionRequests();
  }

  isActiveTransitionRequest(request) {
    return !!request &&
      this.activeTransitionRequest?.token === request.token &&
      this.activeTransitionRequest?.sourceGeneration === request.sourceGeneration &&
      this.playbackEntriesMatch(this.activeTransitionRequest.track, request.track, request.targetIndex);
  }

  invalidatePendingTransitionRequests() {
    void this.disposeRollingPreparationsForOwner(this.activeTransitionRequest);
    this.transitionRequestToken++;
    this.activeTransitionRequest = null;
  }

  isGraphRebuildRequestOwnerCurrent(request) {
    if (!request || this.activeGraphRebuildRequest !== request ||
        request.generation !== this.graphRebuildGeneration) {
      return false;
    }
    const state = this.getCurrentState();
    return (state?.transportCommandGeneration ?? 0) === request.transportCommandGeneration;
  }

  getCurrentGraphRebuildRequest() {
    const request = this.activeGraphRebuildRequest;
    if (!this.isGraphRebuildRequestOwnerCurrent(request)) return null;
    const state = this.getCurrentState();
    if (Number.isInteger(request.trackIndex) && state?.currentTrackIndex !== request.trackIndex) {
      return null;
    }
    return !state?.currentTrack || samePlaybackEntry(state.currentTrack, request.track)
      ? request
      : null;
  }

  hasActiveGraphRebuildRequest() {
    return this.getCurrentGraphRebuildRequest() !== null;
  }

  setGraphRebuildTransportIntent(command) {
    const request = this.getCurrentGraphRebuildRequest();
    if (!request) return null;
    if (command === 'stop') {
      request.position = 0;
      request.midiCheckpoint = null;
    }
    request.transportIntent = {
      isPlaying: command === 'play',
      isPaused: command === 'pause',
      isStopped: command === 'stop',
      command,
      position: request.position
    };
    return request;
  }

  invalidateGraphRebuild(transportIntent = null) {
    if (transportIntent && this.setGraphRebuildTransportIntent(transportIntent)) return true;
    void this.disposeRollingPreparationsForOwner(this.activeGraphRebuildRequest);
    this.activeGraphRebuildRequest = null;
    this.graphRebuildGeneration += 1;
    return false;
  }

  invalidatePendingPlaybackOperations(transportIntent = null) {
    this.cancelPendingHarmonyMediaSeek();
    const preserveGraphRebuild = this.invalidateGraphRebuild(transportIntent);
    this.clearRegionBoundaryTimer();
    this.stopRequestToken++;
    this.supersedeRollingSeekCandidate();
    this.loadRequestToken++;
    void this.disposeRollingPreparationsForOwner(this.activeLoadRequest);
    this.activeLoadRequest = null;
    this.metadataRequestToken++;
    this.activeMetadataRequest = null;
    if (!preserveGraphRebuild) this.cancelPendingMediaCandidateReadiness();
    this.invalidatePendingTransitionRequests();
    this.clearNextTrackBuffer();
  }

  invalidatePendingPlaybackOperationsForStop() {
    this.invalidatePendingPlaybackOperations('stop');
  }

  invalidatePendingPlaybackOperationsForPause() {
    const preserveGraphRebuild = this.invalidateGraphRebuild('pause');
    this.clearRegionBoundaryTimer();
    this.stopRequestToken++;
    this.supersedeRollingSeekCandidate();
    this.loadRequestToken++;
    void this.disposeRollingPreparationsForOwner(this.activeLoadRequest);
    this.activeLoadRequest = null;
    this.metadataRequestToken++;
    this.activeMetadataRequest = null;
    if (!preserveGraphRebuild) this.cancelPendingMediaCandidateReadiness();
    this.invalidatePendingTransitionRequests();
    this.cancelScheduledBufferTransition();
  }

  invalidatePendingPlaybackOperationsForDisconnect() {
    this.invalidatePendingPlaybackOperations();
  }

  beginMetadataRequest(track, loadRequest = null, targetIndex = null) {
    const request = {
      token: ++this.metadataRequestToken,
      track,
      loadRequest,
      targetIndex: this.normalizePlaylistIndex(targetIndex)
    };
    this.activeMetadataRequest = request;
    return request;
  }

  isActiveMetadataRequest(request) {
    if (!request ||
      this.activeMetadataRequest?.token !== request.token ||
      !samePlaybackEntry(this.activeMetadataRequest.track, request.track)) {
      return false;
    }
    if (request.loadRequest && !this.isActiveLoadRequest(request.loadRequest)) {
      return false;
    }
    return this.isCurrentTrackRequestTrack(request.track, request.targetIndex);
  }

  isMetadataRequestCurrent(request, fallbackIndex = null) {
    if (request) return this.isActiveMetadataRequest(request);
    return fallbackIndex === this.audioPlayer.stateManager?.getCurrentTrackIndex?.();
  }

  isCurrentTrackRequestTrack(track, targetIndex = null) {
    const stateTrack = this.getCurrentState()?.currentTrack;
    if (stateTrack) {
      if (stateTrack === track || samePlaybackEntry(stateTrack, track)) return true;

      const stateIndex = this.getPlaylistIdentityIndex(stateTrack);
      const trackIndex = this.getPlaylistIdentityIndex(track);
      if (stateIndex >= 0 && trackIndex >= 0) {
        return stateIndex === trackIndex;
      }
      return false;
    }

    const normalizedTargetIndex = this.normalizePlaylistIndex(targetIndex);
    const currentIndex = this.audioPlayer.stateManager?.getCurrentTrackIndex?.();
    if (normalizedTargetIndex >= 0 && currentIndex !== normalizedTargetIndex) return false;
    if (Number.isInteger(currentIndex) && currentIndex >= 0) {
      const playlistTrack = this.audioPlayer.playbackManager?.getTrack?.(currentIndex) ||
        this.audioPlayer.playbackManager?.playlist?.[currentIndex];
      if (playlistTrack) {
        return this.playbackEntriesMatch(playlistTrack, track, normalizedTargetIndex);
      }
    }

    return true;
  }

  beginNextBufferRequest(track, targetIndex = null) {
    this.clearNextTrackBuffer();
    const request = {
      token: ++this.nextBufferRequestToken,
      track,
      targetIndex: this.normalizePlaylistIndex(targetIndex)
    };
    this.activeNextBufferRequest = request;
    this.nextBuffer = null;
    return request;
  }

  isActiveNextBufferRequest(request) {
    return !!request &&
      this.activeNextBufferRequest?.token === request.token &&
      this.playbackEntriesMatch(this.activeNextBufferRequest.track, request.track, request.targetIndex);
  }

  isExpectedNextBufferRequest(request) {
    return this.isActiveNextBufferRequest(request) &&
      this.playbackEntriesMatch(this.getNextTrack(), request.track, request.targetIndex);
  }

  consumeNextBufferForTrack(track, targetIndex = null) {
    return this.consumePreparedNextForTrack(track, targetIndex)?.buffer ?? null;
  }

  consumePreparedNextForTrack(track, targetIndex = null) {
    const entry = this.nextBuffer;
    if (!entry ||
      entry.requestToken !== this.nextBufferRequestToken ||
      !this.playbackEntriesMatch(entry.track, track, targetIndex)) {
      return null;
    }

    this.cancelScheduledBufferTransition();
    this.nextBuffer = null;
    return entry;
  }

  getTrackIndexForPlaybackEntry(track, targetIndex = null, fallbackIndex = 0) {
    const normalizedTargetIndex = this.normalizePlaylistIndex(targetIndex);
    if (normalizedTargetIndex >= 0) return normalizedTargetIndex;

    const identityIndex = this.getPlaylistIdentityIndex(track);
    if (identityIndex >= 0) return identityIndex;

    const stateIndex = this.audioPlayer.stateManager?.getCurrentTrackIndex?.();
    const normalizedStateIndex = this.normalizePlaylistIndex(stateIndex);
    if (normalizedStateIndex >= 0) {
      const stateTrack = this.getPlaylistTrackAt(normalizedStateIndex);
      if (!stateTrack || this.playbackEntriesMatch(stateTrack, track, normalizedStateIndex)) {
        return normalizedStateIndex;
      }
    }

    const playbackManager = this.audioPlayer.playbackManager;
    const playlist = this.getPlaylist();
    const playlistIndex = typeof playbackManager?.getTrackIndex === 'function'
      ? playbackManager.getTrackIndex(track)
      : typeof playlist.findIndex === 'function'
        ? playlist.findIndex(playlistTrack => samePlaybackEntry(playlistTrack, track))
        : -1;
    if (playlistIndex >= 0) return playlistIndex;

    return fallbackIndex;
  }
  
  // ===== AUDIO ELEMENT MANAGEMENT =====

  setAudioElementSource(audioElement, source) {
    this.cancelPendingHarmonyMediaSeek(audioElement);
    if (isLoopbackOpenHomeMediaGatewayUrl(source) || isPwaNetworkMediaUrl(source)) {
      audioElement.crossOrigin = 'anonymous';
      this.openHomeCorsElements.add(audioElement);
    } else if (this.openHomeCorsElements.has(audioElement)) {
      if (typeof audioElement.removeAttribute === 'function') {
        audioElement.removeAttribute('crossorigin');
      } else {
        audioElement.crossOrigin = null;
      }
      this.openHomeCorsElements.delete(audioElement);
    }
    audioElement.src = source;
  }
  
  /**
   * Set up audio element for a track (metadata and fallback only)
   */
  setupAudioElement(track, targetIndex = null, sourceGeneration = null, descriptor = null) {
    const currentIndex = this.getTrackIndexForPlaybackEntry(track, targetIndex);
    const nextSourceGeneration = Number.isSafeInteger(sourceGeneration)
      ? sourceGeneration
      : ++this.sourceGenerationSequence;
    const hasRegion = hasPlaybackRegionDescriptor(track);
    if (hasRegion) getPlaybackRegion(track);
    
    if (!this.audioPlayer.audioElement) {
      this.audioPlayer.audioElement = this.createPlaybackMediaElement(track);
      this.setupEventHandlers();
    }
    
    const mediaSource = descriptor?.mediaSource ?? track.mediaSource ?? track.file ?? track.path ?? null;
    if (isBlobObject(mediaSource)) {
      this.revokeCurrentObjectURL();
      this.currentObjectURL = URL.createObjectURL(mediaSource);
      this.setAudioElementSource(this.audioPlayer.audioElement, this.currentObjectURL);
    } else if (typeof mediaSource === 'string' && mediaSource.length > 0) {
      this.revokeCurrentObjectURL();
      const formattedSource = this.getMediaElementSourceUrl(mediaSource);
      if (!formattedSource) return false;
      this.setAudioElementSource(this.audioPlayer.audioElement, formattedSource);
    } else {
      return false;
    }

    this.setVideoPresentationSource(this.audioPlayer.audioElement.tagName === 'VIDEO'
      ? (isBlobObject(mediaSource) ? mediaSource : this.getMediaElementSourceUrl(mediaSource))
      : null);

    this.activeSourceGeneration = nextSourceGeneration;
    if (hasRegion) {
      this.beginActiveRegion(track, nextSourceGeneration);
    } else {
      this.clearActiveRegion();
    }
    this.audioPlayer.audioElement.load();
    if (!this.connectToAudioContext()) return false;
    this.setupMediaSessionHandlers();
    
    this.updateState({
      currentTrack: track.presentationTrack ?? track,
      currentTrackName: this.getDisplayTrackName(track),
      artworkUrl: '',
      currentTrackIndex: currentIndex,
      currentTrackDuration: this.getActivePlaybackRegion()?.durationSec ?? 0,
      currentTrackPosition: 0,
      playbackMode: 'audioElement'
    }, 'Track loaded and audio element setup completed');

    if (hasRegion && this.audioPlayer.audioElement.readyState >= 1) {
      this.handleRegionLoadedMetadata(this.audioPlayer.audioElement);
    }
    
    this.loadMetadata(track, null, currentIndex);
    return true;
  }

  getMediaElementSourceUrl(source) {
    if (this.shouldUseElectronFileRead(source)) return electronFilePathToMediaUrl(source);
    return source;
  }

  getDirectElectronMediaSource(track) {
    const source = track?.mediaSource ?? track?.path ?? null;
    return typeof source === 'string' ? this.getMediaElementSourceUrl(source) : null;
  }

  revokeCurrentObjectURL() {
    if (!this.currentObjectURL) return;
    const url = this.currentObjectURL;
    this.currentObjectURL = null;
    URL.revokeObjectURL(url);
  }
  
  /**
   * Set up event handlers for the audio element
   */
  setupEventHandlers() {
    const audioElement = this.audioPlayer.audioElement;
    if (!audioElement) return;

    const isCurrentAudioElementEvent = (event) => {
      const eventTarget = event?.target;
      return this.audioPlayer.audioElement === audioElement &&
        (!eventTarget || eventTarget === audioElement);
    };

    this.eventHandlers.ended = (event) => {
      if (!isCurrentAudioElementEvent(event)) return;
      if (this.pendingMediaActivation?.element === audioElement) {
        this.pendingMediaActivation.invalid = true;
        return;
      }
      const state = this.getCurrentState();
      if (!state?.isStopped) {
        const regionEndTime = getRegionEndTime(this.getActivePlaybackRegion());
        if (regionEndTime !== null && audioElement.currentTime >= regionEndTime) {
          void this.commitRegionBoundary(
            this.activeRegion.sourceGeneration,
            this.regionBoundaryArmToken
          );
          return;
        }
        if (this.handlePrematureRegionEnded()) return;
        this.handleTrackEnded();
      }
    };
    
    this.eventHandlers.timeupdate = (event) => {
      if (!isCurrentAudioElementEvent(event)) return;
      if (this.pendingMediaActivation?.element === audioElement) return;
      const state = this.getCurrentState();
      if (state?.playbackMode === 'audioElement') {
        if (this.activeRegion && !this.activeRegion.boundaryCommitted) {
          void this.commitRegionBoundary(
            this.activeRegion.sourceGeneration,
            this.regionBoundaryArmToken
          );
        }
        this.updateState({
          currentTrackPosition: mediaTimeToLogicalTime(
            this.getActivePlaybackRegion(),
            audioElement.currentTime
          )
        });
      }
    };
    
    this.eventHandlers.error = (e) => {
      if (!isCurrentAudioElementEvent(e)) return;
      this.cancelPendingHarmonyMediaSeek(audioElement);
      recordMediaError(audioElement, 'current');
      if (this.pendingMediaActivation?.element === audioElement) {
        this.pendingMediaActivation.invalid = true;
        return;
      }
      if (this.pendingRegionMetadata?.activeRegion === this.activeRegion) {
        this.settlePendingRegionMetadata(false);
      }
      const mediaError = e.target.error;
      if (mediaError) this.updateState({ playbackErrorTrack:
        this.currentPlaybackDecision?.playableTrack?.presentationTrack ??
        this.currentPlaybackDecision?.playableTrack ?? this.getCurrentState()?.currentTrack
      }, 'Current media playback failed');
      if (mediaError && mediaError.code !== MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
        console.warn('[AudioContextManager] Audio element reported a playback error:', mediaError);
        window.uiManager?.setError?.('error.audioPlaybackFailed', true);
      }
    };
    
    this.eventHandlers.loadedmetadata = (event) => {
      if (!isCurrentAudioElementEvent(event)) return;
      if (this.pendingMediaActivation?.element === audioElement) return;
      this.audioPlayer.ui?.updateVideoPresentation?.();
      if (this.handleRegionLoadedMetadata(audioElement)) {
        this.updateTrackNameFromMetadata();
        return;
      }
      this.updateState({
        currentTrackDuration: audioElement.duration || 0
      }, 'Metadata loaded');
      this.armRegionBoundaryTimer();
      this.updateTrackNameFromMetadata();
    };

    this.eventHandlers.ratechange = (event) => {
      if (!isCurrentAudioElementEvent(event)) return;
      this.armRegionBoundaryTimer();
    };

    this.eventHandlers.waiting = (event) => {
      if (!isCurrentAudioElementEvent(event)) return;
      this.waitingAudioElement = audioElement;
      if (this.getCurrentState()?.playbackMode !== 'audioElement') return;
      this.clearRegionBoundaryTimer();
      this.cancelFiniteStreamEnd();
    };

    this.eventHandlers.playing = (event) => {
      if (!isCurrentAudioElementEvent(event)) return;
      this.waitingAudioElement = null;
      if (this.pendingMediaActivation?.element === audioElement) return;
      this.armRegionBoundaryTimer();
    };
    
    audioElement.addEventListener('ended', this.eventHandlers.ended);
    audioElement.addEventListener('timeupdate', this.eventHandlers.timeupdate);
    audioElement.addEventListener('error', this.eventHandlers.error);
    audioElement.addEventListener('loadedmetadata', this.eventHandlers.loadedmetadata);
    audioElement.addEventListener('ratechange', this.eventHandlers.ratechange);
    audioElement.addEventListener('waiting', this.eventHandlers.waiting);
    audioElement.addEventListener('playing', this.eventHandlers.playing);
  }
  
  /**
   * Connect the audio element to the Web Audio API context
   */
  connectToAudioContext() {
    try {
      if (this.mediaSource) {
        this.releasePipelineSource(this.mediaSource);
        this.mediaSource = null;
      }
      
      try {
        this.mediaSource = this.audioPlayer.audioContext.createMediaElementSource(this.audioPlayer.audioElement);
      } catch (error) {
        if (error.name === 'InvalidStateError' && error.message.includes('already connected')) {
          const oldAudioElement = this.audioPlayer.audioElement;
          const oldSrc = oldAudioElement.src;
          const wasPlaying = !oldAudioElement.paused;

          this.detachAudioElement(oldAudioElement, { clearSource: true });
          
          this.audioPlayer.audioElement = this.createPlaybackMediaElement(this.getCurrentState()?.currentTrack);
          this.setupEventHandlers();
          
          if (oldSrc) {
            this.setAudioElementSource(this.audioPlayer.audioElement, oldSrc);
          }
          
          this.mediaSource = this.audioPlayer.audioContext.createMediaElementSource(this.audioPlayer.audioElement);
          
          if (wasPlaying) {
            this.applyPlaybackSpeedToElement(this.audioPlayer.audioElement);
            this.audioPlayer.audioElement.play().catch(() => {});
          }
        } else {
          throw error;
        }
      }
      
      if (!this.connectMediaSource(this.mediaSource)) {
        this.releasePipelineSource(this.mediaSource);
        this.mediaSource = null;
        throw new Error('pipeline-source-connect-failed');
      }
      this.mediaSourceGeneration++;
      return true;
      
    } catch (error) {
      console.error('Error connecting audio element to context:', error);
      return false;
    }
  }
  
  // ===== PLAYBACK CONTROL =====
  
  /**
   * Play current track
   */
  async play(forcePlay = false, userInitiated = true, isCurrent = null) {
    if (userInitiated) this.midiNaturalTail = false;
    if (isCurrent?.() === false) return false;
    if (this.pendingPause) {
      const stopToken = this.stopRequestToken;
      const pauseToken = this.pauseRequestToken;
      await this.pendingPause;
      if (this.stopRequestToken !== stopToken || this.pauseRequestToken !== pauseToken || isCurrent?.() === false) return false;
    }
    const graphRebuildRequest = this.setGraphRebuildTransportIntent('play');
    if (graphRebuildRequest) {
      this.updateState({
        currentTrackPosition: graphRebuildRequest.position,
        isPlaying: false,
        isPaused: true,
        isStopped: false,
        isTransitioning: false,
        transitionType: null
      }, 'Playback queued during audio graph rebuild');
      return true;
    }

    const state = this.getCurrentState();
    if (state?.isTransitioning && !forcePlay) {
      return false;
    }

    if (state?.playbackMode === 'rollingPcm' && !this.rollingTransport && state.currentTrack) {
      const loaded = await this.loadTrack(state.currentTrack, state.currentTrackIndex);
      if (!loaded || isCurrent?.() === false) return false;
      return this.play(forcePlay, userInitiated, isCurrent);
    }

    const stopToken = this.stopRequestToken;
    if (!await this.resumePlaybackAudioContext(userInitiated)) return false;
    if (this.audioPlayer.stateRestored) await this.audioPlayer.stateRestored;
    if (this.stopRequestToken !== stopToken || isCurrent?.() === false) {
      return false;
    }
    
    const currentState = this.getCurrentState();
    return this.dispatchPlaybackBackend('play', stopToken, isCurrent);
  }

  async playRollingPcm(stopToken = this.stopRequestToken, isCurrent = null) {
    const transport = this.rollingTransport;
    if (!transport?.prepared || transport.failed || transport.disposed) return false;
    const fadeIn = this.getCurrentState()?.isPaused === true;
    const sourceGeneration = this.activeSourceGeneration || ++this.sourceGenerationSequence;
    if (this.activeSourceGeneration === 0) this.activeSourceGeneration = sourceGeneration;
    let stage = null;
    try {
      if (transport.nativeNeedsSeek && !await transport.seek(transport.positionFrame, { resume: false })) return false;
      stage = await this.stagePlaybackActivation(
        'rolling-pcm',
        sourceGeneration,
        transport.currentTime
      );
      if (isCurrent?.() === false || this.stopRequestToken !== stopToken || this.rollingTransport !== transport ||
          this.activeSourceGeneration !== sourceGeneration ||
          !this.ensurePipelineSourceConnected(transport.sourceNode)) return false;
      if (fadeIn && !this.connectPrivatePipelineSource(transport.sourceNode, {
        replaceDirectRoute: true
      })) return false;
      const commit = () => {
        // The anchor frame is read only here, after staging: a seek adopted
        // meanwhile has already moved the transport position, and a seek still
        // in flight re-anchors playback itself once it is adopted.
        const frame = transport.positionFrame;
        if (transport.nativeFile) this.applyNativeFileGain(transport);
        if (!this.setPrivatePipelineSourceMuted(transport.sourceNode, false, fadeIn) ||
            !transport.activate({ when: this.audioPlayer.audioContext.currentTime, frame, fadeIn })) {
          throw new Error('rolling-playback-activation-failed');
        }
        if (!this.getUseInputWithPlayer()) {
          this.setManagedSourceNode(this.getPipelineSourceNode(transport.sourceNode));
        }
        this.updateState({
          isPlaying: true,
          isPaused: false,
          isStopped: false,
          currentTrackPosition: frame / transport.metadata.sampleRate * (transport.metadata.playbackSpeed ?? 1)
        }, 'Rolling PCM playback started');
        this.setupBufferMonitoring();
        return true;
      };
      if (stage) {
        const result = await this.audioManager.activateStagedAudioCandidate(stage, {
          acquire: () => transport,
          isCandidateCurrent: value => isCurrent?.() !== false && value === transport &&
            this.rollingTransport === transport && this.stopRequestToken === stopToken &&
            transport.prepared === true && !transport.failed && !transport.disposed &&
            this.isPipelineSourceConnected(transport.sourceNode),
          commit
        });
        const activated = result.activated === true;
        if (activated) this.rearmPreparedAutomaticMove();
        return activated;
      }
      const committed = commit();
      if (committed) this.rearmPreparedAutomaticMove();
      return committed;
    } catch (error) {
      if (this.stopRequestToken === stopToken && isCurrent?.() !== false) {
        console.error('[AudioContextManager] Rolling PCM playback failed:', error);
        this.updateState({ isPlaying: false, isPaused: true, isStopped: false },
          'Rolling PCM playback failed');
      }
      return false;
    } finally {
      this.releasePlaybackActivationStage(stage);
    }
  }
  
  /**
   * Play using buffer source
   */
  async playBufferSource(stopToken = this.stopRequestToken, isCurrent = null) {
    if (!this.currentBuffer) {
      return false;
    }

    const buffer = this.currentBuffer;
    const sourceGeneration = this.activeSourceGeneration || ++this.sourceGenerationSequence;
    if (this.activeSourceGeneration === 0) this.activeSourceGeneration = sourceGeneration;
    const initialState = this.getCurrentState();
    const fadeIn = initialState?.isPaused === true;
    const resumePosition = initialState?.isPaused ? initialState.currentTrackPosition : 0;
    let stage = null;
    let candidateSource = null;
    let candidateEnded = false;
    let committed = false;

    try {
      stage = await this.stagePlaybackActivation('buffer-source', sourceGeneration, resumePosition);
      if (isCurrent?.() === false || this.stopRequestToken !== stopToken || this.currentBuffer !== buffer ||
        this.activeSourceGeneration !== sourceGeneration) {
        return false;
      }
      await this.stopCurrentPlayback();
      if (this.stopRequestToken !== stopToken || isCurrent?.() === false) {
        return false;
      }

      const instanceId = this.currentInstanceId;
      candidateSource = this.createBufferSource(buffer, instanceId, {
        privateUntilCommit: !!stage || fadeIn,
        isCommitted: () => committed,
        onPendingEnded: () => { candidateEnded = true; }
      });
      this.pendingBufferSource = candidateSource;
      const currentTime = this.audioPlayer.audioContext.currentTime;
      candidateSource.start(currentTime, resumePosition);

      if (stage) {
        const result = await this.audioManager.activateStagedAudioCandidate(stage, {
          acquire: () => candidateSource,
          isCandidateCurrent: source => isCurrent?.() !== false && source === candidateSource &&
            !candidateEnded &&
            this.pendingBufferSource === candidateSource &&
            this.currentBuffer === buffer &&
            this.activeSourceGeneration === sourceGeneration &&
            this.stopRequestToken === stopToken &&
            this.isPipelineSourceConnected(candidateSource),
          commit: () => {
            if (!this.setPrivatePipelineSourceMuted(candidateSource, false, fadeIn)) {
              throw new Error('private-pipeline-source-publish-failed');
            }
            committed = true;
            this.pendingBufferSource = null;
            this.currentBufferSource = candidateSource;
            this.bufferStartTime = currentTime - resumePosition;
            this.bufferDuration = buffer.duration;
            this.updateState({
              isPlaying: true,
              isPaused: false,
              isStopped: false,
              currentInstanceId: instanceId,
              playbackInstanceId: instanceId,
              bufferStartTime: currentTime - resumePosition,
              bufferDuration: buffer.duration
            }, 'Buffer source playback activation committed');
            return true;
          },
          cleanup: source => {
            if (this.pendingBufferSource === source) this.pendingBufferSource = null;
            this.releasePipelineSource(source, true);
          }
        });
        if (!result.activated) return false;
      } else {
        if (!this.setPrivatePipelineSourceMuted(candidateSource, false, fadeIn)) {
          throw new Error('private-pipeline-source-publish-failed');
        }
        committed = true;
        this.pendingBufferSource = null;
        this.currentBufferSource = candidateSource;
        this.bufferStartTime = currentTime - resumePosition;
        this.bufferDuration = buffer.duration;
        this.updateState({
          isPlaying: true,
          isPaused: false,
          isStopped: false,
          currentInstanceId: instanceId,
          playbackInstanceId: instanceId,
          bufferStartTime: currentTime - resumePosition,
          bufferDuration: buffer.duration
        }, 'Buffer source playback started');
      }

      this.setupBufferMonitoring();
      this.rearmPreparedAutomaticMove();
      return true;

    } catch (error) {
      if (candidateSource && !committed) {
        if (this.pendingBufferSource === candidateSource) this.pendingBufferSource = null;
        this.releasePipelineSource(candidateSource, true);
      }
      if (this.stopRequestToken !== stopToken || isCurrent?.() === false) {
        return false;
      }
      console.error('[AudioContextManager] Buffer source playback failed:', error);
      this.updateState({
        isPlaying: false,
        isPaused: true,
        isStopped: false
      }, 'Buffer source playback failed');
      return false;
    } finally {
      this.releasePlaybackActivationStage(stage);
    }
  }
  
  /**
   * Play using audio element
   */
  async playAudioElement(stopToken = this.stopRequestToken, isCurrent = null) {
    const audioElement = this.audioPlayer.audioElement;
    if (!audioElement) {
      return false;
    }
    const fadeIn = this.getCurrentState()?.isPaused === true;

    const sourceGeneration = this.activeSourceGeneration || ++this.sourceGenerationSequence;
    const mediaSource = this.mediaSource;
    const mediaSourceGeneration = this.mediaSourceGeneration;
    if (!this.ensurePipelineSourceConnected(mediaSource)) return false;
    const intendedPosition = Number.isFinite(audioElement.currentTime) ? audioElement.currentTime : 0;
    let stage = null;
    let pendingActivation = null;
    let mediaStart = null;
    const ownsSource = () => this.audioPlayer.audioElement === audioElement &&
      this.mediaSource === mediaSource && this.mediaSourceGeneration === mediaSourceGeneration;
    const cleanup = () => {
      if (!pendingActivation || this.pendingMediaActivation !== pendingActivation) return;
      this.pendingMediaActivation = null;
      if (ownsSource()) {
        try { audioElement.pause(); } catch (_) { /* already paused */ }
      }
    };

    try {
      stage = await this.stagePlaybackActivation('html-media', sourceGeneration, intendedPosition);
      if (isCurrent?.() === false || this.stopRequestToken !== stopToken || !ownsSource()) {
        return false;
      }
      const privateUntilCommit = !!stage || fadeIn || isCurrent !== null;
      if (privateUntilCommit && !this.connectPrivatePipelineSource(mediaSource, { replaceDirectRoute: true })) {
        return false;
      }
      if (privateUntilCommit && !this.getUseInputWithPlayer()) {
        this.setManagedSourceNode(this.getPipelineSourceNode(mediaSource));
      } else if (!privateUntilCommit && !this.setPrivatePipelineSourceMuted(mediaSource, false)) {
        return false;
      }
      pendingActivation = {
        element: audioElement,
        mediaSource,
        mediaSourceGeneration,
        sourceGeneration,
        invalid: false
      };
      this.pendingMediaActivation = pendingActivation;
      mediaStart = this.startMediaElementPlayback(audioElement, {
        // This callback owns cleanup, including a late browser play() result.
        // Target validity is checked separately before publishing the source.
        isCurrent: () => this.stopRequestToken === stopToken && ownsSource()
      });
      await mediaStart.finished;
      if (isCurrent?.() === false || this.stopRequestToken !== stopToken || !ownsSource()) {
        cleanup();
        return false;
      }

      if (stage) {
        const result = await this.audioManager.activateStagedAudioCandidate(stage, {
          acquire: () => pendingActivation,
          isCandidateCurrent: candidate => isCurrent?.() !== false && candidate === pendingActivation &&
            this.pendingMediaActivation === pendingActivation &&
            candidate.invalid === false &&
            this.stopRequestToken === stopToken &&
            this.audioPlayer.audioElement === audioElement &&
            this.mediaSource === mediaSource &&
            this.mediaSourceGeneration === mediaSourceGeneration &&
            audioElement.paused === false &&
            audioElement.ended !== true &&
            mediaStart?.failed !== true &&
            this.isPipelineSourceConnected(mediaSource),
          commit: () => {
            if (!this.setPrivatePipelineSourceMuted(mediaSource, false, fadeIn)) {
              throw new Error('private-pipeline-source-publish-failed');
            }
            this.pendingMediaActivation = null;
            this.updateState({
              isPlaying: true,
              isPaused: false,
              isStopped: false
            }, 'Audio element playback activation committed');
            return true;
          },
          cleanup
        });
        if (!result.activated || mediaStart?.failed) return false;
      } else {
        if (this.pendingMediaActivation !== pendingActivation || mediaStart?.failed) return false;
        if (!this.ensurePipelineSourceConnected(mediaSource)) {
          this.pendingMediaActivation = null;
          try { audioElement.pause(); } catch (_) { /* ignore */ }
          return false;
        }
        if (!this.setPrivatePipelineSourceMuted(mediaSource, false, fadeIn)) return false;
        this.pendingMediaActivation = null;
        this.updateState({
          isPlaying: true,
          isPaused: false,
          isStopped: false
        }, 'Audio element playback started');
      }
      if (this.activeRegion && !this.activeRegion.transportPlan) {
        this.prepareRegionTransportPlan(this.activeRegion);
      } else if (!this.activeRegion) {
        this.prepareNextTrackBufferWithRepeatMode();
      }
      this.armRegionBoundaryTimer();
      return true;

    } catch (error) {
      cleanup();
      if (this.stopRequestToken !== stopToken || isCurrent?.() === false) {
        return false;
      }
      console.error('[AudioContextManager] Audio element playback failed:', error);
      this.updateState({
        isPlaying: false,
        isPaused: true,
        isStopped: false
      }, 'Audio element playback failed');
      return false;
    } finally {
      mediaStart?.dispose();
      this.releasePlaybackActivationStage(stage);
    }
  }
  
  /**
   * Pause current track
   */
  async pause() {
    this.midiNaturalTail = false;
    this.cancelVideoNaturalEnd();
    this.cancelFiniteStreamEnd();
    this.pauseRequestToken++;
    if (this.pendingPause) return this.pendingPause;
    this.rollingSeekRequestToken++;
    // The invalidated seek no longer holds the token, so it cannot release the
    // marker itself; a stale marker would decline every later reservation on
    // this transport.
    this.rollingSeekInFlight = null;
    this.cancelScheduledBufferTransition();
    this.resetScheduledRollingTransition();
    const graphRebuildRequest = this.getCurrentGraphRebuildRequest();
    if (graphRebuildRequest) {
      this.invalidatePendingPlaybackOperationsForPause();
      this.updateState({
        currentTrackPosition: graphRebuildRequest.position,
        isPlaying: false,
        isPaused: true,
        isStopped: false,
        isTransitioning: false,
        transitionType: null
      }, 'Playback paused during audio graph rebuild');
      return;
    }

    const state = this.getCurrentState();
    if (state?.isTransitioning) {
      this.invalidatePendingPlaybackOperationsForPause();
      await this.dispatchPlaybackBackend('pause');
      this.updateState({
        isPlaying: false,
        isPaused: !state?.isStopped,
        isStopped: !!state?.isStopped,
        isTransitioning: false,
        transitionType: null
      }, 'Playback paused during transition');
      this.convergePlaybackSpeedBackend();
      return;
    }

    const stopToken = ++this.stopRequestToken;
    const sourceGeneration = this.activeSourceGeneration;
    const sourceNode = this.getPlaybackBackendAdapter().getSource(this);
    const fade = state?.isPlaying && state.playbackMode !== 'midi' ? this.fadeOutPlaybackSource(sourceNode) : null;
    if (fade) {
      this.clearRegionBoundaryTimer();
      const pause = (async () => {
        await fade;
        if (this.stopRequestToken !== stopToken || this.activeSourceGeneration !== sourceGeneration ||
            this.getPlaybackBackendAdapter().getSource(this) !== sourceNode) return;
        await this.dispatchPlaybackBackend('pause');
        this.convergePlaybackSpeedBackend();
      })();
      this.pendingPause = pause;
      this.updateState({ isPlaying: false, isPaused: true, isStopped: false },
        'Playback pause fade started');
      try {
        await pause;
      } finally {
        if (this.pendingPause === pause) this.pendingPause = null;
      }
      return;
    }

    await this.dispatchPlaybackBackend('pause');
    this.convergePlaybackSpeedBackend();
  }
  
  /**
   * Pause buffer source
   */
  async pauseBufferSource() {
    let currentPosition = this.getCurrentState()?.currentTrackPosition ?? 0;
    if (this.currentBufferSource && this.audioPlayer.audioContext) {
      const currentTime = this.audioPlayer.audioContext.currentTime;
      const elapsedTime = currentTime - this.bufferStartTime;
      currentPosition = Math.max(0, Math.min(elapsedTime, this.bufferDuration));
    }
    
    if (this.currentBufferSource) {
      this.releasePipelineSource(this.currentBufferSource, true);
      this.currentBufferSource = null;
    }
    
    this.clearBufferMonitoring();
    this.advancePlaybackInstanceToken();
    this.maintainSilentSource();
    
    this.updateState({
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentBufferSource: null,
      currentTrackPosition: currentPosition
    }, 'Buffer source paused');
  }

  async pauseRollingPcm() {
    const transport = this.rollingTransport;
    if (!transport) return;
    void this.supersedeRollingSeekCandidate();
    await transport.pause();
    this.clearBufferMonitoring();
    this.maintainSilentSource();
    this.updateState({
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentTrackPosition: transport.currentTime
    }, 'Rolling PCM playback paused');
  }
  
  /**
   * Pause audio element
   */
  async pauseAudioElement() {
    this.clearRegionBoundaryTimer();
    if (this.audioPlayer.audioElement) {
      this.audioPlayer.audioElement.pause();
    }
    
    this.updateState({
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentTrackPosition: this.getCurrentPlaybackTime()
    }, 'Audio element paused');
  }
  
  /**
   * Stop current track
   */
  async stop({ preserveVideoTail = false, preserveMidiTail = false } = {}) {
    if (!preserveMidiTail) this.midiNaturalTail = false;
    if (!preserveVideoTail) this.cancelVideoNaturalEnd();
    this.cancelFiniteStreamEnd();
    const graphRebuildRequest = this.getCurrentGraphRebuildRequest();
    this.invalidatePendingPlaybackOperationsForStop();
    if (graphRebuildRequest) {
      const transport = this.rollingTransport;
      this.rollingTransport = null;
      if (transport) void this.disposeRollingTransport(transport);
      await this.disposeAllRollingTransports();
      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      this.updateState({
        currentTrackPosition: 0,
        isPlaying: false,
        isPaused: false,
        isStopped: true,
        isTransitioning: false,
        transitionType: null
      }, 'Playback stopped during audio graph rebuild');
      return;
    }

    await this.dispatchPlaybackBackend('stop');
    await this.disposeAllRollingTransports();
    if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
    this.convergePlaybackSpeedBackend();
  }
  
  /**
   * Stop buffer source
   */
  async stopBufferSource() {
    if (this.currentBufferSource) {
      this.releasePipelineSource(this.currentBufferSource, true);
    }
    
    this.clearBufferMonitoring();
    this.advancePlaybackInstanceToken();
    this.maintainSilentSource();
    
    this.updateState({
      isPlaying: false,
      isPaused: false,
      isStopped: true,
      isTransitioning: false,
      transitionType: null,
      currentBufferSource: null,
      currentTrackPosition: 0
    }, 'Buffer source stopped');
  }

  async stopRollingPcm() {
    const transport = this.rollingTransport;
    this.rollingTransport = null;
    if (transport) {
      void this.disposeRollingTransport(transport);
    }
    await this.disposeAllRollingTransports();
    await this.waitForRollingCleanupBarrier();
    this.clearBufferMonitoring();
    this.maintainSilentSource();
    this.updateState({
      isPlaying: false,
      isPaused: false,
      isStopped: true,
      isTransitioning: false,
      transitionType: null,
      currentTrackPosition: 0
    }, 'Rolling PCM playback stopped');
  }
  
  /**
   * Stop audio element
   */
  async stopAudioElement() {
    this.cancelPendingHarmonyMediaSeek();
    this.clearRegionBoundaryTimer();
    if (this.audioPlayer.audioElement) {
      this.audioPlayer.audioElement.pause();
      this.audioPlayer.audioElement.currentTime = getRegionStartTime(this.getActivePlaybackRegion());
    }
    
    this.maintainSilentSource();
    
    this.updateState({
      isPlaying: false,
      isPaused: false,
      isStopped: true,
      isTransitioning: false,
      transitionType: null,
      currentTrackPosition: 0
    }, 'Audio element stopped');
  }
  
  /**
   * Seek to position
   */
  async seek(time, { saveSession = true } = {}) {
    this.midiNaturalTail = false;
    this.cancelVideoNaturalEnd();
    if (this.pendingPause) {
      const stopToken = this.stopRequestToken;
      await this.pendingPause;
      if (this.stopRequestToken !== stopToken) return;
    }
    const graphRebuildRequest = this.getCurrentGraphRebuildRequest();
    if (graphRebuildRequest) {
      const region = getPlaybackRegion(graphRebuildRequest.track);
      const duration = Number.isFinite(region?.durationSec)
        ? region.durationSec
        : this.getCurrentState()?.currentTrackDuration;
      const clampedTime = Number.isFinite(duration)
        ? Math.max(0, Math.min(time, duration))
        : Math.max(0, time);
      const logicalTime = region ? clampLogicalTime(region, clampedTime) : clampedTime;
      graphRebuildRequest.position = logicalTime;
      graphRebuildRequest.midiCheckpoint = null;
      graphRebuildRequest.transportIntent = {
        ...graphRebuildRequest.transportIntent,
        position: logicalTime
      };
      this.updateState({
        currentTrackPosition: logicalTime
      }, 'Playback seek queued during audio graph rebuild');
      if (saveSession) this.audioPlayer.playbackManager?.savePlaybackSession?.(false, { committed: true });
      return;
    }

    const state = this.getCurrentState();
    if (state?.isTransitioning) {
      return;
    }
    if (this.audioPlayer.playbackManager?.isUnloadedPlaybackSession?.(state)) {
      if (Number.isFinite(time) && this.canSeekCurrentTrack()) {
        this.updateState({
          currentTrackPosition: Math.max(0, Math.min(time, state.currentTrackDuration)),
          ...(state.isStopped ? { isPaused: true, isStopped: false } : {})
        }, 'Restored track position changed');
        if (saveSession) this.audioPlayer.playbackManager.savePlaybackSession?.(false, { committed: true });
      }
      return;
    }

    this.cancelFiniteStreamEnd();
    await this.dispatchPlaybackBackend('seek', time);
    if (saveSession) this.audioPlayer.playbackManager?.savePlaybackSession?.(false, { committed: true });
  }

  canSeekCurrentTrack() {
    const state = this.getCurrentState();
    if (!state || state.liveInputActive || state.isTransitioning || state.isPlaybackPending ||
        state.seekBarEnabled === false || !Number.isFinite(state.currentTrackDuration) || state.currentTrackDuration <= 0) return false;
    if (this.audioPlayer.playbackManager?.isUnloadedPlaybackSession?.(state)) return true;
    if (state.playbackMode === 'midi') return !!this.midiTimeline;
    if (state.playbackMode === 'bufferSource') return !!this.currentBuffer;
    if (state.playbackMode === 'rollingPcm') return this.hasCurrentRollingPlayback();
    const ranges = this.audioPlayer.audioElement?.seekable;
    return !!ranges?.length;
  }
  
  /**
   * Seek in buffer source
   */
  async seekBufferSource(time) {
    const buffer = this.currentBuffer;
    if (!buffer) return;

    const clampedTime = Math.max(0, Math.min(time, buffer.duration));
    const state = this.getCurrentState();
    const wasPlaying = !!state?.isPlaying;
    
    try {
      const stopping = this.stopCurrentPlayback();
      const instanceId = this.currentInstanceId;
      await stopping;
      if (this.currentInstanceId !== instanceId || this.currentBuffer !== buffer) return;

      if (!wasPlaying) {
        const currentTime = this.audioPlayer.audioContext?.currentTime || 0;
        this.bufferStartTime = currentTime - clampedTime;
        this.bufferDuration = this.currentBuffer.duration;
        this.currentBufferSource = null;
        this.clearBufferMonitoring();
        this.maintainSilentSource();

        this.updateState({
          isPlaying: false,
          isPaused: true,
          isStopped: false,
          currentInstanceId: this.currentInstanceId,
          playbackInstanceId: this.playbackInstanceId,
          bufferStartTime: currentTime - clampedTime,
          bufferDuration: this.currentBuffer.duration,
          currentTrackPosition: clampedTime
        }, 'Buffer source seek position updated');
        this.notifyHarmonySeek();
        return;
      }
      
      this.currentBufferSource = this.createBufferSource(buffer, instanceId);
      
      const currentTime = this.audioPlayer.audioContext.currentTime;
      this.currentBufferSource.start(currentTime, clampedTime);
      
      this.bufferStartTime = currentTime - clampedTime;
      this.bufferDuration = this.currentBuffer.duration;
      
      this.updateState({
        isPlaying: true,
        isPaused: false,
        isStopped: false,
        currentInstanceId: instanceId,
        playbackInstanceId: instanceId,
        bufferStartTime: currentTime - clampedTime,
        bufferDuration: this.currentBuffer.duration,
        currentTrackPosition: clampedTime
      }, 'Buffer source seek completed');
      this.notifyHarmonySeek(currentTime);
      
      this.setupBufferMonitoring();
      this.rearmPreparedAutomaticMove();
      
    } catch (error) {
      console.error('[AudioContextManager] Buffer source seek failed:', error);
      this.updateState({
        isPlaying: false,
        isPaused: true,
        isStopped: false
      }, 'Buffer source seek failed');
    }
  }

  async seekRollingPcm(time) {
    const transport = this.rollingTransport;
    if (!transport?.metadata) return;
    const requestToken = ++this.rollingSeekRequestToken;
    let fadePauseToken = null;
    // The seek is in flight from here on, not only while the transport holds
    // its pendingSeek: the cleanup waits below run with pendingSeek still null,
    // and a boundary reserved from the present anchor in that window would
    // survive the re-anchoring. A replacing seek owns the marker once it has
    // taken the token, so only the seek holding the current token releases it.
    this.rollingSeekInFlight = transport;
    try {
      const nextCleanup = this.clearNextTrackBuffer();
      await nextCleanup;
      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      const latestState = this.getCurrentState();
      if (requestToken !== this.rollingSeekRequestToken ||
          this.rollingTransport !== transport || latestState?.playbackMode !== 'rollingPcm' ||
          transport.failed || transport.disposed) return;
      const frame = Math.round(Math.max(0, Math.min(
        time,
        transport.metadata.durationSec
      )) * transport.metadata.sampleRate / (transport.metadata.playbackSpeed ?? 1));
      // Resume is decided from the state that is current once the candidate is
      // adopted, not from a snapshot taken before it: a Play that committed while
      // the candidate was preparing must survive the adoption.
      const seekResult = await transport.seek(frame, {
        resume: false,
        beforeAdoption: async () => {
          if (this.getCurrentState()?.isPlaying !== true) return;
          const fade = this.fadeOutPlaybackSource(transport.sourceNode);
          if (fade) {
            this.rollingSeekFadeOwner = requestToken;
            fadePauseToken = this.pauseRequestToken;
            await fade;
          }
        },
        shouldResume: () => this.getCurrentState()?.isPlaying === true
      });
      if (!seekResult) {
        // The transport keeps playing from its previous anchor, so a next held
        // while the seek was in flight still needs its boundary from that anchor.
        if (requestToken === this.rollingSeekRequestToken && this.rollingTransport === transport &&
            this.getCurrentState()?.isPlaying === true) {
          this.rollingSeekInFlight = null;
          this.rearmPreparedAutomaticMove();
        }
        return;
      }
      if (requestToken !== this.rollingSeekRequestToken || this.rollingTransport !== transport) return;
      const adoptedFrame = Number.isSafeInteger(seekResult.adoptedFrame)
        ? seekResult.adoptedFrame
        : frame;
      const resume = transport.playing;
      this.updateState({
        currentTrackPosition: adoptedFrame / transport.metadata.sampleRate * (transport.metadata.playbackSpeed ?? 1),
        isPlaying: resume,
        isPaused: !resume,
        isStopped: false
      }, 'Rolling PCM seek completed');
      if (!transport.nativeFile || !resume)
        this.notifyHarmonySeek(resume ? transport.anchorContextTime : undefined, Boolean(transport.nativeFile));
      this.rollingSeekInFlight = null;
      if (resume) this.rearmPreparedAutomaticMove();
    } finally {
      // A superseded seek may restore its own fade while its successor prepares,
      // but must not unmute a newer seek or a Pause/Play operation's gate.
      if (this.rollingSeekFadeOwner === requestToken) {
        this.rollingSeekFadeOwner = null;
        if (this.rollingTransport === transport && !transport.failed && !transport.disposed &&
            this.pauseRequestToken === fadePauseToken && this.getCurrentState()?.isPlaying === true) {
          this.setPrivatePipelineSourceMuted(transport.sourceNode, false, true,
            transport.anchorContextTime);
        }
      }
      if (requestToken === this.rollingSeekRequestToken) {
        this.rollingSeekInFlight = null;
        this.convergePlaybackSpeedBackend();
      }
    }
  }
  
  /**
   * Seek in audio element
   */
  async seekAudioElement(time, { notifyHarmony = true } = {}) {
    if (this.audioPlayer.audioElement && this.audioPlayer.audioElement.duration) {
      const element = this.audioPlayer.audioElement;
      this.cancelPendingHarmonyMediaSeek();
      this.clearRegionBoundaryTimer();
      const region = this.getActivePlaybackRegion();
      const logicalTime = region
        ? clampLogicalTime(region, time)
        : Math.max(0, Math.min(time, this.audioPlayer.audioElement.duration));
      const mediaTime = logicalTimeToMediaTime(region, logicalTime);
      const state = this.getCurrentState();
      element.currentTime = mediaTime;
      if (notifyHarmony) this.notifyHarmonyWhenMediaSeekCompletes(element);

      const updates = {
        currentTrackPosition: logicalTime
      };
      if (!state?.isPlaying) {
        updates.isPlaying = false;
        updates.isPaused = true;
        updates.isStopped = false;
      }
      this.updateState(updates, 'Audio element seek completed');
      if (state?.isPlaying) this.armRegionBoundaryTimer();
    }
  }
  
  // ===== TRACK MANAGEMENT =====
  
  /**
   * Handle track ended event
   */
  handleTrackEnded() {
    const state = this.getCurrentState();
    if (this.pendingPause || state?.isStopped || state?.isTransitioning) return;
    recordDiagnosticEvent('trackEnded', {});
    this.captureVideoNaturalEnd();
    const region = this.activeRegion;
    const regionPlan = region?.transportPlanPending !== true &&
      this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(region?.transportPlan) === true
      ? region.transportPlan
      : null;
    const prepared = this.nextBuffer ?? this.createPreparedAutomaticMove(regionPlan);
    if (prepared?.buffer && prepared.automaticMovePlan &&
        this.schedulePreparedBufferTransition(prepared, true)) {
      return;
    }
    if (prepared?.automaticMovePlan &&
        prepared.decisionRecord?.deferRollingFallbackUntilBoundary === true &&
        state?.playbackMode === 'bufferSource') {
      const endedSource = this.currentBufferSource;
      this.currentBufferSource = null;
      this.currentBuffer = null;
      this.bufferDuration = 0;
      if (endedSource) endedSource.buffer = null;
    }
    void this.advancePastTrackEnd(prepared);
  }

  // Advances past a finished track or region. A prepared automatic move is
  // only a shortcut: when it is already stale, the end advances through the
  // ordinal path instead (transitionToNextTrack hands back a move that goes
  // stale later).
  advancePastTrackEnd(prepared) {
    const playbackManager = this.audioPlayer.playbackManager;
    const plan = prepared?.automaticMovePlan;
    if (plan) {
      if (playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) === true) {
        return this.transitionPreparedAutomaticMove(prepared);
      }
      console.warn('[AudioContextManager] Prepared automatic move is stale at track end:',
        playbackManager?.getAutomaticMoveStaleReason?.(plan));
      if (prepared === this.nextBuffer) this.clearNextTrackBuffer();
    }
    playbackManager?.onTrackEnded?.();
    return false;
  }

  createPreparedAutomaticMove(plan) {
    if (!plan?.preparedRequest) return null;
    if (this.nextBuffer?.automaticMovePlan === plan) return this.nextBuffer;
    return {
      ...plan.preparedRequest,
      buffer: null,
      track: plan.nextTrack,
      automaticMovePlan: plan,
      targetIndex: plan.nextOrdinal
    };
  }

  transitionPreparedAutomaticMove(prepared) {
    const plan = prepared?.automaticMovePlan;
    if (!plan || this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true) {
      return Promise.resolve(false);
    }
    return this.transitionToNextTrack(
      plan.nextTrack,
      plan.nextOrdinal,
      false,
      prepared,
      plan
    );
  }

  rearmPreparedAutomaticMove() {
    this.announceFiniteStreamEnd();
    const prepared = this.nextBuffer;
    const playbackManager = this.audioPlayer.playbackManager;
    const state = this.getCurrentState();
    if (prepared?.automaticMovePlan &&
        playbackManager?.isPlannedAutomaticMoveCurrent?.(prepared.automaticMovePlan) === true) {
      if (prepared.rollingTransport && state?.playbackMode === 'rollingPcm' &&
          state.isPlaying === true && state.isPaused !== true && state.isStopped !== true) {
        // A boundary already reserved for this next stays as it is; reserving
        // it again would take player source ownership a second time without
        // rolling the first acquisition back.
        if (this.scheduledRollingTransition?.transport === prepared.rollingTransport) return true;
        return this.schedulePreparedRollingTransition(prepared);
      }
      if (prepared.buffer && state?.playbackMode === 'bufferSource' && state.isPlaying === true &&
          state.isPaused !== true && state.isStopped !== true) {
        return this.schedulePreparedBufferTransition(prepared);
      }
      return false;
    }

    if (prepared) this.clearNextTrackBuffer();
    if (state?.isPlaying === true && state.isPaused !== true && state.isStopped !== true) {
      void this.prepareNextTrackBufferWithRepeatMode();
    }
    return false;
  }
  
  /**
   * Stop current playback (internal method)
   */
  async stopCurrentPlayback() {
    if (this.midiTimeline) this.releaseMidiPlayback();
    this.cancelFiniteStreamEnd();
    this.cancelScheduledBufferTransition();
    if (this.pendingBufferSource) {
      this.releasePipelineSource(this.pendingBufferSource, true);
      this.pendingBufferSource = null;
    }
    if (this.currentBufferSource) {
      this.releasePipelineSource(this.currentBufferSource, true);
      this.currentBufferSource = null;
    }
    
    this.clearBufferMonitoring();
    this.advancePlaybackInstanceToken();
  }
  
  /**
   * Set up buffer monitoring for UI updates
   */
  setupBufferMonitoring() {
    this.clearBufferMonitoring();
    this.announceFiniteStreamEnd();
    
    this.bufferMonitoringInterval = setInterval(() => {
      const state = this.getCurrentState();
      
      if (state?.playbackMode === 'midi') {
        if (state.isPlaying) this.updateState({ currentTrackPosition: this.getCurrentMidiTime() }, 'MIDI position update');
      } else if (state?.playbackMode === 'rollingPcm') {
        const transport = this.rollingTransport;
        if (!transport || transport.failed || transport.disposed) {
          this.clearBufferMonitoring();
          return;
        }
        if (state.isPlaying === true) {
          const duration = transport.metadata?.durationSec ?? transport.currentTime;
          const position = Math.max(0, Math.min(transport.currentTime, duration));
          if (position !== state.currentTrackPosition) {
            this.updateState({ currentTrackPosition: position },
              'Rolling PCM monitoring position update');
          }
        }
      } else if (this.currentBuffer && this.audioPlayer.audioContext) {
        if (this.currentBufferSource && state?.isPlaying) {
          const currentTime = this.audioPlayer.audioContext.currentTime;
          const elapsedTime = currentTime - this.bufferStartTime;
          const position = Math.max(0, Math.min(elapsedTime, this.bufferDuration));
          
          if (this.scheduledBufferTransition && currentTime >= this.scheduledBufferTransition.boundaryTime) {
            if (this.commitScheduledBufferTransition(this.scheduledBufferTransition)) return;
          }
          
          if (this.audioPlayer.stateManager) {
            this.audioPlayer.stateManager.updateState({
              currentTrackPosition: position
            }, 'Buffer monitoring position update');
          }
        } else if (state?.isStopped && state?.currentTrackDuration > 0) {
          if (state.currentTrackPosition !== 0) {
            this.updateState({
              currentTrackPosition: 0
            }, 'Buffer monitoring reset position to 0 for stopped state');
          }
        }
      } else {
        this.clearBufferMonitoring();
      }
    }, 100);
  }
  
  /**
   * Clear buffer monitoring
   */
  clearBufferMonitoring() {
    if (this.bufferMonitoringInterval) {
      clearInterval(this.bufferMonitoringInterval);
      this.bufferMonitoringInterval = null;
    }
  }
  
  // ===== BUFFER MANAGEMENT =====
  
  /**
   * Load track and prepare buffer
   */
  async loadTrack(track, targetIndex = null, preparedRequest = null,
    { preserveVideoTail = false, preserveMidiTail = false } = {}) {
    if (!preserveMidiTail) this.midiNaturalTail = false;
    if (!preserveVideoTail) this.cancelVideoNaturalEnd();
    const trackIndex = this.getTrackIndexForPlaybackEntry(track, targetIndex);
    if (this.rollingLegacyFallbackLock && this.rollingFallbackLockTrack &&
        !this.playbackEntriesMatch(this.rollingFallbackLockTrack, track, trackIndex)) {
      this.rollingLegacyFallbackLock = false;
      this.rollingFallbackLockTrack = null;
    }
    this.invalidateAutomaticMoveForManualCommand();
    const loadRequest = this.beginLoadRequest(track, trackIndex);
    const isStale = () => !this.isActiveLoadRequest(loadRequest);
    let prepared = null;

    try {
      this.updateState({
        isTransitioning: true,
        transitionType: 'loading'
      }, 'Track loading started');

      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      if (isStale()) return false;

      const suppliedRequest = preparedRequest &&
        this.playbackEntriesMatch(preparedRequest.track, track, trackIndex)
        ? preparedRequest
        : null;
      prepared = await this.prepareTrackTransitionRequest(
        track,
        trackIndex,
        isStale,
        suppliedRequest,
        null,
        loadRequest
      );
      if (isStale()) return false;
      if (!prepared) throw new Error('Track preparation did not produce an activatable candidate');
      const activated = await this.activatePreparedTrackLoad(prepared, loadRequest, isStale);
      if (activated === false && !isStale()) {
        throw new Error('Prepared track load could not be activated');
      }
      return activated;
      
    } catch (error) {
      if (isStale()) return false;
      console.error('[AudioContextManager] Track loading failed:', error);
      this.updateState({
        isTransitioning: false,
        transitionType: null
      }, 'Track loading failed without replacing current playback');
      this.reportPlaybackSourceFailure(error);
      if (error?.code === 'alacRequiresMacDesktop') throw error;
      return false;
    } finally {
      this.releasePartialDecodeBufferReservation(prepared?.buffer, this.currentBuffer);
      if (this.isActiveLoadRequest(loadRequest)) this.convergePlaybackSpeedBackend();
    }
  }

  async prepareTrackSelection(track, isCurrent) {
    const owner = { sourceGeneration: ++this.sourceGenerationSequence };
    const isStale = () => !isCurrent();
    let candidate = null;
    let prepared = null;
    try {
      prepared = await this.prepareTrackTransitionRequest(track, 0, isStale, null, null, owner);
      if (!prepared || isStale()) return false;
      candidate = await this.prepareTransitionCandidate(prepared, owner.sourceGeneration, isStale);
      return !!candidate && !isStale();
    } finally {
      if (candidate) this.cleanupPreparedTransitionCandidate(candidate);
      this.releasePartialDecodeBufferReservation(prepared?.buffer, this.currentBuffer);
      await this.disposeRollingPreparationsForOwner(owner);
    }
  }
  
  /**
   * Prepare track buffer
   */
  async prepareTrackBuffer(
    track,
    isStale = null,
    alreadyResolved = false,
    preparedDescriptor = null,
    decisionRecord = null
  ) {
    const playableTrack = alreadyResolved ? track : await this.resolveTrackProvider(track);
    if (isStale?.() || !playableTrack) return null;
    const descriptor = preparedDescriptor ?? this.createPlaybackSourceDescriptor(playableTrack);
    const decision = choosePlaybackMode(descriptor);
    if (decision.mode !== 'buffer') {
      const error = new Error('This playback source must use media element streaming');
      error.code = decision.mode === 'unavailable'
        ? 'playbackSourceUnavailable'
        : 'playbackSourceMustStream';
      throw error;
    }
    let fallbackReservationOwner = null;
    try {
      const partialDecodeAdmission = decisionRecord?.partialDecodeFallbackAdmission ?? null;
      if (partialDecodeAdmission &&
          !this.consumePartialDecodeFallbackAuthority(decisionRecord)) {
        const error = new Error('Partial decode fallback authority was already consumed');
        error.code = 'partial-decode-authority-consumed';
        throw error;
      }
      if (partialDecodeAdmission) {
        fallbackReservationOwner = Object.freeze({
          kind: 'partial-decode-fallback',
          generation: partialDecodeAdmission.sourceGeneration
        });
        if (!this.rollingReservationLedger.reserve(
          fallbackReservationOwner,
          'candidate',
          {
            canonicalIdentity: decisionRecord.sourceSnapshot.canonicalIdentity,
            canonicalCompressedBytes: partialDecodeAdmission.sourceByteLength,
            workerCompressedBytes: 0,
            pcmBytes: partialDecodeAdmission.decodedPcmBytes,
            inFlightBytes: 0
          },
          FULL_DECODE_RESERVATION_PROFILE
        )) {
          const error = new Error('Partial decode fallback exceeds aggregate playback memory');
          error.code = 'partial-decode-aggregate-budget';
          throw error;
        }
      }
      const arrayBuffer = await this.loadTrackData(descriptor, isStale, true);
      if (isStale?.() || !arrayBuffer) {
        this.releasePartialDecodeFallbackReservation(fallbackReservationOwner);
        return null;
      }
      const audioBuffer = await new Promise((resolve, reject) => {
        this.audioPlayer.audioContext.decodeAudioData(arrayBuffer, resolve, reject);
      });
      if (isStale?.()) {
        this.releasePartialDecodeFallbackReservation(fallbackReservationOwner);
        return null;
      }
      if (partialDecodeAdmission) {
        const decodedBytes = getAudioBufferPcmByteLength(audioBuffer);
        if (decodedBytes === null || decodedBytes > partialDecodeAdmission.decodedPcmBytes ||
            decodedBytes > FULL_BUFFER_PCM_BYTE_CAP) {
          throw new Error('Decoded fallback exceeds its verified admission');
        }
        if (!this.rollingReservationLedger.transferSourceOwnership(
          fallbackReservationOwner,
          FULL_DECODE_RESERVATION_PROFILE
        )) {
          throw new Error('Partial decode fallback reservation transfer failed');
        }
        this.partialDecodeBufferReservations.set(audioBuffer, fallbackReservationOwner);
      }
      
      return audioBuffer;
    } catch (error) {
      this.releasePartialDecodeFallbackReservation(fallbackReservationOwner);
      console.error('[AudioContextManager] Buffer preparation failed for:', playableTrack?.name, error);
      throw error;
    }
  }

  consumePartialDecodeFallbackAuthority(decisionRecord) {
    const identity = decisionRecord?.sourceSnapshot?.canonicalIdentity;
    const generation = decisionRecord?.partialDecodeFallbackAdmission?.sourceGeneration;
    if (!identity || typeof identity !== 'object' || !Number.isSafeInteger(generation)) return false;
    let generations = this.partialDecodeFallbackAuthorities.get(identity);
    if (!generations) {
      generations = new Set();
      this.partialDecodeFallbackAuthorities.set(identity, generations);
    }
    if (generations.has(generation)) return false;
    generations.add(generation);
    return true;
  }

  releasePartialDecodeFallbackReservation(owner) {
    return owner ? this.rollingReservationLedger.release(owner) : false;
  }

  releasePartialDecodeBufferReservation(buffer, retainedBuffer = null) {
    if (!buffer || buffer === retainedBuffer) return false;
    const owner = this.partialDecodeBufferReservations.get(buffer);
    if (!owner) return false;
    this.partialDecodeBufferReservations.delete(buffer);
    return this.releasePartialDecodeFallbackReservation(owner);
  }
  
  /**
   * Load track data as ArrayBuffer
   */
  async loadTrackData(track, isStale = null, alreadyResolved = false) {
    try {
      const playableTrack = alreadyResolved ? track : await this.resolveTrackProvider(track);
      if (isStale?.()) return null;

      const materializedBytes = playableTrack.bytes ?? playableTrack.data;
      if (materializedBytes instanceof ArrayBuffer) {
        return materializedBytes;
      } else if (ArrayBuffer.isView(materializedBytes)) {
        return materializedBytes.buffer.slice(
          materializedBytes.byteOffset,
          materializedBytes.byteOffset + materializedBytes.byteLength
        );
      } else if (typeof playableTrack.readBytes === 'function') {
        const bytes = await playableTrack.readBytes();
        if (isStale?.()) return null;
        return toOwnedArrayBuffer(bytes);
      } else if (isFileObject(playableTrack.file)) {
        const arrayBuffer = await playableTrack.file.arrayBuffer();
        if (isStale?.()) return null;
        return arrayBuffer;
      } else if (playableTrack.path) {
        if (this.shouldUseElectronFileRead(playableTrack.path)) {
          const arrayBuffer = await this.loadElectronFileTrackData(
            playableTrack.path,
            playableTrack.byteLength ?? playableTrack.fileSize ?? null
          );
          if (isStale?.()) return null;
          return arrayBuffer;
        }

        const response = await fetch(playableTrack.path);
        if (isStale?.()) return null;
        if (!response.ok) {
          throw new Error(`Failed to load track: ${response.statusText}`);
        }
        const arrayBuffer = await response.arrayBuffer();
        if (isStale?.()) return null;
        return arrayBuffer;
      } else {
        throw new Error('Invalid track: no file or path provided');
      }
    } catch (error) {
      console.error('Error loading track data:', error);
      throw error;
    }
  }

  resolveTrackProvider(track) {
    rememberDiagnosticTrack(track);
    const resolved = this.needsTrackProviderResolution(track)
      ? this.resolveProviderTrack(track).then(value => this.resolveLocalPlaybackSource(value))
      : this.resolveLocalPlaybackSource(track);
    if (resolved instanceof Promise) return resolved.then(value => {
      rememberDiagnosticTrack(value);
      return value;
    });
    if (resolved !== track) rememberDiagnosticTrack(resolved);
    return resolved;
  }

  resolveLocalPlaybackSource(track) {
    const integration = window.electronIntegration;
    if (!track || !(integration?.isElectronEnvironment?.() || integration?.isElectron === true)) {
      return track;
    }
    const api = window.electronAPI;
    const path = track.path || (track.file && /\.(m4a|mp4)$/i.test(track.file.name) &&
      getPlaybackFilePath(track, api));
    if (!this.shouldUseElectronFileRead(path) || !/\.(m4a|mp4)$/i.test(path)) return track;
    return api.prepareLocalPlaybackSource(path).then(result => {
      if (!result?.success) {
        const error = new Error('Local playback source preparation failed');
        error.code = result?.code;
        error.localPlaybackSourceFailure = true;
        throw error;
      }
      if (!result.converted) return track;
      const fileName = result.path.split(/[\\/]/).pop();
      const playableTrack = {
        ...track,
        presentationTrack: track,
        path: result.path,
        name: fileName,
        fileName,
        sourceFileName: fileName,
        type: 'audio/wav',
        mimeType: 'audio/wav',
        meta: { ...track.meta, fileName, mimeType: 'audio/wav' },
        byteLength: result.byteLength,
        fileSize: result.byteLength,
        size: result.byteLength,
        physicalSourceKey: result.path,
        canonicalSourceKey: result.path,
        sourceKey: result.path
      };
      for (const key of ['file', 'bytes', 'data', 'readBytes', 'provider', 'mediaSource']) {
        delete playableTrack[key];
      }
      return playableTrack;
    });
  }

  async resolveProviderTrack(track) {
    const resolved = await track.provider();
    rememberDiagnosticTrack(resolved);
    const playableTrack = {
      ...track,
      ...(
        resolved?.data instanceof ArrayBuffer || ArrayBuffer.isView(resolved?.data)
          ? { data: resolved.data }
          : {}
      ),
      ...(resolved?.file ? { file: resolved.file } : {}),
      ...(resolved?.uri ? { uri: resolved.uri } : {}),
      ...(resolved?.headers ? { headers: resolved.headers } : {}),
      ...(resolved?.path ? { path: resolved.path } : {}),
      ...(resolved?.mediaSource !== undefined ? { mediaSource: resolved.mediaSource } : {}),
      ...(typeof resolved?.readBytes === 'function' ? { readBytes: resolved.readBytes } : {}),
      ...(resolved?.bytes instanceof ArrayBuffer || ArrayBuffer.isView(resolved?.bytes)
        ? { bytes: resolved.bytes }
        : {}),
      ...(resolved?.kind ? { sourceKind: resolved.kind } : {}),
      ...(resolved?.physicalSourceKey ? { physicalSourceKey: resolved.physicalSourceKey } : {}),
      ...(resolved?.canonicalSourceKey ? { canonicalSourceKey: resolved.canonicalSourceKey } : {}),
      ...(resolved?.sourceKey ? { sourceKey: resolved.sourceKey } : {})
    };
    for (const key of ['byteLength', 'fileSize', 'startFrame', 'endFrame', 'durationSec']) {
      if (Object.prototype.hasOwnProperty.call(resolved ?? {}, key)) playableTrack[key] = resolved[key];
    }
    this.resolvedProviderTracks.add(playableTrack);
    return playableTrack;
  }

  reportPlaybackSourceFailure(error) {
    if (error?.code?.startsWith('musicxml-')) {
      window.uiManager?.setError?.(error.code === 'musicxml-unsupported' ? 'musicxml.error.unsupported'
        : error.code === 'musicxml-too-large' ? 'musicxml.error.tooLarge' : 'musicxml.error.corrupt', true);
      return;
    }
    if (error?.code?.startsWith('midi-')) {
      window.uiManager?.setError?.(error.code === 'midi-unsupported' ? 'midi.error.unsupported'
        : ['midi-too-large', 'midi-too-dense'].includes(error.code) ? 'midi.error.tooLarge' : 'midi.error.corrupt', true);
      return;
    }
    const dsdErrorKey = getDsdPlaybackErrorKey(error);
    if (dsdErrorKey) {
      window.uiManager?.setError?.(dsdErrorKey, true);
      return;
    }
    window.uiManager?.setError?.(error?.code === 'alacRequiresMacDesktop'
      ? 'error.alacRequiresMacDesktop'
      : 'error.playbackCommandFailed', true);
  }

  createPlaybackSourceDescriptor(track) {
    let descriptor = normalizePlaybackSourceDescriptor(track);
    if (!descriptor.readBytes && typeof track?.path === 'string' &&
        this.shouldUseElectronFileRead(track.path)) {
      const expectedByteLength = descriptor.byteLength;
      descriptor = Object.freeze({
        ...descriptor,
        readBytes: () => this.loadElectronFileTrackData(track.path, expectedByteLength)
      });
    }
    return descriptor;
  }

  commitPlaybackDecision(record) {
    this.currentPlaybackDecision = record;
    if (record) {
      rememberDiagnosticTrack(record.playableTrack);
      recordDiagnosticEvent('playbackDecision', { committedMode: record.committedMode });
    }
  }

  createPlaybackDecisionRecord(playableTrack, descriptor, decision = choosePlaybackMode(descriptor)) {
    if (this.isMidiTrack(playableTrack)) return { playableTrack, descriptor,
      decision: { mode: 'midi', allowMediaFallback: false, reason: 'standard-midi-file' },
      committedMode: 'midi', mediaFallbackLocked: true, rollingTransport: null };
    if (isDsdSource(playableTrack)) return { playableTrack, descriptor,
      decision: { mode: 'dsd', allowMediaFallback: false, reason: 'dsd-pcm-decoder' },
      committedMode: 'dsd', mediaFallbackLocked: false, rollingTransport: null };
    const canonicalIdentity = getCanonicalPlaybackSourceIdentity(playableTrack);
    const reusableSnapshot = canonicalIdentity
      ? this.canonicalRollingSourceSnapshots.get(canonicalIdentity) ?? null
      : null;
    const snapshot = createCanonicalPlaybackSourceSnapshot(
      playableTrack,
      descriptor,
      decision,
      reusableSnapshot
    );
    if (canonicalIdentity && snapshot !== reusableSnapshot) {
      this.canonicalRollingSourceSnapshots.set(canonicalIdentity, snapshot);
    }
    const metadata = getTrackPlaybackMetadata(playableTrack);
    const policyMode = this.rollingLegacyFallbackLock
      ? RollingPolicyMode.RESOURCE_SAFE_LEGACY
      : this.rollingPolicyMode;
    const selectedDecision = descriptor.isVideo ? decision : selectPlaybackBackend({
      snapshot,
      metadata,
      audioContext: this.audioPlayer.audioContext,
      gaplessPlayback: this.isGaplessPlaybackEnabled(),
      policyMode,
      enabledMatrix: this.rollingEnabledMatrix
    });
    const path = playableTrack?.path;
    const fileEligible = !descriptor.isVideo &&
      this.audioManager?.filePlayback?.available && typeof Worker === 'function' &&
      snapshot.mediaSource != null;
    const iosCoreAudio = this.audioManager?.isIOSCoreAudio === true;
    const iosRangeUrl = iosCoreAudio ? iosNativeFileRangeUrl(snapshot.mediaSource) : null;
    const iosRemoteFile = Boolean(iosRangeUrl && new URL(iosRangeUrl).pathname !== '/media');
    const iosDirectFile = fileEligible && !playableTrack?.liveSessionId && iosCoreAudio &&
      (!this.rollingLegacyFallbackLock || iosRemoteFile) &&
      this.canUseIOSDirectFileAtCurrentSpeed(iosRemoteFile) &&
      (Boolean(iosRangeUrl) || snapshot.blob instanceof Blob);
    const directFile = iosDirectFile || fileEligible && !this.rollingLegacyFallbackLock &&
      !snapshot.hasPlaybackRegion && this.isGaplessPlaybackEnabled() &&
      ['wav', 'flac'].includes(snapshot.format) && (snapshot.sourceKind === 'blob' ||
        snapshot.sourceKind === 'other' && typeof path === 'string' && snapshot.mediaSource === path &&
        this.shouldUseElectronFileRead(path) && typeof window.electronAPI?.openPlaybackRange === 'function');
    return {
      playableTrack,
      descriptor,
      sourceSnapshot: snapshot,
      metadata,
      directFile,
      iosDirectFile,
      iosRemoteFile: iosDirectFile && iosRemoteFile,
      iosRangeUrl,
      decision: selectedDecision,
      committedMode: selectedDecision.mode,
      mediaFallbackLocked: false,
      rollingTransport: null
    };
  }

  preparePlaybackDecisionRecord(
    playableTrack,
    descriptor,
    isStale = null,
    reservationRole = 'candidate',
    rollingStartTimeSec = null,
    preparationOwner = null
  ) {
    const record = this.createPlaybackDecisionRecord(
      playableTrack,
      descriptor,
      choosePlaybackMode(descriptor)
    );
    if (record.committedMode === 'midi') return record;
    if (record.committedMode === 'dsd' || (!record.iosDirectFile && isProbeableDsdUrl(playableTrack))) {
      return this.prepareDsdPlaybackDecisionRecord(record, isStale, reservationRole,
        rollingStartTimeSec, preparationOwner);
    }
    if (descriptor.isVideo) return record;
    if (record.directFile) return this.prepareRollingPlaybackDecisionRecord(record,isStale,reservationRole,
      rollingStartTimeSec,preparationOwner);
    if (!this.isGaplessPlaybackEnabled()) return record;
    const preflightContext = this.audioPlayer.audioContext;
    const preflightRuntime = detectRollingRuntime();
    const preflightCapability = {
      runtime: preflightRuntime,
      host: preflightRuntime.host,
      electronMajorVersion: preflightRuntime.electronMajorVersion,
      chromiumMajorVersion: preflightRuntime.chromiumMajorVersion,
      lifecycle: detectRollingLifecycle(preflightContext)
    };
    if (!this.rollingLegacyFallbackLock &&
        this.rollingPolicyMode === RollingPolicyMode.LIMITED_ROLLING &&
        record.sourceSnapshot.sourceKind !== 'bytes' &&
        (hasRollingMatrixCandidate(
          record.sourceSnapshot,
          this.rollingEnabledMatrix,
          preflightCapability
        ) || this.getInjectedNativePcmWaveContract(record, preflightCapability))) {
      return this.prepareRollingPlaybackDecisionRecord(
        record,
        isStale,
        reservationRole,
        rollingStartTimeSec,
        preparationOwner
      );
    }
    return record;
  }

  async prepareDsdPlaybackDecisionRecord(record, isStale, reservationRole, startTimeSec, preparationOwner) {
    let reader = null;
    let transport = null;
    const required = record.committedMode === 'dsd';
    const preparation = { owner: preparationOwner, controller: new AbortController() };
    preparation.finished = new Promise(resolve => { preparation.finish = resolve; });
    this.dsdPreparations.add(preparation);
    try {
      reader = await openDsdRangeSource(record.playableTrack, { signal: preparation.controller.signal });
      if (isStale?.()) return null;
      const metadata = await probeDsdSource(reader);
      if (!metadata) {
        if (required) throw Object.assign(new Error('Invalid DSD file'), { code: 'DSD_CORRUPT' });
        return record;
      }
      const size = reader.size;
      const identity = reader.identity;
      await reader.dispose();
      reader = null;
      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      if (isStale?.()) return null;
      const snapshot = Object.freeze({ dsd: true, byteLength: size,
        playbackSpeed: this.getCurrentState()?.playbackSpeed ?? 1,
        preservePitch: this.getCurrentState()?.preservePitch ?? true,
        canonicalIdentity: getCanonicalPlaybackSourceIdentity(record.playableTrack),
        createRangeReader: async signal => {
          const source = await openDsdRangeSource(record.playableTrack, { signal });
          if (source.size !== size || source.identity !== identity) {
            await source.dispose();
            throw Object.assign(new Error('DSD source changed'), { code: 'DSD_RANGE' });
          }
          return source;
        } });
      transport = this.createRollingPcmTransport(
        reservationRole,
        preparationOwner,
        null,
        metadata.channelCount,
        this.isGaplessPlaybackEnabled() && !hasPlaybackRegionDescriptor(record.descriptor) &&
          this.audioManager.filePlayback?.available
      );
      await transport.prepare(snapshot, { startTimeSec });
      if (isStale?.() || transport.failed || transport.disposed) {
        await this.disposeRollingTransport(transport);
        return null;
      }
      const track = record.playableTrack;
      const format = { sampleRate: metadata.sampleRate, bitsPerSample: 1,
        channels: metadata.channelCount, codec: 'DSD', durationSec: metadata.durationSec };
      return { ...record, playableTrack: { ...track, ...format, meta: { ...track.meta, ...format } },
        metadata: transport.metadata, sourceSnapshot: snapshot,
        decision: { mode: 'rolling', allowMediaFallback: false, reason: 'dsd-pcm-decoder' },
        committedMode: 'rolling', mediaFallbackLocked: false, rollingTransport: transport };
    } catch (error) {
      await this.disposeRollingTransport(transport);
      if (preparation.controller.signal.aborted || isStale?.()) return null;
      if (!required && !error?.code?.startsWith('DSD_')) return record;
      if (!required && error?.code === 'DSD_RANGE' && !error.recognizedDsd) return record;
      error.localPlaybackSourceFailure = true;
      throw error;
    } finally {
      this.dsdPreparations.delete(preparation);
      try { await reader?.dispose(); } finally { preparation.finish(); }
    }
  }

  getInjectedNativePcmWaveContract(record, capability = {}) {
    const profile = PCM16_STEREO_44100_TO_96000_PROFILE;
    const runtime = capability.runtime ?? detectRollingRuntime();
    const exactCapability = {
      ...capability,
      runtime,
      host: capability.host ?? runtime.host,
      electronMajorVersion: capability.electronMajorVersion ?? runtime.electronMajorVersion,
      chromiumMajorVersion: capability.chromiumMajorVersion ?? runtime.chromiumMajorVersion,
      lifecycle: capability.lifecycle ?? detectRollingLifecycle(this.audioPlayer.audioContext)
    };
    const track = record?.playableTrack;
    const descriptor = record?.descriptor;
    const snapshot = record?.sourceSnapshot;
    const hasMediaOverride = Object.prototype.hasOwnProperty.call(track ?? {}, 'mediaSource');
    const hasMaterializedBytes = isMaterializedPlaybackBytes(track?.bytes) ||
      isMaterializedPlaybackBytes(track?.data) ||
      isMaterializedPlaybackBytes(descriptor?.bytes);
    if (!track || snapshot?.sourceKind !== 'other' ||
        typeof track.path !== 'string' || !this.shouldUseElectronFileRead(track.path) ||
        typeof track.provider === 'function' || track.file || hasMediaOverride ||
        typeof track.readBytes === 'function' || hasMaterializedBytes ||
        descriptor?.mediaSource !== track.path || snapshot.mediaSource !== track.path ||
        hasPlaybackRegionDescriptor(descriptor) || !hasLocalPcmWaveFileNameHint(track) ||
        !Number.isSafeInteger(snapshot.byteLength) || snapshot.byteLength <= 0 ||
        snapshot.byteLength > ROLLING_COMPRESSED_SOURCE_BYTE_CAP ||
        this.audioPlayer.audioContext?.sampleRate !== profile.outputSampleRate) {
      return null;
    }
    const candidateSnapshot = snapshot.format === 'wav'
      ? snapshot
      : Object.freeze({ ...snapshot, format: 'wav' });
    if (!hasRollingMatrixCandidate(
      candidateSnapshot,
      this.rollingEnabledMatrix,
      exactCapability
    )) return null;
    const exactCell = this.rollingEnabledMatrix.some(cell =>
      cell?.enabled === true && cell.format === 'wav' &&
      cell.sourceSampleRate === profile.sourceSampleRate &&
      cell.outputSampleRate === profile.outputSampleRate &&
      cell.channelCount === profile.channelCount &&
      cell.containerMimeType === 'audio/wav' && cell.codec === 'pcm-s16' &&
      cell.decoderConfigCodec === 'pcm-s16' &&
      cell.decoderProfile === profile.codec && cell.resamplerProfile === profile.id &&
      hasRollingMatrixCandidate(candidateSnapshot, [cell], exactCapability));
    return exactCell ? profile : null;
  }

  createPartialDecodeFallbackRecord(record, error, reservationRole, preparationOwner = null) {
    const failure = error?.partialDecodeFailure;
    const snapshot = record?.sourceSnapshot;
    const sourceByteLength = failure?.sourceByteLength;
    const decodedPcmBytes = failure?.decodedPcmBytes;
    const format = failure?.format;
    const transientBytes = checkedPlaybackByteSum(sourceByteLength, decodedPcmBytes);
    if (error?.code !== 'partial-decode-unsupported' ||
        failure?.reason !== 'partial-decode-unsupported' || failure.verified !== true ||
        typeof format !== 'string' || format !== snapshot?.format ||
        format === 'wav' || format === 'mp3' || snapshot?.sourceKind === 'bytes' ||
        snapshot?.mediaSource === null || snapshot?.mediaSource === undefined ||
        snapshot?.legacyDecision?.mode !== 'buffer' ||
        !Number.isSafeInteger(sourceByteLength) || sourceByteLength <= 0 ||
        sourceByteLength !== snapshot.byteLength ||
        sourceByteLength > ROLLING_COMPRESSED_SOURCE_BYTE_CAP ||
        !Number.isSafeInteger(decodedPcmBytes) || decodedPcmBytes <= 0 ||
        decodedPcmBytes > FULL_BUFFER_PCM_BYTE_CAP || transientBytes === null ||
        transientBytes > ROLLING_CANDIDATE_TRANSIENT_BYTE_CAP) {
      return reservationRole === 'next'
        ? { ...record, deferRollingFallbackUntilBoundary: true }
        : record;
    }
    return {
      ...record,
      decision: Object.freeze({
        mode: 'buffer',
        allowMediaFallback: true,
        reason: 'verified-partial-decode-unsupported'
      }),
      committedMode: 'buffer',
      partialDecodeFallbackAdmission: Object.freeze({
        sourceByteLength,
        decodedPcmBytes,
        format,
        sourceGeneration: Number.isSafeInteger(preparationOwner?.sourceGeneration)
          ? preparationOwner.sourceGeneration
          : Number.isSafeInteger(preparationOwner?.token)
            ? preparationOwner.token
            : ++this.sourceGenerationSequence
      }),
      deferRollingFallbackUntilBoundary: reservationRole === 'next'
    };
  }

  async prepareRollingPlaybackDecisionRecord(
    record,
    isStale = null,
    reservationRole = 'candidate',
    rollingStartTimeSec = null,
    preparationOwner = null
  ) {
    let transport = null;
    const { iosRemoteFile } = record;
    try {
      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      if (isStale?.()) return null;
      const preparedContext = this.audioPlayer.audioContext;
      const preparedRuntime = detectRollingRuntime();
      const preparedLifecycle = detectRollingLifecycle(preparedContext);
      const preparedCapability = {
        runtime: preparedRuntime,
        host: preparedRuntime.host,
        electronMajorVersion: preparedRuntime.electronMajorVersion,
        chromiumMajorVersion: preparedRuntime.chromiumMajorVersion,
        lifecycle: preparedLifecycle
      };
      const nativeProfile = record.directFile ? null : this.getInjectedNativePcmWaveContract(record, preparedCapability);
      let snapshot = record.sourceSnapshot;
      if (record.iosDirectFile && snapshot.hasPlaybackRegion) {
        snapshot = Object.freeze({ ...snapshot, playbackRegion: getPlaybackRegion(record.playableTrack) });
      }
      if (record.iosDirectFile && record.iosRangeUrl) {
        const createRangeReader = createIOSNativeFileRangeReader(record.iosRangeUrl, snapshot.format);
        snapshot = Object.freeze({ ...snapshot, sourceKind: 'other', blob: null, createRangeReader });
      } else if (record.directFile && snapshot.sourceKind !== 'blob') {
        snapshot = Object.freeze({ ...snapshot, createRangeReader: signal =>
          openDsdRangeSource({ path: record.playableTrack.path }, { signal }) });
      }
      const sourceReacquirer = nativeProfile
        ? (snapshot => this.reacquireCanonicalRollingPathSource(
            record.sourceSnapshot,
            record.playableTrack.path,
            snapshot
          ))
        : null;
      transport = this.createRollingPcmTransport(
        reservationRole,
        preparationOwner,
        sourceReacquirer,
        2,
        record.directFile
      );
      const metadata = await transport.prepare(snapshot, {
        startTimeSec: rollingStartTimeSec,
        ...(nativeProfile ? {
          outputSampleRate: nativeProfile.outputSampleRate,
          decoderProfile: nativeProfile.codec,
          resamplerProfile: nativeProfile.id
        } : {})
      });
      if (isStale?.() || transport.failed || transport.disposed) {
        await this.disposeRollingTransport(transport);
        return null;
      }
      const committedContext = this.audioPlayer.audioContext;
      const committedRuntime = detectRollingRuntime();
      const committedLifecycle = detectRollingLifecycle(committedContext);
      const committedGaplessPlayback = this.isGaplessPlaybackEnabled();
      const capabilityStable = committedContext === preparedContext && (record.iosDirectFile
        ? this.audioManager?.filePlayback?.available === true && this.canUseIOSDirectFileAtCurrentSpeed(iosRemoteFile)
        : committedRuntime.host === preparedRuntime.host &&
          committedRuntime.electronMajorVersion === preparedRuntime.electronMajorVersion &&
          committedRuntime.chromiumMajorVersion === preparedRuntime.chromiumMajorVersion &&
          committedLifecycle === preparedLifecycle);
      const decision = capabilityStable ? selectPlaybackBackend({
        snapshot,
        metadata,
        audioContext: committedContext,
        gaplessPlayback: committedGaplessPlayback,
        policyMode: this.rollingPolicyMode,
        enabledMatrix: this.rollingEnabledMatrix,
        capability: {
          runtime: committedRuntime,
          host: committedRuntime.host,
          electronMajorVersion: committedRuntime.electronMajorVersion,
          chromiumMajorVersion: committedRuntime.chromiumMajorVersion,
          lifecycle: committedLifecycle,
          directFile: Boolean(record.directFile),
          iosDirectFile: Boolean(record.iosDirectFile)
        }
      }) : Object.freeze({
        mode: record.sourceSnapshot.mediaSource == null ? 'unavailable' : 'media',
        allowMediaFallback: false,
        reason: 'rolling-capability-changed'
      });
      if (decision.mode !== 'rolling') {
        await this.disposeRollingTransport(transport);
        const selected = iosRemoteFile
          ? { mode: 'unavailable', allowMediaFallback: false, reason: decision.reason }
          : decision;
        return {
          ...record,
          metadata,
          decision: selected,
          committedMode: selected.mode,
          deferRollingFallbackUntilBoundary: reservationRole === 'next'
        };
      }
      return {
        ...record,
        sourceSnapshot: snapshot,
        metadata,
        decision,
        committedMode: 'rolling',
        rollingTransport: transport
      };
    } catch (error) {
      await this.disposeRollingTransport(transport);
      if (record.directFile) {
        if (iosRemoteFile && isStale?.()) return null;
        if (record.iosDirectFile && (iosRemoteFile ? error?.recognizedDsd : isProbeableDsdUrl(record.playableTrack))) {
          const dsd = await this.prepareDsdPlaybackDecisionRecord(record, isStale, reservationRole,
            rollingStartTimeSec, preparationOwner);
          if (dsd !== record) return dsd;
        }
        console.warn('Could not prepare native file audio:', error?.code ?? error?.name);
        if (iosRemoteFile) {
          return { ...record, decision: { mode: 'unavailable', allowMediaFallback: false, reason: 'native-file-unavailable' },
            committedMode: 'unavailable' };
        }
        return { ...record, decision: { mode: 'media', allowMediaFallback: false, reason: 'native-file-unavailable' },
          committedMode: 'media', deferRollingFallbackUntilBoundary: reservationRole === 'next' };
      }
      if (error?.code === 'wav-partial-decode-ineligible' && record.committedMode === 'media') {
        // A WAV filename qualifies for probing before its PCM layout is known.
        // Keep the playable media decision when the worker rules out this profile.
        return {
          ...record,
          decision: Object.freeze({ ...record.decision, rollingCandidate: false, rollingRejection: error.code }),
          deferRollingFallbackUntilBoundary: reservationRole === 'next'
        };
      }
      console.warn('[AudioContextManager] Rolling PCM candidate preparation failed:', error);
      return this.createPartialDecodeFallbackRecord(
        record,
        error,
        reservationRole,
        preparationOwner
      );
    }
  }

  reacquireCanonicalRollingPathSource(expectedSnapshot, expectedPath, snapshot) {
    if (snapshot !== expectedSnapshot ||
        snapshot?.canonicalIdentity !== expectedSnapshot?.canonicalIdentity ||
        snapshot?.byteLength !== expectedSnapshot?.byteLength ||
        snapshot?.mediaSource !== expectedPath || typeof expectedPath !== 'string') {
      throw new Error('Rolling PCM source identity no longer matches the candidate');
    }
    return this.loadElectronFileTrackData(expectedPath, expectedSnapshot.byteLength);
  }

  createRollingPcmTransport(
    reservationRole = 'candidate',
    preparationOwner = null,
    sourceReacquirer = null,
    channelCountHint = 2,
    directFile = false
  ) {
    let transport = null;
    transport = new RollingPcmTransport(this.audioPlayer.audioContext, {
      channelCountHint,
      reservationLedger: this.rollingReservationLedger,
      reservationRole,
      preparationOwner,
      sourceReacquirer,
      nativeFile: directFile ? this.audioManager.filePlayback : null,
      onEnded: () => this.handleRollingTrackEnded(transport),
      onFailure: failure => this.handleRollingTransportFailure(transport, failure)
    });
    if (directFile) {
      if (this.audioManager.isIOSCoreAudio) transport.sourceNode.nativeFileSource = true;
      transport.onNativeFileReservationRejected = () => {
        const scheduled = this.scheduledRollingTransition;
        if (scheduled?.transport !== transport) return;
        this.scheduledRollingTransition = null;
        this.rollbackPlayerSourceOwnership(scheduled.ownership);
      };
      transport.onNativeFileRecovery = frame => {
        if (this.rollingTransport === transport && !this.rollingSeekInFlight) {
          void this.seekRollingPcm(frame / transport.metadata.sampleRate * (transport.metadata.playbackSpeed ?? 1));
        }
      };
    }
    this.rollingTransports.add(transport);
    return transport;
  }

  supersedeRollingSeekCandidate() {
    this.rollingSeekRequestToken++;
    this.rollingSeekInFlight = null;
    const transport = this.rollingTransport;
    if (!transport || typeof transport.supersedePendingSeek !== 'function') {
      return Promise.resolve();
    }
    const hadPendingCandidate = transport.pendingSeek?.candidate != null;
    const cleanup = transport.supersedePendingSeek();
    return hadPendingCandidate ? this.trackRollingCleanup(cleanup) : Promise.resolve(cleanup);
  }

  releaseRollingPreparationOwnership(transport, preparationOwner = null) {
    if (!transport || (preparationOwner && transport.preparationOwner !== preparationOwner)) {
      return false;
    }
    transport.preparationOwner = null;
    return true;
  }

  disposeRollingPreparationsForOwner(preparationOwner) {
    if (!preparationOwner) return Promise.resolve();
    const cleanups = [];
    for (const preparation of this.dsdPreparations) {
      if (preparation.owner === preparationOwner) {
        preparation.controller.abort();
        cleanups.push(preparation.finished);
      }
    }
    for (const transport of [...this.rollingTransports]) {
      if (transport.preparationOwner === preparationOwner) {
        cleanups.push(this.disposeRollingTransport(transport));
      }
    }
    return cleanups.length > 0 ? Promise.all(cleanups).then(() => undefined) : Promise.resolve();
  }

  trackRollingCleanup(cleanup) {
    const prior = this.hasPendingRollingCleanup() ? this.rollingCleanupBarrier : null;
    const cleanupPromise = Promise.resolve(cleanup);
    const tracked = prior
      ? Promise.allSettled([prior, cleanupPromise]).then(() => undefined)
      : cleanupPromise.then(() => undefined, () => undefined);
    this.rollingCleanupPendingCount++;
    tracked.then(() => { this.rollingCleanupPendingCount--; });
    this.rollingCleanupBarrier = tracked;
    return tracked;
  }

  hasPendingRollingCleanup() {
    return this.rollingCleanupPendingCount > 0;
  }

  disposeRollingTransport(transport, { releaseSource = true } = {}) {
    if (!transport) return Promise.resolve();
    const existingCleanup = this.rollingTransportCleanupPromises.get(transport);
    if (existingCleanup) return existingCleanup;
    transport.preparationOwner = null;
    if (releaseSource && transport.sourceNode) this.releasePipelineSource(transport.sourceNode);
    this.rollingTransports.delete(transport);
    const cleanup = Promise.resolve(transport.dispose?.());
    const tracked = this.trackRollingCleanup(cleanup);
    this.rollingTransportCleanupPromises.set(transport, tracked);
    return tracked;
  }

  async disposeAllRollingTransports() {
    const cleanups = [];
    for (const preparation of this.dsdPreparations) {
      preparation.controller.abort();
      cleanups.push(preparation.finished);
    }
    for (const transport of [...this.rollingTransports]) {
      cleanups.push(this.disposeRollingTransport(transport));
    }
    await Promise.all(cleanups);
  }

  async waitForRollingCleanupBarrier() {
    let barrier;
    do {
      barrier = this.rollingCleanupBarrier;
      await barrier;
    } while (barrier !== this.rollingCleanupBarrier);
  }

  handleRollingTrackEnded(transport) {
    if (this.pendingPause || this.rollingTransport !== transport) return;
    if (this.commitScheduledRollingTransition(transport)) return;
    const deferred = this.nextBuffer;
    if (deferred?.decisionRecord?.deferRollingFallbackUntilBoundary === true) {
      this.rollingTransport = null;
      void this.disposeRollingTransport(transport).then(() => {
        if (this.nextBuffer === deferred) this.handleTrackEnded();
      });
      return;
    }
    this.handleTrackEnded();
  }

  handleRollingTransportFailure(transport, failure) {
    const d = failure?.diagnostics;
    recordDiagnosticEvent('rollingFailure', { message: failure?.reason, underruns: d?.underruns,
      staleMessages: d?.staleMessages, livePcmBytes: d?.livePcmBytes, queuedAudioBuffers: d?.queuedAudioBuffers,
      scheduledSourceNodes: d?.scheduledSourceNodes, prepared: d?.prepared, playing: d?.playing, failed: d?.failed,
      generation: d?.generation });
    const preparedNext = this.nextRollingTransport;
    if (preparedNext?.rollingTransport === transport || preparedNext?.transport === transport ||
        this.scheduledRollingTransition?.transport === transport) {
      if (transport.nativeFileEntry && this.scheduledRollingTransition?.transport === transport) {
        void this.clearNextTrackBuffer();
        return;
      }
      this.clearRollingNextAliases(transport);
      void this.disposeRollingTransport(transport);
      return;
    }
    if (this.rollingTransport !== transport) return;
    this.rollingLegacyFallbackLock = true;
    this.rollingFallbackLockTrack = this.getCurrentState()?.currentTrack ?? null;
    this.invalidatePendingPlaybackOperationsForStop();
    this.rollingTransport = null;
    this.clearBufferMonitoring();
    void this.disposeRollingTransport(transport);
    this.maintainSilentSource();
    this.updateState({
      isPlaying: false,
      isPaused: false,
      isStopped: true,
      isTransitioning: false,
      transitionType: null,
      playbackErrorTrack: this.currentPlaybackDecision?.playableTrack?.presentationTrack ??
        this.currentPlaybackDecision?.playableTrack ?? this.getCurrentState()?.currentTrack
    }, 'Rolling PCM playback failed');
    console.error('[AudioContextManager] Rolling PCM transport failed:', failure);
    window.uiManager?.setError?.('error.playbackCommandFailed', true);
  }

  createPlaybackRequestSnapshot(playableTrack, targetIndex = null) {
    const descriptor = this.createPlaybackSourceDescriptor(playableTrack);
    return Object.freeze({
      track: playableTrack.presentationTrack ?? playableTrack,
      playableTrack,
      descriptor,
      decisionRecord: this.createPlaybackDecisionRecord(
        playableTrack,
        descriptor,
        choosePlaybackMode(descriptor)
      ),
      targetIndex: this.normalizePlaylistIndex(targetIndex)
    });
  }

  needsTrackProviderResolution(track) {
    return Boolean(track?.provider) && !this.resolvedProviderTracks.has(track) &&
      !track.file && !track.path &&
      !(track.data instanceof ArrayBuffer) && !ArrayBuffer.isView(track.data);
  }

  async setupResolvedAudioElement(
    track,
    isStale = null,
    targetIndex = null,
    sourceGeneration = null,
    descriptor = null,
    alreadyResolved = false
  ) {
    const playableTrack = alreadyResolved ? track : await this.resolveTrackProvider(track);
    if (isStale?.()) return null;
    const playbackDescriptor = descriptor ?? this.createPlaybackSourceDescriptor(playableTrack);
    const previousObjectURL = this.currentObjectURL;
    if (!this.setupAudioElement(playableTrack, targetIndex, sourceGeneration, playbackDescriptor)) {
      this.clearActiveRegion();
      if (this.currentObjectURL && this.currentObjectURL !== previousObjectURL) {
        this.revokeCurrentObjectURL();
      }
      throw new Error('Invalid track: no file or path provided');
    }
    const setupObjectURL = this.currentObjectURL !== previousObjectURL
      ? this.currentObjectURL
      : null;
    if (hasPlaybackRegionDescriptor(playableTrack)) {
      const metadataReady = await this.waitForActiveRegionMetadata(this.activeSourceGeneration);
      if (isStale?.()) {
        if (setupObjectURL && this.currentObjectURL === setupObjectURL) {
          this.revokeCurrentObjectURL();
        }
        return null;
      }
      if (!metadataReady) {
        if (setupObjectURL && this.currentObjectURL === setupObjectURL) {
          this.revokeCurrentObjectURL();
        }
        const error = new Error('Playback region is outside the available media');
        error.code = 'mediaLoadFailed';
        throw error;
      }
    }
    return playableTrack;
  }

  async handleTrackLoadFailure(track, error, loadRequest = null, targetIndex = null) {
    const isStale = () => loadRequest && !this.isActiveLoadRequest(loadRequest);
    return this.completeTrackLoadFailure(error, error, isStale, targetIndex);
  }

  async completeTrackLoadFailure(error, originalError, isStale = () => false, failedIndex = null) {
    if (isStale()) return false;

    this.updateState({
      isTransitioning: false,
      transitionType: null,
      isPlaying: false,
      isPaused: false
    }, 'Track loading failed');

    const playbackManager = this.audioPlayer.playbackManager;
    if (error?.code === 'alacRequiresMacDesktop') {
      this.reportPlaybackSourceFailure(error);
      return false;
    }
    if (playbackManager?.catalogSequence) {
      await playbackManager.recoverCatalogTrackLoadFailure(error, failedIndex);
      return false;
    }

    window.uiManager?.setError?.('error.playbackCommandFailed', true);
    if (playbackManager?.playlist?.length > 1) {
      await playbackManager.playNext(false, {
        allowDuringTransition: true,
        ignoreRepeatOne: true,
        failedIndex: this.normalizePlaylistIndex(failedIndex)
      });
    }
    return false;
  }

  shouldUseElectronFileRead(path) {
    const integration = window.electronIntegration;
    const isElectron = integration?.isElectronEnvironment?.() || integration?.isElectron === true;
    return !!window.electronAPI && !!isElectron && isLocalFilePath(path);
  }

  /**
   * Load an Electron local file path into an owned, bounded ArrayBuffer.
   */
  async loadElectronFileTrackData(path, expectedByteLength = null) {
    if (typeof window.electronAPI?.readFileBytes !== 'function') {
      throw new Error('Failed to load local track: Electron file byte reader is unavailable');
    }
    try {
      const bytes = await window.electronAPI.readFileBytes(path, expectedByteLength);
      if (bytes instanceof ArrayBuffer) return bytes;
      if (ArrayBuffer.isView(bytes)) {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      throw new Error('Electron file byte reader returned invalid data');
    } catch (error) {
      throw error;
    }
  }

  /**
   * Prepare next track buffer considering repeat mode
   */
  async prepareNextTrackBufferWithRepeatMode() {
    if (!this.isGaplessPlaybackEnabled()) {
      this.clearNextTrackBuffer();
      return;
    }
    if (!this.audioPlayer.playbackManager) return;
    const playbackManager = this.audioPlayer.playbackManager;
    if (typeof playbackManager.preparePlannedAutomaticMove === 'function') {
      const state = this.getCurrentState();
      const requestToken = this.nextBufferRequestToken;
      const plan = await playbackManager.preparePlannedAutomaticMove(state?.currentTrack ?? null);
      if (requestToken !== this.nextBufferRequestToken) return;
      if (!plan) {
        this.clearNextTrackBuffer();
        return;
      }
      await this.prepareNextTrackBufferForTrack(plan.nextTrack, plan.nextOrdinal, plan);
      return;
    }

    const currentIndex = this.audioPlayer.stateManager.getCurrentTrackIndex();
    const playlist = playbackManager.playlist;
    const state = this.getCurrentState();
    const repeatMode = state?.repeatMode || 'OFF';
    
    let nextIndex = currentIndex + 1;
    if (nextIndex >= playlist.length) {
      if (repeatMode === 'ALL') {
        nextIndex = 0;
      } else {
        return;
      }
    }
    
    const nextTrack = playlist[nextIndex];
    if (nextTrack) {
      await this.prepareNextTrackBufferForTrack(nextTrack, nextIndex);
    }
  }
  
  /**
   * Prepare buffer for a specific track
   */
  async prepareNextTrackBufferForTrack(track, targetIndex = null, automaticMovePlan = null) {
    if (!track) return;
    const request = this.beginNextBufferRequest(track, targetIndex);
    let buffer = null;
    
    try {
      const isStale = () => !this.isActiveNextBufferRequest(request);
      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      if (isStale()) return;
      const planSnapshot = automaticMovePlan?.preparedRequest ?? null;
      let playableTrack = planSnapshot?.playableTrack ?? this.resolveTrackProvider(track);
      if (playableTrack instanceof Promise) playableTrack = await playableTrack;
      if (isStale()) return;
      // Warm the cache during decoding. A catalog refresh may replace it before scheduling.
      this.readPlaybackReplayGain(playableTrack);
      const descriptor = planSnapshot?.descriptor ?? this.createPlaybackSourceDescriptor(playableTrack);
      let decisionRecord = planSnapshot?.decisionRecord?.committedMode === 'rolling'
        ? planSnapshot.decisionRecord
        : this.preparePlaybackDecisionRecord(
            playableTrack,
            descriptor,
            isStale,
            'next',
            null,
            request
          );
      if (decisionRecord instanceof Promise) decisionRecord = await decisionRecord;
      if (!decisionRecord || isStale()) return;
      if (decisionRecord.sourceSnapshot?.dsd) playableTrack = decisionRecord.playableTrack;
      const prepareBuffer = decisionRecord.committedMode === 'buffer' && !decisionRecord.deferRollingFallbackUntilBoundary;
      if (prepareBuffer) {
        try {
          buffer = await this.prepareTrackBuffer(playableTrack, isStale, true, descriptor, decisionRecord);
        } catch (error) {
          if (!decisionRecord.decision.allowMediaFallback || isStale()) throw error;
          decisionRecord.committedMode = 'media';
          decisionRecord.mediaFallbackLocked = true;
        }
        if (isStale()) return;
      }
      // Read the current preference only after asynchronous preparation, before publishing or scheduling.
      const replayGain = this.readPlaybackReplayGain(playableTrack);
      if (replayGain) {
        // The next source may be created ahead of the boundary below, so its factor must be known first.
        this.rememberReplayGain(await replayGain, track, playableTrack);
        if (isStale()) return;
      }
      if (decisionRecord.deferRollingFallbackUntilBoundary === true) {
        this.nextBuffer = {
          buffer: null,
          track,
          playableTrack,
          descriptor,
          decisionRecord,
          automaticMovePlan,
          targetIndex: request.targetIndex,
          requestToken: request.token
        };
        return;
      }
      if (decisionRecord.committedMode === 'rolling') {
        if (decisionRecord.rollingTransport?.failed ||
            decisionRecord.rollingTransport?.disposed) return;
        this.releaseRollingPreparationOwnership(decisionRecord.rollingTransport, request);
        const preparedRolling = {
          buffer: null,
          track,
          playableTrack,
          descriptor,
          decisionRecord,
          rollingTransport: decisionRecord.rollingTransport,
          automaticMovePlan,
          targetIndex: request.targetIndex,
          requestToken: request.token
        };
        this.nextBuffer = preparedRolling;
        this.nextRollingTransport = preparedRolling;
        if (!this.schedulePreparedRollingTransition(preparedRolling)) {
          // A healthy prepared next remains available for a non-gapless
          // transition; only a failed transport is terminally cancelled here.
          if (decisionRecord.rollingTransport.failed) this.clearNextTrackBuffer();
        }
        return;
      }
      if (decisionRecord.committedMode !== 'buffer') {
        if (prepareBuffer || (automaticMovePlan &&
            this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(automaticMovePlan) === true)) {
          this.nextBuffer = {
            buffer: null,
            track,
            playableTrack,
            descriptor,
            decisionRecord,
            automaticMovePlan,
            targetIndex: request.targetIndex,
            requestToken: request.token
          };
        }
        return;
      }
      const planIsCurrent = automaticMovePlan
        ? this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(automaticMovePlan) === true
        : this.isExpectedNextBufferRequest(request);
      if (!buffer || !this.isActiveNextBufferRequest(request) || !planIsCurrent) return;
      this.nextBuffer = {
        buffer,
        track,
        playableTrack,
        descriptor,
        decisionRecord,
        automaticMovePlan,
        targetIndex: request.targetIndex,
        requestToken: request.token
      };
      this.schedulePreparedBufferTransition(this.nextBuffer);
    } catch (error) {
      if (this.isActiveNextBufferRequest(request)) {
        console.warn('[AudioContextManager] Next track buffer preparation failed:', error);
        if (error?.code === 'alacRequiresMacDesktop') this.reportPlaybackSourceFailure(error);
      }
    } finally {
      if (buffer !== this.nextBuffer?.buffer) this.releasePartialDecodeBufferReservation(buffer, this.currentBuffer);
    }
  }

  schedulePreparedBufferTransition(prepared, startAtEnded = false) {
    const plan = prepared?.automaticMovePlan;
    const playbackManager = this.audioPlayer.playbackManager;
    const state = this.getCurrentState();
    const audioContext = this.audioPlayer.audioContext;
    if (!prepared?.buffer || !plan || !audioContext || !this.currentBufferSource ||
        state?.playbackMode !== 'bufferSource' || state.isPlaying !== true ||
        state.isPaused === true || state.isStopped === true ||
        playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true) {
      return false;
    }

    const boundaryTime = startAtEnded
      ? audioContext.currentTime
      : this.bufferStartTime + this.bufferDuration;
    if (!Number.isFinite(boundaryTime) || (!startAtEnded && boundaryTime <= audioContext.currentTime)) {
      return false;
    }

    this.cancelScheduledBufferTransition();
    const source = audioContext.createBufferSource();
    const scheduled = {
      source,
      oldSource: this.currentBufferSource,
      buffer: prepared.buffer,
      track: prepared.playableTrack ?? prepared.track,
      descriptor: prepared.descriptor,
      decisionRecord: prepared.decisionRecord,
      plan,
      boundaryTime,
      committed: false,
      cancelled: false,
      instanceId: null,
      sourceGeneration: ++this.sourceGenerationSequence
    };
    source.buffer = prepared.buffer;
    this.preparePlaybackSource(source, scheduled.track);
    source.onended = () => {
      this.releasePipelineSource(source);
      if (scheduled.cancelled) return;
      if (!scheduled.committed) {
        if (!this.commitScheduledBufferTransition(scheduled)) return;
      }
      const currentState = this.getCurrentState();
      if (this.currentBufferSource === source &&
          this.currentInstanceId === scheduled.instanceId &&
          !currentState?.isTransitioning && !currentState?.isStopped) {
        this.handleTrackEnded();
      }
    };

    try {
      if (!this.connectScheduledBufferSource(source) ||
          playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true ||
          (!startAtEnded && boundaryTime <= audioContext.currentTime)) {
        throw new Error('scheduled-buffer-transition-stale');
      }
      source.start(startAtEnded ? 0 : boundaryTime);
      this.scheduledBufferTransition = scheduled;
      this.notifyStreamBoundary(boundaryTime);
      return startAtEnded ? this.commitScheduledBufferTransition(scheduled) : true;
    } catch (error) {
      scheduled.cancelled = true;
      source.onended = null;
      this.releasePipelineSource(source, true);
      return false;
    }
  }

  schedulePreparedRollingTransition(prepared) {
    const plan = prepared?.automaticMovePlan;
    const transport = prepared?.rollingTransport;
    const current = this.rollingTransport;
    const state = this.getCurrentState();
    // A seek still in flight re-anchors the current transport once its
    // candidate is adopted, so the present anchor cannot place the boundary.
    // Declining keeps the prepared next held; the post-adoption rearm reserves
    // the boundary exactly once from the adopted anchor. The manager marker
    // covers the cleanup waits that precede the transport's own pendingSeek.
    if (!plan || !transport?.prepared || transport.failed || transport.disposed ||
        !current?.playing || current.failed || current.disposed || current.pendingSeek != null ||
        this.rollingSeekInFlight === current ||
        state?.playbackMode !== 'rollingPcm' || state?.isPlaying !== true ||
        this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true ||
        typeof transport.canPromoteReservation !== 'function' ||
        !transport.canPromoteReservation(current)) {
      return false;
    }
    if (Boolean(transport.nativeFile) !== Boolean(current.nativeFile)) return false;
    const direct = Boolean(current.nativeFile);
    this.preparePlaybackSource(transport.sourceNode, prepared.playableTrack ?? prepared.track);
    if (!this.privatePipelineSourceGates.has(transport.sourceNode) &&
        !this.connectPrivatePipelineSource(transport.sourceNode)) return false;
    const boundaryTime = direct ? null : current.anchorContextTime +
      (current.metadata.totalFrames - current.anchorFrame) / current.metadata.sampleRate;
    const ownership = this.preparePlayerSourceOwnership();
    if (!ownership) return false;
    if (direct) this.applyNativeFileGain(transport);
    if ((!direct && (!Number.isFinite(boundaryTime) || boundaryTime <= this.audioPlayer.audioContext.currentTime)) ||
        transport.failed || !this.setPrivatePipelineSourceMuted(transport.sourceNode, false) ||
        !this.ensurePipelineSourceConnected(transport.sourceNode) ||
        !transport.activate(direct ? { frame: 0, nextAfter: current } : { when: boundaryTime, frame: 0 })) {
      this.rollbackPlayerSourceOwnership(ownership);
      return false;
    }
    this.scheduledRollingTransition = {
      current,
      transport,
      prepared,
      plan,
      boundaryTime,
      ownership
    };
    if (!direct) this.notifyStreamBoundary(boundaryTime);
    return true;
  }

  commitScheduledRollingTransition(current) {
    const scheduled = this.scheduledRollingTransition;
    if (!scheduled || scheduled.current !== current || current.failed || current.disposed ||
        scheduled.transport.failed || scheduled.transport.disposed ||
        this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(scheduled.plan) !== true) {
      if (scheduled?.transport && scheduled.transport !== this.rollingTransport) {
        this.clearRollingNextAliases(scheduled.transport);
        void this.disposeRollingTransport(scheduled.transport);
      }
      return false;
    }
    const { transport, prepared, plan, boundaryTime } = scheduled;
    const ownership = scheduled.ownership;
    if (!ownership) return false;
    if (!transport.promoteReservation(current)) {
      this.clearRollingNextAliases(transport);
      void this.disposeRollingTransport(transport);
      return false;
    }
    const managedSource = this.getPipelineSourceNode(transport.sourceNode);
    this.commitPlayerSourceOwnership(managedSource, ownership);
    // Released before the alias cleanup, which would otherwise roll back the committed ownership and cancel
    // the reached boundary as an undone reservation.
    this.scheduledRollingTransition = null;
    this.clearRollingNextAliases(transport);
    this.rollingTransport = transport;
    this.commitPlaybackDecision(prepared.decisionRecord);
    this.activeSourceGeneration = ++this.sourceGenerationSequence;
    void this.disposeRollingTransport(current);
    const statePatch = {
      ...(prepared.decisionRecord?.sourceSnapshot?.dsd ? { currentTrack: prepared.playableTrack } : {}),
      playbackErrorTrack: null,
      currentTrackDuration: transport.metadata.durationSec,
      currentTrackPosition: 0,
      playbackMode: 'rollingPcm',
      currentBuffer: null,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      isTransitioning: false,
      transitionType: null,
      bufferStartTime: boundaryTime ?? this.audioPlayer.audioContext.currentTime,
      bufferDuration: transport.metadata.durationSec
    };
    if (!this.audioPlayer.playbackManager.commitPlannedAutomaticMove(plan, statePatch)) {
      this.handleRollingTransportFailure(transport, { reason: 'promotion-plan-stale' });
      return false;
    }
    this.nextBuffer = null;
    this.activeNextBufferRequest = null;
    this.setupBufferMonitoring();
    this.loadMetadata(prepared.playableTrack, null, prepared.targetIndex);
    void this.prepareNextTrackBufferWithRepeatMode();
    return true;
  }

  commitScheduledBufferTransitionForSource(source) {
    const scheduled = this.scheduledBufferTransition;
    if (!scheduled || scheduled.oldSource !== source) return false;
    return this.commitScheduledBufferTransition(scheduled);
  }

  commitScheduledBufferTransition(scheduled = this.scheduledBufferTransition) {
    const playbackManager = this.audioPlayer.playbackManager;
    if (!scheduled || scheduled !== this.scheduledBufferTransition ||
        scheduled.cancelled || scheduled.committed ||
        playbackManager?.isPlannedAutomaticMoveCurrent?.(scheduled.plan) !== true) {
      return false;
    }

    const previousSource = scheduled.oldSource;
    scheduled.instanceId = this.advancePlaybackInstanceToken();
    this.currentBuffer = scheduled.buffer;
    this.currentBufferSource = scheduled.source;
    this.commitPlaybackDecision(scheduled.decisionRecord ?? null);
    this.activeSourceGeneration = scheduled.sourceGeneration;
    this.bufferStartTime = scheduled.boundaryTime;
    this.bufferDuration = scheduled.buffer.duration;

    const committed = playbackManager.commitPlannedAutomaticMove(scheduled.plan, {
      currentBuffer: scheduled.buffer,
      nextBuffer: null,
      currentTrackDuration: scheduled.buffer.duration,
      currentTrackPosition: 0,
      playbackMode: 'bufferSource',
      currentInstanceId: scheduled.instanceId,
      playbackInstanceId: scheduled.instanceId,
      bufferStartTime: scheduled.boundaryTime,
      bufferDuration: scheduled.buffer.duration
    });
    if (!committed) {
      scheduled.cancelled = true;
      scheduled.source.onended = null;
      this.releasePipelineSource(scheduled.source, true);
      this.scheduledBufferTransition = null;
      return false;
    }

    scheduled.committed = true;
    this.scheduledBufferTransition = null;
    this.nextBuffer = null;
    this.activeNextBufferRequest = null;
    if (!this.getUseInputWithPlayer()) {
      this.setManagedSourceNode(this.getPipelineSourceNode(scheduled.source));
    }
    if (previousSource && previousSource !== scheduled.source) {
      previousSource.onended = null;
      this.releasePipelineSource(previousSource);
    }
    this.loadMetadata(scheduled.track, null, scheduled.plan.nextOrdinal);
    this.announceFiniteStreamEnd();
    this.prepareNextTrackBufferWithRepeatMode();
    return true;
  }

  cancelScheduledBufferTransition() {
    const scheduled = this.scheduledBufferTransition;
    if (!scheduled) return false;
    this.scheduledBufferTransition = null;
    this.notifyStreamBoundary(null);
    scheduled.cancelled = true;
    scheduled.source.onended = null;
    this.releasePipelineSource(scheduled.source, true);
    return true;
  }

  resetScheduledRollingTransition() {
    const scheduled = this.scheduledRollingTransition;
    if (!scheduled) return false;
    this.clearRollingNextAliases(scheduled.transport);
    void this.disposeRollingTransport(scheduled.transport);
    return true;
  }

  // Start reservations and finite ends are independent: cancelling the next track
  // must not cancel the current track's final analyzer delivery.
  notifyStreamBoundary(time) {
    if (time === undefined) {
      this.audioManager.flushFeed?.();
      time = this.audioPlayer.audioContext?.currentTime;
    }
    const sampleRate = this.audioPlayer.audioContext?.sampleRate;
    if (!sampleRate) return;
    this.audioManager.broadcastToActiveWorklets({
      type: 'streamBoundary',
      frame: time === null ? null : Math.round(time * sampleRate)
    });
  }

  cancelPendingHarmonyMediaSeek(element = this.pendingHarmonyMediaSeek?.element) {
    const pending = this.pendingHarmonyMediaSeek;
    if (!pending || pending.element !== element) return;
    this.pendingHarmonyMediaSeek = null;
    element.removeEventListener('seeked', pending.complete);
  }

  notifyHarmonyWhenMediaSeekCompletes(element) {
    if (!element.seeking) {
      this.notifyHarmonySeek();
      return;
    }
    const pending = { element, generation: this.activeSourceGeneration, complete: null };
    pending.complete = () => {
      if (this.pendingHarmonyMediaSeek !== pending) return;
      if (this.audioPlayer.audioElement !== element || this.activeSourceGeneration !== pending.generation) {
        this.cancelPendingHarmonyMediaSeek(element);
        return;
      }
      // A previous seeked event can arrive while the replacement seek is still in flight.
      if (element.seeking) return;
      this.cancelPendingHarmonyMediaSeek(element);
      this.notifyHarmonySeek();
    };
    this.pendingHarmonyMediaSeek = pending;
    element.addEventListener('seeked', pending.complete);
  }

  notifyHarmonySeek(time = this.audioPlayer.audioContext?.currentTime, direct = false) {
    const sampleRate = this.audioPlayer.audioContext?.sampleRate;
    if (!sampleRate || !Number.isFinite(time)) return;
    this.audioManager.broadcastToActiveWorklets({
      type: 'streamBoundary',
      harmonyFrame: Math.round(time * sampleRate),
      ...(direct ? { direct: true } : {})
    });
  }

  announceFiniteStreamEnd() {
    const context = this.audioPlayer.audioContext;
    const state = this.getCurrentState();
    if (!context?.sampleRate || !state?.isPlaying || state.isPaused || state.isStopped) return;
    let endTime;
    if (state.playbackMode === 'bufferSource' && this.currentBufferSource) {
      endTime = this.bufferStartTime + this.bufferDuration;
    } else if (state.playbackMode === 'rollingPcm') {
      const transport = this.rollingTransport;
      if (!transport?.playing || !transport.metadata || transport.nativeFile) return;
      endTime = transport.anchorContextTime +
        (transport.metadata.totalFrames - transport.anchorFrame) / transport.metadata.sampleRate;
    } else if (state.playbackMode === 'audioElement') {
      const element = this.audioPlayer.audioElement;
      if (!element || element === this.waitingAudioElement || element.paused || !(element.playbackRate > 0)) return;
      const mediaEnd = getRegionEndTime(this.activeRegion?.region) ?? element.duration;
      const remaining = mediaEnd - element.currentTime;
      // HTML media exposes a media-time anchor, not its physical source frame.
      // Keep an announced endpoint when an ended/timer callback arrives late.
      if (!(remaining > 0)) return;
      endTime = context.currentTime + remaining / element.playbackRate;
    }
    if (!Number.isFinite(endTime)) return;
    const endFrame = Math.round(endTime * context.sampleRate);
    if (endFrame === this.finiteStreamEndFrame) return;
    this.finiteStreamEndFrame = endFrame;
    this.audioManager.broadcastToActiveWorklets({ type: 'streamBoundary', endFrame });
  }

  cancelFiniteStreamEnd() {
    const context = this.audioPlayer.audioContext;
    if (this.finiteStreamEndFrame === null || !context?.sampleRate) return;
    // A due source end may still be travelling through analyzer input delay.
    if (this.finiteStreamEndFrame <= Math.round(context.currentTime * context.sampleRate)) return;
    this.finiteStreamEndFrame = null;
    this.audioManager.broadcastToActiveWorklets({ type: 'streamBoundary', endFrame: null });
  }
  
  /**
   * Get next track
   */
  getNextTrack() {
    if (this.audioPlayer.stateManager) {
      return this.audioPlayer.stateManager.getNextTrack();
    }
    
    if (!this.audioPlayer.playbackManager || !this.audioPlayer.playbackManager.playlist) {
      return null;
    }
    
    const currentIndex = this.audioPlayer.stateManager.getCurrentTrackIndex();
    const playlist = this.audioPlayer.playbackManager.playlist;
    
    let repeatMode = 'OFF';
    if (this.audioPlayer.stateManager) {
      const state = this.audioPlayer.stateManager.getStateSnapshot();
      repeatMode = state?.repeatMode || 'OFF';
    }
    
    let nextIndex = currentIndex + 1;
    if (nextIndex >= playlist.length) {
      if (repeatMode === 'ALL') {
        nextIndex = 0;
      } else {
        return null;
      }
    }
    
    return playlist[nextIndex] || null;
  }
  
  // ===== TRANSITION METHODS =====
  
  /**
   * Transition to next track
   */
  async transitionToNextTrack(
    nextTrack,
    targetIndex = null,
    userInitiated = true,
    preparedRequest = null,
    automaticMovePlan = null,
    transitionOptions = null
  ) {
    if (userInitiated) { this.cancelVideoNaturalEnd(); this.midiNaturalTail = false; }
    const nextTrackIndex = this.getTrackIndexForPlaybackEntry(nextTrack, targetIndex, -1);
    const plan = automaticMovePlan ?? preparedRequest?.automaticMovePlan ?? null;
    if (!plan) this.invalidateAutomaticMoveForManualCommand();
    const transitionRequest = this.beginTransitionRequest(nextTrack, nextTrackIndex);
    this.updateState({
      isTransitioning: true,
      transitionType: 'seamless'
    }, 'Transition started');
    let prepared = null;
    
    try {
      if (this.hasPendingRollingCleanup()) await this.waitForRollingCleanupBarrier();
      if (!this.isActiveTransitionRequest(transitionRequest)) return false;
      let preparedNextTrack = plan ? preparedRequest : null;
      if (plan && !preparedNextTrack) {
        preparedNextTrack = this.consumePreparedNextForTrack(nextTrack, nextTrackIndex);
      } else if (plan && this.nextBuffer === preparedNextTrack) {
        this.nextBuffer = null;
        this.activeNextBufferRequest = null;
      }
      const isStale = () => transitionOptions?.signal?.aborted === true ||
        !this.isActiveTransitionRequest(transitionRequest) ||
        (plan && this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true);
      prepared = await this.prepareTrackTransitionRequest(
        nextTrack,
        nextTrackIndex,
        isStale,
        preparedNextTrack,
        plan,
        transitionRequest
      );
      if (!prepared || isStale()) {
        return this.handBackAbandonedAutomaticMove(plan, transitionRequest, transitionOptions);
      }
      transitionOptions?.onStage?.('mediaReady');
      const activated = await this.activatePreparedTrackTransition(
        prepared,
        transitionRequest,
        userInitiated,
        plan,
        transitionOptions
      );
      if (activated === false && isStale()) {
        return this.handBackAbandonedAutomaticMove(plan, transitionRequest, transitionOptions);
      }
      if (activated === false) {
        if (plan) {
          const error = new Error('Prepared automatic transition could not be activated');
          await this.completeTrackLoadFailure(error, error, isStale, nextTrackIndex);
        } else {
          this.updateState({
            isTransitioning: false,
            transitionType: null
          }, 'Prepared track transition was not activated');
        }
      }
      return activated;
      
    } catch (error) {
      console.error('[AudioContextManager] Transition failed:', error);
      if (error?.localPlaybackSourceFailure &&
          (!this.isActiveTransitionRequest(transitionRequest) || transitionOptions?.signal?.aborted === true ||
           (plan && this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true))) {
        return this.handBackAbandonedAutomaticMove(plan, transitionRequest, transitionOptions);
      }
      if (this.isActiveTransitionRequest(transitionRequest)) {
        this.updateState({
          isTransitioning: false,
          transitionType: null
        }, 'Transition failed');
        if (error?.localPlaybackSourceFailure) this.reportPlaybackSourceFailure(error);
      }
      throw error;
    } finally {
      this.releasePartialDecodeBufferReservation(prepared?.buffer, this.currentBuffer);
      if (this.isActiveTransitionRequest(transitionRequest)) this.convergePlaybackSpeedBackend();
    }
  }

  // An automatic move starts only at a track or region end. If it stops
  // before committing while its transition still owns the transport (no
  // pause, stop or manual command superseded it), the end is handed back to
  // the ordinal path so playback never stays parked mid-transition.
  handBackAbandonedAutomaticMove(plan, transitionRequest, transitionOptions) {
    if (!plan || transitionOptions?.signal?.aborted === true ||
        !this.isActiveTransitionRequest(transitionRequest)) {
      return false;
    }
    const playbackManager = this.audioPlayer.playbackManager;
    const reason = playbackManager?.getAutomaticMoveStaleReason?.(plan) ?? 'not-prepared';
    if (reason === 'committed') return false;
    console.warn('[AudioContextManager] Automatic move stopped before it committed:', reason);
    this.invalidatePendingTransitionRequests();
    this.updateState({
      isTransitioning: false,
      transitionType: null
    }, 'Automatic move handed back');
    playbackManager?.onTrackEnded?.();
    return false;
  }

  async prepareTrackTransitionRequest(
    track,
    targetIndex,
    isStale,
    preparedRequest,
    plan,
    preparationOwner = null
  ) {
    let buffer = preparedRequest?.buffer ?? null;
    let prepared = null;
    try {
      const planSnapshot = plan?.preparedRequest ?? null;
      let playableTrack = preparedRequest?.playableTrack ?? planSnapshot?.playableTrack ??
        this.resolveTrackProvider(track);
      if (playableTrack instanceof Promise) playableTrack = await playableTrack;
      if (isStale() || !playableTrack) return null;
      this.readPlaybackReplayGain(playableTrack);
      const descriptor = preparedRequest?.descriptor ?? planSnapshot?.descriptor ??
        this.createPlaybackSourceDescriptor(playableTrack);
      let decisionRecord = preparedRequest?.decisionRecord ?? planSnapshot?.decisionRecord ??
        this.preparePlaybackDecisionRecord(
          playableTrack,
          descriptor,
          isStale,
          'candidate',
          null,
          preparationOwner
        );
      if (decisionRecord instanceof Promise) decisionRecord = await decisionRecord;
      if (!decisionRecord || isStale()) return null;
      if (decisionRecord.committedMode === 'dsd') {
        decisionRecord = await this.prepareDsdPlaybackDecisionRecord(decisionRecord, isStale,
          'candidate', null, preparationOwner);
        if (!decisionRecord || isStale()) return null;
      }
      if (decisionRecord.sourceSnapshot?.dsd) playableTrack = decisionRecord.playableTrack;
      let midiTimeline = preparedRequest?.midiTimeline ?? null;
      if (decisionRecord.committedMode === 'midi' && !midiTimeline) {
        midiTimeline = await this.prepareMidiTrack(playableTrack, descriptor, isStale);
        if (!midiTimeline || isStale()) return null;
      }

      if (decisionRecord.committedMode === 'unavailable') {
        throw new Error('Playback source is unavailable');
      }
      if (decisionRecord.committedMode === 'buffer' && !buffer) {
        try {
          buffer = await this.prepareTrackBuffer(
            playableTrack,
            isStale,
            true,
            descriptor,
            decisionRecord
          );
        } catch (error) {
          if (!decisionRecord.decision.allowMediaFallback || decisionRecord.mediaFallbackLocked === true) {
            throw error;
          }
          decisionRecord.committedMode = 'media';
          decisionRecord.mediaFallbackLocked = true;
        }
      }
      const replayGain = this.readPlaybackReplayGain(playableTrack);
      if (replayGain) this.rememberReplayGain(await replayGain, track, playableTrack);
      if (isStale()) return null;
      prepared = {
        track,
        playableTrack,
        descriptor,
        decisionRecord,
        buffer,
        rollingTransport: decisionRecord.rollingTransport,
        midiTimeline,
        automaticMovePlan: plan,
        targetIndex
      };
      return prepared;
    } finally {
      if (!prepared) this.releasePartialDecodeBufferReservation(buffer, this.currentBuffer);
    }
  }

  async activatePreparedTrackLoad(prepared, loadRequest, isStale) {
    let candidate = null;
    try {
      candidate = await this.prepareTransitionCandidate(prepared, loadRequest.sourceGeneration, isStale);
      if (!candidate || isStale()) return false;
      if (!this.commitPreparedTrackCandidate(candidate, prepared, null, isStale, false)) return false;
      this.notifyStreamBoundary();
      return true;
    } finally {
      candidate?.mediaObservation?.dispose();
      if (candidate && !candidate.committed) this.cleanupPreparedTransitionCandidate(candidate);
    }
  }

  async activatePreparedTrackTransition(
    prepared,
    transitionRequest,
    userInitiated,
    plan,
    transitionOptions = null
  ) {
    const isStale = () => transitionOptions?.signal?.aborted === true ||
      !this.isActiveTransitionRequest(transitionRequest) ||
      (plan && this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true);
    const resumed = await this.resumePlaybackAudioContext(userInitiated);
    if (this.audioPlayer.stateRestored) await this.audioPlayer.stateRestored;
    if (!resumed || isStale()) return false;

    let candidate = null;
    let stage = null;
    let mediaStart = null;
    let midiHandoff = null;
    try {
      candidate = await this.prepareTransitionCandidate(prepared, transitionRequest.sourceGeneration, isStale);
      if (candidate?.mode === 'midi' &&
        !await this.prepareMidiInstruments(() => !isStale(), { waitForSelectedBank: true })) return false;
      if (!candidate || isStale()) return false;
      transitionOptions?.onStage?.('activation');
      stage = await this.stagePlaybackActivation(
        candidate.backend,
        transitionRequest.sourceGeneration,
        0,
        prepared
      );
      if (isStale()) return false;
      if (candidate.mediaObservation?.failure) throw candidate.mediaObservation.failure;

      if (candidate.mode === 'bufferSource') {
        candidate.startTime = this.audioPlayer.audioContext.currentTime;
        candidate.source.start(candidate.startTime);
      } else if (candidate.mode === 'audioElement') {
        transitionOptions?.onStage?.('mediaStart');
        mediaStart = this.startMediaElementPlayback(candidate.element, {
          ...(transitionOptions ?? {}),
          isCurrent: () => !isStale(),
          forcePauseOnLateResolution: true
        });
        await mediaStart.finished;
      }
      if (isStale() || candidate.ended === true || candidate.element?.error ||
          candidate.mediaObservation?.failure || mediaStart?.failed) return false;

      const prepare = async () => {
        if (candidate.mode !== 'midi') return;
        midiHandoff = { timeline: this.midiTimeline, source: this.midiSource,
          position: this.getCurrentMidiTime(), playing: this.midiPlaying === true,
          descriptors: this.captureMidiInstrumentDescriptors() };
        const preparation = this.prepareMidiTransport(0, () => !isStale(), candidate.timeline,
          { preservePresentation: true });
        midiHandoff.generation = this.midiGeneration;
        midiHandoff.preparation = this.midiPreparation;
        candidate.midiPreparedGeneration = this.midiGeneration;
        if (!await preparation || isStale()) throw new Error('MIDI transition preparation was superseded');
      };
      const commit = () => {
        if (!this.commitPreparedTrackCandidate(candidate, prepared, plan, isStale, true)) {
          throw new Error('Prepared track candidate commit was rejected');
        }
        this.notifyStreamBoundary();
        return true;
      };
      if (stage) {
        const result = await this.audioManager.activateStagedAudioCandidate(stage, {
          acquire: () => candidate,
          isCandidateCurrent: value => value === candidate && !candidate.cleaned && !isStale() &&
            candidate.ended !== true && candidate.element?.ended !== true &&
            !candidate.element?.error &&
            mediaStart?.failed !== true &&
            (candidate.mode !== 'rollingPcm' ||
              (candidate.transport?.prepared === true && !candidate.transport.failed &&
                !candidate.transport.disposed)) &&
            this.isPipelineSourceConnected(candidate.source),
          prepare,
          commit,
          cleanup: () => this.cleanupPreparedTransitionCandidate(candidate)
        });
        return result.activated === true && candidate.committed === true;
      }
      await prepare();
      return commit();
    } catch (error) {
      if (!isStale()) {
        console.error('[AudioContextManager] Prepared track transition failed:', error);
      }
      if (transitionOptions?.throwOnError === true && error?.mediaStartFailure === true && !isStale()) {
        throw error;
      }
      return false;
    } finally {
      mediaStart?.dispose();
      candidate?.mediaObservation?.dispose();
      if (candidate && !candidate.committed) this.cleanupPreparedTransitionCandidate(candidate);
      this.releasePlaybackActivationStage(stage);
      // A cancelled handoff may restore its previous song only while it still
      // owns the native generation. A newer play/seek/stop always wins.
      if (midiHandoff && !candidate?.committed && this.midiGeneration === midiHandoff.generation &&
          this.midiTimeline === midiHandoff.timeline && this.midiSource === midiHandoff.source) {
        let generation = this.midiGeneration;
        const current = () => this.midiGeneration === generation &&
          this.midiTimeline === midiHandoff.timeline && this.midiSource === midiHandoff.source;
        if (midiHandoff.timeline) {
          if (midiHandoff.preparation?.reprepared) this.postMidiTransport(false, midiHandoff.position,
            { mode: 'pause', generation, timeline: midiHandoff.timeline, preservePresentation: true });
          const restored = !midiHandoff.preparation?.reprepared ||
            await this.restoreMidiInstrumentDescriptors(midiHandoff.descriptors, current);
          if (restored && current()) {
            const restore = this.prepareMidiTransport(midiHandoff.position, current, midiHandoff.timeline);
            generation = this.midiGeneration;
            if (await restore && current() && midiHandoff.playing) this.startPreparedMidiTransport();
          } else if (current()) {
            this.midiPlaying = false;
            this.midiPosition = midiHandoff.position;
            this.clearBufferMonitoring();
            this.updateState({ isPlaying: false, isPaused: !this.getCurrentState()?.isStopped,
              currentTrackPosition: midiHandoff.position }, 'MIDI instrument restoration failed');
            window.uiManager?.setError?.('sfzPlayer.error.prepare', true);
          }
        } else {
          this.postMidiTransport(false, 0, { timeline: null });
        }
      }
    }
  }

  async prepareTransitionCandidate(prepared, sourceGeneration, isStale) {
    if (prepared.decisionRecord.committedMode === 'midi') {
      return this.prepareMidiTransitionCandidate(prepared, sourceGeneration);
    }
    let candidate = null;
    let ready = false;
    try {
      switch (prepared.decisionRecord.committedMode) {
        case 'buffer': candidate = this.prepareBufferTransitionCandidate(prepared, sourceGeneration); break;
        case 'rolling': candidate = this.prepareRollingTransitionCandidate(prepared, sourceGeneration); break;
        default: candidate = await this.prepareMediaTransitionCandidate(prepared, sourceGeneration, isStale);
      }
      // Candidate readiness can wait for media metadata after the initial track preparation.
      // Its private source stays muted until the current preference is ready for publication.
      const track = prepared.playableTrack ?? prepared.track;
      const replayGain = this.readPlaybackReplayGain(track);
      if (replayGain) this.rememberReplayGain(await replayGain, track, prepared.track);
      if (isStale()) return null;
      this.applyPlayerGains();
      ready = true;
      return candidate;
    } finally {
      if (!ready) {
        this.cleanupPreparedTransitionCandidate(candidate);
        this.releasePartialDecodeBufferReservation(prepared.buffer, this.currentBuffer);
      }
    }
  }

  prepareBufferTransitionCandidate(prepared, sourceGeneration) {
    if (!prepared.buffer) throw new Error('Prepared buffer is unavailable');
    const source = this.audioPlayer.audioContext.createBufferSource();
    const candidate = {
      mode: 'bufferSource',
      backend: 'buffer-source',
      source,
      buffer: prepared.buffer,
      sourceGeneration,
      instanceId: this.currentInstanceId + 1,
      startTime: 0,
      ended: false,
      committed: false,
      cleaned: false
    };
    source.buffer = prepared.buffer;
    this.preparePlaybackSource(source, prepared.playableTrack ?? prepared.track);
    source.onended = () => {
      if (!candidate.committed) {
        candidate.ended = true;
        return;
      }
      this.releasePipelineSource(source);
      const state = this.getCurrentState();
      if (this.currentBufferSource === source && this.currentInstanceId === candidate.instanceId &&
          !state?.isTransitioning && !state?.isStopped) {
        this.handleTrackEnded();
      }
    };
    if (!this.connectPrivatePipelineSource(source)) {
      source.onended = null;
      this.releasePipelineSource(source, true);
      throw new Error('private-buffer-candidate-connect-failed');
    }
    return candidate;
  }

  prepareRollingTransitionCandidate(prepared, sourceGeneration) {
    const transport = prepared.rollingTransport ?? prepared.decisionRecord?.rollingTransport;
    if (!transport?.sourceNode || !transport.metadata || !transport.prepared ||
        transport.failed || transport.disposed) {
      throw new Error('Prepared rolling PCM transport is unavailable');
    }
    const candidate = {
      mode: 'rollingPcm',
      backend: 'rolling-pcm',
      source: transport.sourceNode,
      transport,
      metadata: transport.metadata,
      sourceGeneration,
      committed: false,
      cleaned: false
    };
    this.preparePlaybackSource(candidate.source, prepared.playableTrack ?? prepared.track);
    if (!this.connectPrivatePipelineSource(candidate.source)) {
      void this.disposeRollingTransport(transport);
      throw new Error('private-rolling-candidate-connect-failed');
    }
    return candidate;
  }

  async prepareMediaTransitionCandidate(prepared, sourceGeneration, isStale) {
    const sourceValue = prepared.descriptor?.mediaSource ?? prepared.playableTrack?.mediaSource ??
      prepared.playableTrack?.file ?? prepared.playableTrack?.path ?? null;
    const element = this.createPlaybackMediaElement(prepared.playableTrack);
    let objectURL = null;
    if (isBlobObject(sourceValue)) {
      objectURL = URL.createObjectURL(sourceValue);
      this.setAudioElementSource(element, objectURL);
    } else if (typeof sourceValue === 'string' && sourceValue.length > 0) {
      const formattedSource = this.getMediaElementSourceUrl(sourceValue);
      if (!formattedSource) throw new Error('Invalid media source');
      this.setAudioElementSource(element, formattedSource);
    } else {
      throw new Error('Invalid track: no media source provided');
    }
    const region = getPlaybackRegion(prepared.playableTrack);
    try {
      if (!await this.waitForMediaCandidateReadiness(
        element,
        region,
        isStale,
        () => element.load()
      )) {
        throw new Error(region
          ? 'Playback region is outside the available media'
          : 'Media source did not become ready');
      }
      if (isStale()) throw new Error('stale-media-transition-candidate');
      const source = this.audioPlayer.audioContext.createMediaElementSource(element);
      this.preparePlaybackSource(source, prepared.playableTrack);
      const candidate = {
        mode: 'audioElement',
        backend: 'html-media',
        source,
        element,
        objectURL,
        videoSource: element.tagName === 'VIDEO' ? (objectURL ? sourceValue : element.src) : null,
        region,
        sourceGeneration,
        ended: false,
        committed: false,
        cleaned: false
      };
      candidate.mediaObservation = this.observeMediaCandidate(element, isStale);
      if (candidate.mediaObservation.failure) throw candidate.mediaObservation.failure;
      if (!this.connectPrivatePipelineSource(source)) {
        this.releasePipelineSource(source);
        throw new Error('private-media-candidate-connect-failed');
      }
      return candidate;
    } catch (error) {
      try { element.pause(); } catch (_) { /* already stopped */ }
      try { element.src = ''; } catch (_) { /* already cleared */ }
      if (objectURL) URL.revokeObjectURL(objectURL);
      throw error;
    }
  }

  async waitForMediaCandidateReadiness(element, region, isStale, startLoad) {
    const validate = () => {
      try {
        if (isStale() || element.error || element.readyState < 1) return false;
        if (region && !isRegionPlayableInMedia(region, element.duration)) return false;
        if (region) element.currentTime = getRegionStartTime(region);
        return true;
      } catch (error) {
        return false;
      }
    };

    return new Promise(resolve => {
      let settled = false;
      let timeoutId = null;
      const settle = value => {
        if (settled) return;
        settled = true;
        element.removeEventListener('loadedmetadata', onLoaded);
        element.removeEventListener('error', onError);
        this.pendingMediaCandidateReadiness.delete(onStale);
        if (timeoutId !== null) clearTimeout(timeoutId);
        resolve(value);
      };
      const onLoaded = () => settle(validate());
      const onError = () => { if (!settled) recordMediaError(element, 'candidate'); settle(false); };
      const onStale = () => settle(false);
      element.addEventListener('loadedmetadata', onLoaded);
      element.addEventListener('error', onError);
      this.pendingMediaCandidateReadiness.add(onStale);
      timeoutId = setTimeout(() => settle(false), MEDIA_CANDIDATE_READY_TIMEOUT_MS);

      try {
        startLoad();
      } catch (error) {
        settle(false);
        return;
      }

      if (element.error) {
        onError();
      } else if (isStale()) {
        settle(false);
      } else if (element.readyState >= 1) {
        settle(validate());
      }
    });
  }

  observeMediaCandidate(element, isCurrent) {
    let closed = false;
    let failure = null;
    const fail = error => {
      if (closed || failure) return;
      failure = error;
      if (isCurrent?.() !== false) {
        try { element.pause(); } catch (_) { /* already stopped */ }
      }
    };
    const onError = () => fail(mediaStartError(
      'mediaStartFailed',
      'Media playback could not be started'
    ));
    const onEnded = () => fail(mediaStartError(
      'mediaStartFailed',
      'Media playback ended before it could be started'
    ));
    const observation = {
      get failure() { return failure; },
      dispose() {
        if (closed) return;
        closed = true;
        element.removeEventListener('error', onError);
        element.removeEventListener('ended', onEnded);
      }
    };
    element.addEventListener('error', onError);
    element.addEventListener('ended', onEnded);
    if (element.error) onError();
    else if (element.ended === true) onEnded();
    return observation;
  }

  startMediaElementPlayback(element, {
    signal = null,
    isCurrent = null,
    forcePauseOnLateResolution = false
  } = {}) {
    let closed = false;
    let settled = false;
    let failure = null;
    let timeoutId = null;
    let resolveStart;
    let rejectStart;
    const removeListeners = () => {
      element.removeEventListener('error', onError);
      element.removeEventListener('ended', onEnded);
      signal?.removeEventListener?.('abort', onAbort);
      if (timeoutId !== null) clearTimeout(timeoutId);
      timeoutId = null;
    };
    const fail = (error, forcePause = false) => {
      if (closed || failure) return;
      failure = error;
      if (forcePause || isCurrent?.() !== false) {
        try { element.pause(); } catch (_) { /* already stopped */ }
      }
      if (!settled) {
        settled = true;
        if (timeoutId !== null) clearTimeout(timeoutId);
        timeoutId = null;
        rejectStart(error);
      }
    };
    const onError = () => fail(mediaStartError(
      'mediaStartFailed',
      'Media playback could not be started'
    ));
    const onEnded = () => fail(mediaStartError(
      'mediaStartFailed',
      'Media playback ended before it could be started'
    ));
    const onAbort = () => fail(mediaStartAbortError(signal?.reason), true);
    const finished = new Promise((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    const attempt = {
      finished,
      get failed() { return failure !== null; },
      dispose() {
        if (closed) return;
        closed = true;
        removeListeners();
      }
    };

    element.addEventListener('error', onError);
    element.addEventListener('ended', onEnded);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return attempt;
    }
    if (element.error) {
      onError();
      return attempt;
    }
    if (element.ended === true) {
      onEnded();
      return attempt;
    }
    timeoutId = setTimeout(() => fail(mediaStartError(
      'mediaStartTimeout',
      'Media playback did not start before the deadline'
    )), MEDIA_START_TIMEOUT_MS);
    try {
      this.applyPlaybackSpeedToElement(element);
      Promise.resolve(element.play()).then(() => {
        if (closed || settled || failure) {
          if (failure && (forcePauseOnLateResolution || isCurrent?.() !== false)) {
            try { element.pause(); } catch (_) { /* already stopped */ }
          }
          return;
        }
        settled = true;
        if (timeoutId !== null) clearTimeout(timeoutId);
        timeoutId = null;
        resolveStart();
      }, error => fail(normalizeMediaStartError(error)));
    } catch (error) {
      fail(normalizeMediaStartError(error));
    }
    return attempt;
  }

  prepareMutedCandidateCommit(candidate, startPlayback) {
    if (candidate.mode === 'rollingPcm' &&
        (!candidate.transport?.prepared || candidate.transport.failed ||
          candidate.transport.disposed)) return null;
    const ownership = this.preparePlayerSourceOwnership();
    if (!ownership) return null;
    if (!this.setPrivatePipelineSourceMuted(candidate.source, true) ||
        !this.ensurePipelineSourceConnected(candidate.source)) {
      this.rollbackPlayerSourceOwnership(ownership);
      return null;
    }
    return {
      ownership,
      managedSource: startPlayback || candidate.mode === 'audioElement'
        ? this.getPipelineSourceNode(candidate.source)
        : ownership.silentSource
    };
  }

  teardownCommittedBackendForTransition(candidate) {
    this.cancelPendingHarmonyMediaSeek();
    if (this.midiSource && this.midiSource !== candidate.source) {
      this.releaseMidiPlayback({ preserveCheckpoint: candidate.preserveMidiCheckpoint === true,
        preserveTransport: candidate.mode === 'midi' && candidate.midiPreparedGeneration === this.midiGeneration });
    }
    this.audioPlayer.airPlayPlayback?.releaseForUrl();
    this.cancelFiniteStreamEnd();
    this.cancelScheduledBufferTransition();
    this.clearBufferMonitoring();
    this.clearRegionBoundaryTimer();
    if (this.pendingBufferSource && this.pendingBufferSource !== candidate.source) {
      this.releasePipelineSource(this.pendingBufferSource, true);
    }
    this.pendingBufferSource = null;
    if (this.currentBufferSource && this.currentBufferSource !== candidate.source) {
      this.releasePipelineSource(this.currentBufferSource, true);
    }
    this.currentBufferSource = null;
    this.releasePartialDecodeBufferReservation(this.currentBuffer, candidate.buffer ?? null);

    if (this.rollingTransport && this.rollingTransport !== candidate.transport) {
      const previousRolling = this.rollingTransport;
      this.rollingTransport = null;
      void this.disposeRollingTransport(previousRolling);
    }

    if (this.pendingMediaActivation) {
      this.pendingMediaActivation.invalid = true;
      try { this.pendingMediaActivation.element?.pause(); } catch (_) { /* already paused */ }
      this.pendingMediaActivation = null;
    }
    const previousElement = this.audioPlayer.audioElement;
    const previousMediaSource = this.mediaSource;
    if (previousMediaSource && previousMediaSource !== candidate.source) {
      this.releasePipelineSource(previousMediaSource);
    }
    this.mediaSource = null;
    if (previousElement && previousElement !== candidate.element) {
      this.detachAudioElement(previousElement, { clearSource: true, clearPlayerReference: true });
    }
    this.revokeCurrentObjectURL();
    this.clearActiveRegion();
  }

  commitPreparedTrackCandidate(candidate, prepared, plan, isStale, startPlayback) {
    const playbackManager = this.audioPlayer.playbackManager;
    if (isStale() || candidate.cleaned || candidate.element?.error || candidate.mediaObservation?.failure ||
        (candidate.mode === 'midi' && startPlayback && candidate.midiPreparedGeneration !== this.midiGeneration) ||
        (candidate.mode === 'rollingPcm' &&
          (!candidate.transport?.prepared || candidate.transport.failed ||
            candidate.transport.disposed)) ||
        (plan && playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true)) {
      return false;
    }

    const track = prepared.playableTrack.presentationTrack ?? prepared.playableTrack;
    const mediaDuration = Number.isFinite(candidate.element?.duration) ? candidate.element.duration : 0;
    const statePatch = {
      playbackErrorTrack: null,
      currentTrackDuration: candidate.mode === 'midi' ? candidate.timeline.duration : candidate.mode === 'bufferSource'
        ? candidate.buffer.duration
        : candidate.mode === 'rollingPcm'
          ? candidate.metadata.durationSec
          : (candidate.region?.durationSec ?? mediaDuration),
      currentTrackPosition: candidate.mode === 'rollingPcm' &&
        Number.isSafeInteger(candidate.initialFrame)
        ? candidate.initialFrame / candidate.metadata.sampleRate * (candidate.metadata.playbackSpeed ?? 1)
        : 0,
      playbackMode: candidate.mode,
      currentBuffer: candidate.mode === 'bufferSource' ? candidate.buffer : null,
      isPlaying: startPlayback,
      isPaused: false,
      isStopped: !startPlayback,
      isTransitioning: false,
      transitionType: null
    };
    const preflight = this.prepareMutedCandidateCommit(candidate, startPlayback);
    if (!preflight) return false;
    if (isStale() || (plan && playbackManager?.isPlannedAutomaticMoveCurrent?.(plan) !== true)) {
      this.rollbackPlayerSourceOwnership(preflight.ownership);
      return false;
    }

    if (candidate.mode === 'rollingPcm') {
      const previousRolling = this.rollingTransport;
      if (candidate.transport.nativeFile) this.applyNativeFileGain(candidate.transport);
      if (startPlayback && !candidate.transport.activate({
        when: this.audioPlayer.audioContext.currentTime,
        frame: candidate.initialFrame ?? 0
      })) {
        this.rollbackPlayerSourceOwnership(preflight.ownership);
        return false;
      }
      if (!candidate.transport.promoteReservation(previousRolling)) {
        this.rollbackPlayerSourceOwnership(preflight.ownership);
        return false;
      }
      this.clearRollingNextAliases(candidate.transport);
    }

    this.teardownCommittedBackendForTransition(candidate);
    if (!this.setPrivatePipelineSourceMuted(candidate.source, false)) {
      this.rollbackPlayerSourceOwnership(preflight.ownership);
      return false;
    }
    this.commitPlayerSourceOwnership(preflight.managedSource, preflight.ownership);
    this.commitPlaybackDecision(prepared.decisionRecord);
    this.activeSourceGeneration = candidate.sourceGeneration;
    if (candidate.mode === 'midi') {
      this.currentBuffer = null;
      this.bufferDuration = candidate.timeline.duration;
      this.midiTimeline = candidate.timeline;
      this.midiSource = candidate.source;
      if (startPlayback) this.startPreparedMidiTransport(0);
      else this.postMidiTransport(false, 0, { mode: candidate.preserveMidiCheckpoint ? 'pause' : 'reset' });
      statePatch.currentTrackName = candidate.timeline.title || this.getDisplayTrackName(track);
    } else if (candidate.mode === 'bufferSource') {
      this.currentBuffer = candidate.buffer;
      this.currentBufferSource = startPlayback ? candidate.source : null;
      this.bufferStartTime = startPlayback ? candidate.startTime : 0;
      this.bufferDuration = candidate.buffer.duration;
      this.currentInstanceId = candidate.instanceId;
      this.playbackInstanceId = candidate.instanceId;
      Object.assign(statePatch, {
        currentInstanceId: candidate.instanceId,
        playbackInstanceId: candidate.instanceId,
        bufferStartTime: startPlayback ? candidate.startTime : 0,
        bufferDuration: candidate.buffer.duration
      });
    } else if (candidate.mode === 'rollingPcm') {
      this.currentBuffer = null;
      this.bufferDuration = candidate.metadata.durationSec;
      this.rollingTransport = candidate.transport;
      Object.assign(statePatch, {
        bufferStartTime: startPlayback ? this.audioPlayer.audioContext.currentTime : 0,
        bufferDuration: candidate.metadata.durationSec
      });
    } else {
      this.currentBuffer = null;
      this.bufferDuration = 0;
      this.audioPlayer.audioElement = candidate.element;
      this.mediaSource = candidate.source;
      this.mediaSourceGeneration++;
      this.currentObjectURL = candidate.objectURL;
      this.setupEventHandlers();
      this.applyPlaybackSpeedToElement(candidate.element);
      this.setValidatedActiveRegion(track, candidate.sourceGeneration);
      this.setupMediaSessionHandlers();
    }

    this.setVideoPresentationSource(candidate.videoSource ?? null);
    if (plan && startPlayback) {
      if (!playbackManager.commitPlannedAutomaticMove(plan, statePatch)) return false;
    } else {
      this.updateState({
        currentTrack: track,
        currentTrackName: this.getDisplayTrackName(track),
        artworkUrl: '',
        currentTrackIndex: prepared.targetIndex,
        ...statePatch
      }, startPlayback
        ? 'Prepared track transition committed'
        : 'Prepared track load committed');
    }

    candidate.committed = true;
    if (candidate.mode === 'rollingPcm') {
      this.releaseRollingPreparationOwnership(candidate.transport);
    }
    if (candidate.mode !== 'rollingPcm' && this.rollingLegacyFallbackLock) {
      this.rollingLegacyFallbackLock = false;
      this.rollingFallbackLockTrack = null;
    }
    this.nextBuffer = null;
    this.activeNextBufferRequest = null;
    this.loadMetadata(candidate.mode === 'midi'
      ? { ...track, meta: { ...track.meta, title: candidate.timeline.title || this.getDisplayTrackName(track),
        artist: candidate.timeline.artist || track.meta?.artist,
        picture: track.meta?.picture || candidate.timeline.picture } } : track,
    null, prepared.targetIndex);
    if (candidate.mode === 'midi') {
      if (startPlayback) this.setupBufferMonitoring();
      this.prepareNextTrackBufferWithRepeatMode();
    } else if (candidate.mode === 'bufferSource') {
      if (startPlayback) {
        this.setupBufferMonitoring();
      } else {
        candidate.source.onended = null;
        this.releasePipelineSource(candidate.source, true);
      }
      this.prepareNextTrackBufferWithRepeatMode();
    } else if (candidate.mode === 'rollingPcm') {
      if (startPlayback) this.setupBufferMonitoring();
      this.prepareNextTrackBufferWithRepeatMode();
    } else if (this.activeRegion) {
      this.prepareRegionTransportPlan(this.activeRegion);
      this.armRegionBoundaryTimer();
    } else {
      this.prepareNextTrackBufferWithRepeatMode();
      if (startPlayback) this.armRegionBoundaryTimer();
    }
    this.audioPlayer.ui?.updatePlayerUIState?.();
    return true;
  }

  cleanupPreparedTransitionCandidate(candidate) {
    if (!candidate || candidate.cleaned || candidate.committed) return;
    candidate.cleaned = true;
    candidate.mediaObservation?.dispose();
    if (candidate.mode === 'midi' || candidate.mode === 'bufferSource') {
      candidate.source.onended = null;
      this.releasePipelineSource(candidate.source, true);
      this.releasePartialDecodeBufferReservation(candidate.buffer, this.currentBuffer);
      return;
    }
    if (candidate.mode === 'rollingPcm') {
      if (candidate.transport === this.rollingTransport) return;
      void this.disposeRollingTransport(candidate.transport);
      return;
    }
    try { candidate.element.pause(); } catch (_) { /* already paused */ }
    this.releasePipelineSource(candidate.source);
    try { candidate.element.src = ''; } catch (_) { /* already cleared */ }
    if (candidate.objectURL) URL.revokeObjectURL(candidate.objectURL);
  }
  
  /**
   * Create and start buffer source directly (for transitions)
   */
  async createAndStartBufferSource(isStale = null, activationIntent = null) {
    const buffer = activationIntent?.buffer || this.currentBuffer;
    if (!buffer) {
      throw new Error('No current buffer available for playback');
    }

    const sourceGeneration = Number.isSafeInteger(activationIntent?.sourceGeneration)
      ? activationIntent.sourceGeneration
      : (this.activeSourceGeneration || ++this.sourceGenerationSequence);
    let stage = null;
    let candidateSource = null;
    let candidateEnded = false;
    let committed = false;

    try {
      stage = await this.stagePlaybackActivation(
        'buffer-source',
        sourceGeneration,
        0,
        activationIntent
      );
      if (isStale?.()) return false;
      await this.stopCurrentPlayback();
      if (isStale?.()) return false;

      const instanceId = this.currentInstanceId;
      candidateSource = this.createBufferSource(buffer, instanceId, {
        privateUntilCommit: !!stage,
        isCommitted: () => committed,
        onPendingEnded: () => { candidateEnded = true; }
      });
      this.pendingBufferSource = candidateSource;
      const currentTime = this.audioPlayer.audioContext.currentTime;
      candidateSource.start(currentTime);

      const commitCandidate = () => {
        if (!this.setPrivatePipelineSourceMuted(candidateSource, false)) {
          throw new Error('private-pipeline-source-publish-failed');
        }
        committed = true;
        this.pendingBufferSource = null;
        this.currentBuffer = buffer;
        if (activationIntent?.decisionRecord) {
          this.commitPlaybackDecision(activationIntent.decisionRecord);
        }
        this.activeSourceGeneration = sourceGeneration;
        this.currentBufferSource = candidateSource;
        this.bufferStartTime = currentTime;
        this.bufferDuration = buffer.duration;
        const trackState = activationIntent?.track ? {
          currentTrack: activationIntent.track.presentationTrack ?? activationIntent.track,
          currentTrackName: this.getDisplayTrackName(activationIntent.track),
          artworkUrl: '',
          currentTrackIndex: activationIntent.targetIndex,
          currentTrackDuration: buffer.duration,
          currentTrackPosition: 0
        } : {};
        this.updateState({
          ...trackState,
          isPlaying: true,
          isPaused: false,
          isStopped: false,
          currentInstanceId: instanceId,
          playbackInstanceId: instanceId,
          bufferStartTime: currentTime,
          bufferDuration: buffer.duration
        }, stage
          ? 'Buffer source transition activation committed'
          : 'Buffer source playback started');
        if (activationIntent?.track && this.audioPlayer.stateManager) {
          this.audioPlayer.stateManager.updateState({
            currentTrack: activationIntent.track.presentationTrack ?? activationIntent.track,
            currentTrackIndex: activationIntent.targetIndex
          }, 'AudioContextManager transition source committed');
        }
        return true;
      };

      if (stage) {
        const result = await this.audioManager.activateStagedAudioCandidate(stage, {
          acquire: () => candidateSource,
          isCandidateCurrent: source => source === candidateSource &&
            !candidateEnded &&
            this.pendingBufferSource === candidateSource &&
            !isStale?.() &&
            this.isPipelineSourceConnected(candidateSource),
          commit: commitCandidate,
          cleanup: source => {
            if (this.pendingBufferSource === source) this.pendingBufferSource = null;
            this.releasePipelineSource(source, true);
          }
        });
        if (!result.activated) return false;
      } else {
        commitCandidate();
      }

      this.setupBufferMonitoring();
      return true;

    } catch (error) {
      if (candidateSource && !committed) {
        if (this.pendingBufferSource === candidateSource) this.pendingBufferSource = null;
        this.releasePipelineSource(candidateSource, true);
      }
      console.error('[AudioContextManager] Buffer source creation failed:', error);
      throw error;
    } finally {
      this.releasePlaybackActivationStage(stage);
    }
  }
  
  /**
   * Seamless transition to a track (for previous/next track functionality)
   */
  async seamlessTransition(track, targetIndex = null, userInitiated = true, transitionOptions = null) {
    return this.transitionToNextTrack(track, targetIndex, userInitiated, null, null, transitionOptions);
  }
  
  // ===== CLEANUP =====
  
  /**
   * Disconnect and clean up audio connections
   */
  disconnect() {
    this.audioPlayer.airPlayPlayback?.releaseForUrl();
    this.cancelVideoNaturalEnd();
    this.setVideoPresentationSource(null);
    this.invalidatePendingPlaybackOperationsForDisconnect();
    this.clearActiveRegion();
    try {
      if (this.audioPlayer?.mediaSessionManager?.clearActionHandlers) {
        this.audioPlayer.mediaSessionManager.clearActionHandlers();
      } else {
        const navigatorRef = typeof navigator !== 'undefined' ? navigator : null;
        if (navigatorRef && 'mediaSession' in navigatorRef) {
          navigatorRef.mediaSession.setActionHandler('play', null);
          navigatorRef.mediaSession.setActionHandler('pause', null);
          navigatorRef.mediaSession.setActionHandler('nexttrack', null);
          navigatorRef.mediaSession.setActionHandler('previoustrack', null);
          navigatorRef.mediaSession.setActionHandler('stop', null);
          navigatorRef.mediaSession.setActionHandler('seekto', null);
        }
      }
      
      this.stopCurrentPlayback();
      for (const [node, listener] of this.midiPorts ?? []) node.port.removeEventListener?.('message', listener);
      this.midiPorts?.clear();

      if (this.rollingTransport) {
        const transport = this.rollingTransport;
        this.rollingTransport = null;
        void this.disposeRollingTransport(transport);
      }
      
      if (this.mediaSource) {
        this.releasePipelineSource(this.mediaSource);
        this.mediaSource = null;
      }
      
      this.revokeCurrentObjectURL();
      
      this.currentBuffer = null;
      this.currentPlaybackDecision = null;
      this.clearNextTrackBuffer();
      this.clearArtworkURL();
      this.clearBufferMonitoring();
      
      this.updateState({
        playlist: [],
        playlistLength: 0,
        currentTrack: null,
        currentTrackIndex: -1,
        currentTrackName: '',
        artworkUrl: '',
        isTrackPresentationPending: false,
        currentTrackDuration: 0,
        currentTrackPosition: 0,
        isPlaying: false,
        isPaused: false,
        isStopped: true,
        playbackMode: 'bufferSource',
        isTransitioning: false,
        transitionType: null,
        currentInstanceId: 0,
        playbackInstanceId: 0
      }, 'Disconnected and reset');
      
      if (this.audioPlayer.audioElement) {
        this.removeAudioElementEventHandlers(this.audioPlayer.audioElement);
        
        const silentDataUrl = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
        this.setAudioElementSource(this.audioPlayer.audioElement, silentDataUrl);
      }
      
      const useInputWithPlayer = this.getUseInputWithPlayer();
      if (!useInputWithPlayer) {
        const canonicalInputSource = (this.audioManager.ioManager
          ? this.audioManager.ioManager.inputSourceNode
          : this.originalSourceNode) || this.originalSourceNode;
        if (canonicalInputSource &&
            this.ensurePipelineSourceConnected(canonicalInputSource)) {
          this.originalSourceNode = canonicalInputSource;
          this.setManagedSourceNode(canonicalInputSource);
        } else {
          // A missing or disconnected canonical input is replaced atomically,
          // so the destroyed player node is never published as the live source.
          const silentSource = this.handoffInputToSilentSource();
          if (!silentSource) {
            throw new Error('pipeline-source-restore-failed');
          }
          this.originalSourceNode = silentSource;
        }
      }
      
    } catch (error) {
      console.error('Error disconnecting audio context:', error);
    }
  }
  
  // ===== UTILITY METHODS =====
  
  /**
   * Check if using buffer playback mode
   */
  isUsingBufferPlayback() {
    const state = this.getCurrentState();
    return state?.playbackMode === 'bufferSource';
  }
  
  /**
   * Get current buffer playback time
   */
  getCurrentBufferTime() {
    const state = this.getCurrentState();
    if (state?.playbackMode === 'bufferSource' && state?.isPlaying) {
      const currentTime = this.audioPlayer.audioContext.currentTime;
      const elapsedTime = currentTime - this.bufferStartTime;
      return Math.max(0, Math.min(elapsedTime, this.bufferDuration));
    }
    return 0;
  }
  
  /**
   * Check if current buffer is available
   */
  hasCurrentBuffer() {
    return this.currentBuffer !== null;
  }

  hasCurrentRollingPlayback() {
    return this.rollingTransport?.prepared === true && this.rollingTransport.failed !== true;
  }
  
  /**
   * Get current buffer
   */
  getCurrentBuffer() {
    return this.currentBuffer;
  }
  
  /**
   * Clear next track buffer
   */
  clearRollingNextAliases(transport) {
    if (!transport) return false;
    const nextTransport = this.nextRollingTransport?.rollingTransport ??
      this.nextRollingTransport?.transport ?? null;
    if (nextTransport === transport) this.nextRollingTransport = null;
    const bufferedTransport = this.nextBuffer?.rollingTransport ??
      this.nextBuffer?.transport ?? null;
    if (bufferedTransport === transport) this.nextBuffer = null;
    if (this.scheduledRollingTransition?.transport === transport) {
      if (this.scheduledRollingTransition.ownership) {
        this.rollbackPlayerSourceOwnership(this.scheduledRollingTransition.ownership);
      }
      this.scheduledRollingTransition = null;
      if (!transport.nativeFile) this.notifyStreamBoundary(null);
    }
    return true;
  }

  clearNextTrackBuffer() {
    this.cancelScheduledBufferTransition();
    this.nextBufferRequestToken++;
    const preparationOwner = this.activeNextBufferRequest;
    this.activeNextBufferRequest = null;
    const transport = this.nextRollingTransport?.rollingTransport ??
      this.nextRollingTransport?.transport ??
      this.nextBuffer?.rollingTransport ?? this.nextBuffer?.transport ??
      this.scheduledRollingTransition?.transport ?? null;
    const bufferedFallback = this.nextBuffer?.buffer ?? null;
    const scheduled = this.scheduledRollingTransition;
    if (scheduled?.transport === transport && transport?.nativeFileEntry) {
      this.releaseRollingPreparationOwnership(transport, preparationOwner);
      return transport.nativeFile.cancel(transport.nativeFileEntry).then(result => {
        if (scheduled !== this.scheduledRollingTransition) return;
        if (result === 'already-playing' && !transport.failed &&
            this.audioPlayer.playbackManager?.isPlannedAutomaticMoveCurrent?.(scheduled.plan) === true) return;
        this.clearRollingNextAliases(transport);
        if (result === 'already-playing') {
          scheduled.current.flushNativeFile();
          this.handleRollingTrackEnded(scheduled.current);
        }
        return this.disposeRollingTransport(transport);
      }).catch(error => {
        console.warn('Could not cancel scheduled native file playback:', error);
        this.clearRollingNextAliases(transport);
        return this.disposeRollingTransport(transport);
      });
    }
    this.nextBuffer = null;
    this.nextRollingTransport = null;
    if (transport) this.clearRollingNextAliases(transport);
    const cleanups = [this.disposeRollingPreparationsForOwner(preparationOwner)];
    if (transport && transport !== this.rollingTransport) {
      cleanups.push(this.disposeRollingTransport(transport));
    }
    this.releasePartialDecodeBufferReservation(bufferedFallback, this.currentBuffer);
    return Promise.all(cleanups).then(() => undefined);
  }
}

Object.assign(AudioContextManager.prototype, audioContextManagerMetadataMethods, midiPlaybackMethods);

function electronFilePathToMediaUrl(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null;
  const normalized = filePath.replace(/\\/g, '/');
  if (normalized.startsWith('//')) {
    const [host, ...segments] = normalized.slice(2).split('/');
    if (!host || segments.length === 0) return null;
    return `file://${host}/${segments.map(segment => encodeURIComponent(segment)).join('/')}`;
  }
  const rooted = /^[A-Za-z]:\//.test(normalized) ? `/${normalized}` : normalized;
  if (!rooted.startsWith('/')) return null;
  const encoded = rooted.split('/').map((segment, index) => (
    index === 1 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)
  )).join('/');
  return `file://${encoded}`;
}

function isLoopbackOpenHomeMediaGatewayUrl(source) {
  if (typeof source !== 'string') return false;
  let url;
  try {
    url = new URL(source);
  } catch (_) {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (!/^\/openhome-media\/[A-Za-z0-9_-]{32}$/.test(url.pathname)) return false;

  const hostname = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  if (hostname === '::1' || hostname === 'localhost' || hostname === 'localhost.') return true;
  const octets = hostname.split('.');
  return octets.length === 4 && octets[0] === '127' &&
    octets.every(octet => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
}

function isMaterializedPlaybackBytes(value) {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function hasLocalPcmWaveFileNameHint(track) {
  const path = typeof track?.path === 'string' ? track.path : '';
  const pathBaseName = path.split(/[\\/]/).pop() ?? '';
  return [track?.sourceFileName, track?.fileName, pathBaseName]
    .some(value => typeof value === 'string' && /\.wav$/i.test(value.trim()));
}

function getAudioBufferPcmByteLength(audioBuffer) {
  if (!Number.isSafeInteger(audioBuffer?.length) || audioBuffer.length < 0 ||
      !Number.isSafeInteger(audioBuffer?.numberOfChannels) ||
      audioBuffer.numberOfChannels <= 0) return null;
  return checkedPlaybackByteProduct(
    audioBuffer.length,
    audioBuffer.numberOfChannels,
    Float32Array.BYTES_PER_ELEMENT
  );
}

function checkedPlaybackByteSum(...values) {
  let result = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    if (value > Number.MAX_SAFE_INTEGER - result) return null;
    result += value;
  }
  return Number.isSafeInteger(result) ? result : null;
}

function checkedPlaybackByteProduct(...values) {
  let result = 1;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
    if (result !== 0 && value > Math.floor(Number.MAX_SAFE_INTEGER / result)) return null;
    result *= value;
  }
  return Number.isSafeInteger(result) ? result : null;
}

function isBlobObject(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof Blob !== 'undefined' && value instanceof Blob) return true;
  if (typeof File !== 'undefined' && value instanceof File) return true;
  return Number.isFinite(value.size) && typeof value.arrayBuffer === 'function';
}

function mediaStartError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.mediaStartFailure = true;
  return error;
}

function mediaStartAbortError(reason) {
  const error = mediaStartError('mediaStartAborted', 'Media playback start was canceled');
  error.name = 'AbortError';
  if (reason !== undefined) error.cause = reason;
  return error;
}

function normalizeMediaStartError(error) {
  if (error?.mediaStartFailure === true) return error;
  const normalized = mediaStartError('mediaStartFailed', 'Media playback could not be started');
  if (error !== undefined) normalized.cause = error;
  return normalized;
}

function toOwnedArrayBuffer(value) {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }
  throw new Error('Playback byte reader returned invalid data');
}

function getTrackPlaybackMetadata(track) {
  const durationSec = track?.durationSec ?? track?.duration;
  const sampleRate = track?.sampleRate;
  const channelCount = track?.channelCount ?? track?.channels ?? track?.numberOfChannels;
  return {
    durationSec: Number.isFinite(durationSec) ? durationSec : null,
    sampleRate: Number.isSafeInteger(sampleRate) ? sampleRate : null,
    channelCount: Number.isSafeInteger(channelCount) ? channelCount : null
  };
}

function samePlaybackEntry(left, right) {
  left = left?.presentationTrack ?? left;
  right = right?.presentationTrack ?? right;
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.entryInstanceId && right.entryInstanceId) {
    return left.entryInstanceId === right.entryInstanceId;
  }
  if (left.libraryTrackId && right.libraryTrackId) {
    return left.libraryTrackId === right.libraryTrackId;
  }
  if (left.path && right.path) {
    return left.path === right.path;
  }
  if (left.file && right.file) {
    if (left.file === right.file) return true;
    return left.file.name === right.file.name &&
      left.file.size === right.file.size &&
      left.file.lastModified === right.file.lastModified;
  }
  return false;
}
