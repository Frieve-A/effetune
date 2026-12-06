import { recordDiagnosticEvent, rememberDiagnosticTrack } from '../../diagnostics/diagnostic-log.js';
import { getFileExtension, SUPPORTED_AUDIO_EXTENSION_SET } from '../../library/constants.js';
import { isValidPlaybackSpeed } from './playback-speed.js';

const codecs = new Set(['pcm','lpcm','pcm-s16','pcm-s24','pcm-s32','pcm-f32','pcm-f64','flac','mp3','aac',
  'alac','opus','vorbis','dsd','ape','wavpack','wma','mpeg 1 layer 3','mpeg 2 layer 3','aac lc']);

export function diagnosticTrackFormat(track, decision, ready, mediaDuration) {
  const meta = track?.meta ?? {};
  const metadata = decision?.metadata;
  const file = track?.fileName || track?.file?.name || track?.path || track?.name;
  const mime = typeof ready?.containerMimeType === 'string' ?
    /^(?:audio|video|application)\/(?:x-)?([\w-]+)(?:\s*;|$)/i.exec(ready.containerMimeType)?.[1]?.toLowerCase() : null;
  const aliases = { wave: 'wav', mpeg: 'mp3', matroska: 'mkv', quicktime: 'mov' };
  const container = Object.hasOwn(aliases, mime) ? aliases[mime] : mime;
  const format = [container, metadata?.format, decision?.sourceSnapshot?.format, meta.ext, getFileExtension(file)]
    .find(value => typeof value === 'string' && SUPPORTED_AUDIO_EXTENSION_SET.has(value.toLowerCase()));
  const codec = [ready?.codec, metadata?.codec, meta.codec, track?.codec]
    .find(value => typeof value === 'string' && codecs.has(value.toLowerCase()));
  const number = (...values) => values.find(value => Number.isFinite(value) && value >= 0) ?? null;
  return {
    container: format?.toLowerCase() || 'unknown',
    codec: codec?.toLowerCase() || 'unknown',
    sampleRate: number(ready?.sourceSampleRate, ready?.sampleRate, metadata?.sourceSampleRate, metadata?.sampleRate, track?.sampleRate, meta.sampleRate),
    bitsPerSample: number(ready?.bitsPerSample, metadata?.bitsPerSample, track?.bitsPerSample, meta.bitsPerSample),
    channels: number(ready?.channelCount, metadata?.channelCount, track?.channels, track?.channelCount, meta.channels),
    durationSec: number(ready?.durationSec, mediaDuration, metadata?.durationSec, track?.durationSec, meta.durationSec)
  };
}

/**
 * StateManager - Centralized state management for audio player
 * Handles all state transitions and ensures consistency across components
 */
export class StateManager {
  constructor(audioPlayer) {
    this.audioPlayer = audioPlayer;
    
    // Core state
    this.state = {
      // Playlist state
      playlist: [],
      currentTrackIndex: 0,
      playlistLength: 0,
      sequenceKind: 'materialized',
      sequenceId: null,
      queueWindow: { startOrdinal: 0, rows: [], totalCount: 0 },
      playbackGeneration: 0,
      transportCommandGeneration: 0,
      contextCommandGeneration: 0,
      lastTransportCommand: null,
      lastContextCommand: null,
      
      // Playback state
      isPlaying: false,
      isPaused: false,
      isStopped: true,
      volume: 100,
      volumeMax: 100,
      playerVolume: 100,
      playerMute: false,
      
      // Playback mode
      playbackMode: 'audioElement',
      repeatMode: 'OFF', // 'OFF', 'ALL', 'ONE'
      shuffleMode: false,
      playbackSpeed: 1,
      preservePitch: true,
      seamlessMode: audioPlayer?.gaplessPlayback !== false,
      
      // Transition state
      isTransitioning: false,
      transitionType: null, // 'seamless', 'fallback', 'manual'
      isPlaybackPending: false,
      
      // Current track info
      currentTrack: null,
      currentTrackName: '',
      artworkUrl: '',
      isTrackPresentationPending: false,
      currentTrackDuration: 0,
      currentTrackPosition: 0,
      playbackErrorTrack: null,
      liveInputActive: false,
      liveInputInformation: null,
      
      // Buffer state
      hasNextTrackBuffer: false,
      bufferPreparationStatus: 'idle', // 'idle', 'preparing', 'ready', 'failed'
      
      // Instance tracking for cleanup
      currentInstanceId: 0,
      playbackInstanceId: 0,
      
      // UI state
      uiEnabled: true,
      seekBarEnabled: true,
      controlsEnabled: true
    };
    
    // State change listeners
    this.listeners = new Map();

    // Playback waiting is presentation-only. Requests are owned independently
    // from audio transition state so transport changes cannot strand the UI.
    this.playbackPendingRequests = new Set();
    
  }
  
  /**
   * Get current state snapshot
   */
  getStateSnapshot() {
    return { ...this.state };
  }
  
  /**
   * Update state with validation
   */
  updateState(updates, source = 'unknown') {
    
    const trackChanged = Object.hasOwn(updates, 'currentTrack') && updates.currentTrack !== this.state.currentTrack;
    const transportChanged = (updates.isPlaying !== undefined && updates.isPlaying !== this.state.isPlaying) ||
      (updates.isPaused !== undefined && updates.isPaused !== this.state.isPaused) ||
      (updates.isStopped !== undefined && updates.isStopped !== this.state.isStopped);
    // Apply updates
    Object.assign(this.state, updates);
    
    // Validate state consistency
    this.validateState();
    if (transportChanged) recordDiagnosticEvent('playerTransport', {
      state: this.state.isPlaying ? 'playing' : this.state.isPaused ? 'paused' : 'stopped'
    });
    if (trackChanged && this.state.currentTrack) {
      rememberDiagnosticTrack(this.state.currentTrack);
      recordDiagnosticEvent('trackChanged', diagnosticTrackFormat(this.state.currentTrack));
    }

    // Notify listeners
    this.notifyListeners(updates, source);
    this.audioPlayer?.playbackManager?.observePlaybackSessionState?.(updates);
  }
  
  /**
   * Validate state consistency
   */
  validateState() {
    // Ensure only one playback state is true
    const playbackStates = [this.state.isPlaying, this.state.isPaused, this.state.isStopped];
    const trueCount = playbackStates.filter(Boolean).length;
    
    if (trueCount !== 1) {
      console.warn('[StateManager] Invalid playback state detected:', {
        isPlaying: this.state.isPlaying,
        isPaused: this.state.isPaused,
        isStopped: this.state.isStopped
      });
      
      // Fix invalid state
      if (this.state.isPlaying) {
        this.state.isPaused = false;
        this.state.isStopped = false;
      } else if (this.state.isPaused) {
        this.state.isPlaying = false;
        this.state.isStopped = false;
      } else {
        this.state.isPlaying = false;
        this.state.isPaused = false;
        this.state.isStopped = true;
      }
    }
    
    // Validate track index. Empty playlists use 0 as the default idle index and
    // -1 as the teardown/no-current-track sentinel.
    if (this.state.playlistLength > 0) {
      if (this.state.currentTrackIndex < 0 || this.state.currentTrackIndex >= this.state.playlistLength) {
        console.warn('[StateManager] Invalid track index:', this.state.currentTrackIndex, 'playlist length:', this.state.playlistLength);
        this.state.currentTrackIndex = Math.max(0, Math.min(this.state.currentTrackIndex, this.state.playlistLength - 1));
      }
    } else if (this.state.currentTrackIndex < -1 || this.state.currentTrackIndex > 0) {
      console.warn('[StateManager] Invalid track index:', this.state.currentTrackIndex, 'playlist length:', this.state.playlistLength);
      this.state.currentTrackIndex = this.state.currentTrackIndex < -1 ? -1 : 0;
    }
    
    // Validate repeat mode
    if (!['OFF', 'ALL', 'ONE'].includes(this.state.repeatMode)) {
      console.warn('[StateManager] Invalid repeat mode:', this.state.repeatMode);
      this.state.repeatMode = 'OFF';
    }

    if (!isValidPlaybackSpeed(this.state.playbackSpeed)) {
      console.warn('[StateManager] Invalid playback speed:', this.state.playbackSpeed);
      this.state.playbackSpeed = 1;
    }
    
    // Validate playback mode
    if (!['audioElement', 'bufferSource', 'rollingPcm', 'midi', 'native', 'networkLive'].includes(this.state.playbackMode)) {
      console.warn('[StateManager] Invalid playback mode:', this.state.playbackMode);
      this.state.playbackMode = 'audioElement';
    }
  }

  /**
   * Add state change listener
   */
  addListener(key, callback) {
    if (!this.listeners.has(key)) {
      this.listeners.set(key, new Set());
    }
    this.listeners.get(key).add(callback);
  }
  
  /**
   * Remove state change listener
   */
  removeListener(key, callback) {
    if (this.listeners.has(key)) {
      this.listeners.get(key).delete(callback);
    }
  }
  
  /**
   * Notify listeners of state changes
   */
  notifyListeners(changes, source) {
    for (const [key, newValue] of Object.entries(changes)) {
      // Notify specific key listeners
      if (this.listeners.has(key)) {
        const listeners = this.listeners.get(key);
        listeners.forEach(callback => {
          try {
            callback(newValue, key, source);
          } catch (error) {
            console.error('[StateManager] Listener error:', error);
          }
        });
      }
      
      // Notify wildcard listeners
      if (this.listeners.has('*')) {
        const wildcardListeners = this.listeners.get('*');
        wildcardListeners.forEach(callback => {
          try {
            callback(newValue, key, source);
          } catch (error) {
            console.error('[StateManager] Wildcard listener error:', error);
          }
        });
      }
    }
  }
  
  /**
   * Get current track index
   */
  getCurrentTrackIndex() {
    return this.state.currentTrackIndex;
  }
  
  /**
   * Get current track
   */
  getCurrentTrack() {
    if (this.state.sequenceKind === 'catalog') return this.state.currentTrack;
    if (this.state.currentTrackIndex >= 0 && this.state.currentTrackIndex < this.state.playlist.length) {
      return this.state.playlist[this.state.currentTrackIndex];
    }
    return null;
  }
  
  /**
   * Get next track
   */
  getNextTrack() {
    if (this.state.sequenceKind === 'catalog') return null;
    const nextIndex = this.getNextTrackIndex();
    if (nextIndex >= 0 && nextIndex < this.state.playlist.length) {
      return this.state.playlist[nextIndex];
    }
    return null;
  }
  
  /**
   * Get next track index
   */
  getNextTrackIndex() {
    if (this.state.playlistLength === 0) return -1;
    
    let nextIndex = this.state.currentTrackIndex + 1;
    
    if (nextIndex >= this.state.playlistLength) {
      if (this.state.repeatMode === 'ALL') {
        nextIndex = 0;
      } else {
        return -1; // No next track
      }
    }
    
    return nextIndex;
  }
  
  /**
   * Get previous track index
   */
  getPreviousTrackIndex() {
    if (this.state.playlistLength === 0) return -1;
    
    let prevIndex = this.state.currentTrackIndex - 1;
    
    if (prevIndex < 0) {
      if (this.state.repeatMode === 'ALL') {
        prevIndex = this.state.playlistLength - 1;
      } else {
        return -1; // No previous track
      }
    }
    
    return prevIndex;
  }
  
  /**
   * Update playlist
   */
  updatePlaylist(playlist, currentIndex = 0, { preserveCurrentTrack = false } = {}) {
    const index = Math.max(0, Math.min(currentIndex, playlist.length - 1));
    this.updateState({
      playlist: [...playlist],
      playlistLength: playlist.length,
      sequenceKind: 'materialized',
      sequenceId: null,
      queueWindow: {
        startOrdinal: 0,
        rows: [...playlist],
        totalCount: playlist.length
      },
      currentTrackIndex: index,
      ...(!preserveCurrentTrack && { currentTrack: playlist[index] ?? null })
    }, 'playlist_update');
  }

  updateCatalogSequence({
    sequenceId,
    itemCount,
    currentOrdinal = 0,
    currentTrack = null,
    queueWindow = { startOrdinal: 0, rows: [], totalCount: itemCount },
    playbackGeneration = this.state.playbackGeneration
  }) {
    if (typeof sequenceId !== 'string' || sequenceId.length === 0) {
      throw new TypeError('Catalog sequenceId must be a non-empty string');
    }

    if (!Number.isSafeInteger(itemCount) || itemCount < 1) {
      throw new RangeError('Catalog sequence itemCount must be a positive integer');
    }
    this.updateState({
      playlist: [],
      playlistLength: itemCount,
      sequenceKind: 'catalog',
      sequenceId,
      queueWindow: normalizeQueueWindow(queueWindow, itemCount),
      currentTrackIndex: Math.max(0, Math.min(currentOrdinal, itemCount - 1)),
      currentTrack,
      playbackGeneration
    }, 'catalog_sequence_update');
  }

  updateQueueWindow(queueWindow) {
    this.updateState({
      queueWindow: normalizeQueueWindow(queueWindow, this.state.playlistLength)
    }, 'queue_window_update');
  }

  applyTransportCommand(command) {
    if (!command || !['transportNext', 'transportPrevious', 'transportSelect'].includes(command.type)) {
      throw new TypeError('Invalid transport command');
    }
    this.updateState({
      transportCommandGeneration: this.state.transportCommandGeneration + 1,
      lastTransportCommand: { ...command }
    }, 'transport_command');
  }

  applyContextCommand(command) {
    if (!command || command.type !== 'contextPlayNext' || !command.selectionDescriptor) {
      throw new TypeError('Invalid context command');
    }
    this.updateState({
      contextCommandGeneration: this.state.contextCommandGeneration + 1,
      lastContextCommand: { ...command }
    }, 'context_command');
  }
  
  /**
   * Set playback state
   */
  setPlaybackState(state) {
    const updates = {
      isPlaying: state === 'playing',
      isPaused: state === 'paused',
      isStopped: state === 'stopped'
    };
    
    this.updateState(updates, 'playback_state_change');
  }
  
  /**
   * Set playback mode
   */
  setPlaybackMode(mode) {
    this.updateState({ playbackMode: mode }, 'playback_mode_change');
  }
  
  /**
   * Set transition state
   */
  setTransitionState(isTransitioning, type = null) {
    this.updateState({
      isTransitioning,
      transitionType: type
    }, 'transition_state_change');
  }

  beginPlaybackPending(priority = 2) {
    if (!Number.isSafeInteger(priority) || priority < 0) {
      throw new RangeError('Playback pending priority must be a non-negative integer');
    }

    let highestPriority = -1;
    for (const request of this.playbackPendingRequests) {
      if (request.priority > highestPriority) highestPriority = request.priority;
    }
    if (priority >= highestPriority) this.playbackPendingRequests.clear();

    const request = { priority };
    this.playbackPendingRequests.add(request);
    this.updatePlaybackPendingState();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!this.playbackPendingRequests.delete(request)) return;
      this.updatePlaybackPendingState();
    };
  }

  cancelPlaybackPending() {
    if (this.playbackPendingRequests.size === 0 && this.state.isPlaybackPending !== true) return;
    this.playbackPendingRequests.clear();
    this.updatePlaybackPendingState();
  }

  updatePlaybackPendingState() {
    const isPlaybackPending = this.playbackPendingRequests.size > 0;
    if (this.state.isPlaybackPending === isPlaybackPending) return;
    this.updateState({ isPlaybackPending }, 'playback_pending_change');
  }
  
  /**
   * Update track info
   */
  updateTrackInfo(track, duration = 0, position = 0) {
    this.updateState({
      currentTrack: track,
      currentTrackDuration: duration,
      currentTrackPosition: position
    }, 'track_info_update');
  }
  
  /**
   * Set buffer state
   */
  setBufferState(hasBuffer, status = 'idle') {
    this.updateState({
      hasNextTrackBuffer: hasBuffer,
      bufferPreparationStatus: status
    }, 'buffer_state_change');
  }
  
  /**
   * Set UI state
   */
  setUIState(enabled, options = {}) {
    this.updateState({
      uiEnabled: enabled,
      seekBarEnabled: options.seekBarEnabled !== undefined ? options.seekBarEnabled : enabled,
      controlsEnabled: options.controlsEnabled !== undefined ? options.controlsEnabled : enabled
    }, 'ui_state_change');
  }

}


function normalizeQueueWindow(queueWindow, totalCount) {
  const rows = Array.isArray(queueWindow?.rows) ? queueWindow.rows : [];
  if (rows.length > 80) throw new RangeError('Queue window cannot exceed 80 rows');
  return Object.freeze({
    startOrdinal: Number.isSafeInteger(queueWindow?.startOrdinal) ? queueWindow.startOrdinal : 0,
    rows: Object.freeze([...rows]),
    totalCount: Number.isSafeInteger(queueWindow?.totalCount) ? queueWindow.totalCount : totalCount
  });
}
