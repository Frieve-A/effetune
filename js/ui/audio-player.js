/**
 * Audio Player class for music file playback
 * Handles playback of audio files and integration with the effect pipeline
 * This is the main entry point that coordinates between specialized modules
 */
import { PlaybackManager } from './audio-player/playback-manager.js';
import { AudioPlayerUI } from './audio-player/audio-player-ui.js';
import { AudioContextManager } from './audio-player/audio-context-manager.js';
import { AndroidPlayerContext } from '../android/player-context.js';
import { StateManager } from './audio-player/state-manager.js';
import { TrackLyrics } from './audio-player/track-lyrics.js';
import { MediaSessionManager } from './audio-player/media-session-manager.js';
import { createMediaSessionAnchor } from './audio-player/media-session-anchor.js';
import { OpenHomePlaybackAdapter } from './audio-player/openhome-playback-adapter.js';
import { AirPlayPlayback } from './audio-player/airplay-playback.js';
import { WakeLockManager } from '../utils/wake-lock-manager.js';
import { createRecentlyPlayedTracker } from '../library/playlists/recently-played-tracker.js';
import { normalizeWebAudioPreferences } from '../electron/webSettingsStorage.js';
import { computeAutoTarget, getLoudnessClient, replayGainSettings } from './audio-player/replay-gain.js';
import { playbackLoudnessPolicy } from './audio-player/playback-loudness.js';

export class AudioPlayer {
  constructor(audioManager, { playbackSession = null } = {}) {
    this.audioManager = audioManager;
    this.playbackSession = audioManager.isAndroid ? null : playbackSession;
    this._audioContext = audioManager.audioContext ?? null;
    this.audioElement = null;
    const initialPreferences = typeof window !== 'undefined'
      ? (window.audioPreferences || window.electronIntegration?.audioPreferences)
      : null;
    const preferences = normalizeWebAudioPreferences(initialPreferences || {});
    this.gaplessPlayback = preferences.gaplessPlayback !== false;
    this.replayGain = replayGainSettings(preferences);
    this.refreshReplayGainTarget();

    // Initialize centralized state manager first
    this.stateManager = new StateManager(this);
    const windowRef = typeof window !== 'undefined' ? window : null;
    this.recentlyPlayedTracker = createRecentlyPlayedTracker({
      stateManager: this.stateManager,
      recordTrack: async trackUid => {
        const manager = windowRef?.uiManager?.ensureLibraryManager
          ? await windowRef.uiManager.ensureLibraryManager()
          : windowRef?.uiManager?.libraryManager;
        return manager?.playlists?.recordRecentlyPlayed?.(trackUid) ?? { kind: 'noop' };
      }
    });
    this.wakeLockManager = new WakeLockManager({
      layoutMode: windowRef?.uiManager?.layoutMode,
      stateManager: this.stateManager,
      navigatorRef: windowRef?.navigator,
      documentRef: windowRef?.document,
      powerStateProvider: audioManager?.powerPolicyController || null
    });
    
    // Initialize sub-modules with state manager reference
    this.playbackManager = new PlaybackManager(this);
    this.ui = new AudioPlayerUI(this);
    this.contextManager = audioManager.isAndroid
      ? new AndroidPlayerContext(this, audioManager)
      : new AudioContextManager(this, audioManager);
    this.trackLyrics = new TrackLyrics(this);
    this.mediaSessionManager = new MediaSessionManager(this,
      audioManager.isAndroid ? { navigatorRef: null } : undefined);
    this.openHomePlaybackAdapter = null;
    this.airPlayPlayback = new AirPlayPlayback(this);
    // Mobile browsers only surface mediaSession metadata, headset keys, and
    // background playback for pages that play a media element. The player
    // renders through Web Audio only, so anchor the session with a silent
    // element that stays outside the audio graph.
    this.mediaSessionAnchor = createMediaSessionAnchor({
      stateManager: this.stateManager,
      windowRef,
      isElectron: !!(audioManager.isAndroid || windowRef?.electronAPI ||
        windowRef?.electronIntegration?.isElectron ||
        windowRef?.electronIntegration?.isElectronEnvironment?.())
    });

    // Set up state manager listeners
    this.setupStateManagerListeners();
    this.audioManager?.powerPolicyController?.attachPlayer?.(this);
    
    // Load saved player state
    this.stateRestored = this.playbackManager.loadPlayerState().then(() => {
      if (this.ui.container) {
        this.ui.updatePlayerUIState();
      }
    }).catch(() => {});
  }

  get audioContext() {
    if (!this._audioContext) {
      this._audioContext = this.audioManager?.contextManager?.audioContext ??
        this.audioManager?.audioContext ?? null;
    }
    return this._audioContext;
  }

  set audioContext(audioContext) {
    this._audioContext = audioContext ?? null;
  }

  async applyGaplessPlaybackPreference(enabled) {
    const normalized = enabled !== false;
    // Calling the context operation first synchronously invalidates any
    // prepared next generation before the preference reaches other player state.
    const cleanup = this.contextManager.applyGaplessPlaybackPreference(normalized);
    this.gaplessPlayback = normalized;
    this.stateManager.updateState({ seamlessMode: this.gaplessPlayback }, 'gapless_preference_change');
    this.playbackManager.seamlessMode = this.gaplessPlayback;
    return cleanup;
  }

  /**
   * Apply new ReplayGain settings to the playing and the prepared next track at once.
   * The factor stays out of the volume UI and the player state.
   */
  async applyReplayGainPreference(settings) {
    const previousPolicy = playbackLoudnessPolicy(this.replayGain);
    this.replayGain = { ...settings };
    const ready = this.refreshReplayGainTarget();
    if (playbackLoudnessPolicy(settings) !== previousPolicy) this.contextManager.refreshActiveRegionTransportPlan();
    await ready;
    return this.contextManager.applyReplayGainPreference();
  }

  refreshReplayGainTarget(client = null) {
    const settings = this.replayGain;
    if (settings.target !== 'auto' || settings.mode === 'off') {
      this.replayGainReady = null;
      return null;
    }
    const ready = Promise.resolve().then(async () => {
      let stats;
      try {
        const catalog = client ?? await getLoudnessClient();
        stats = await catalog?.getLoudnessStats?.({ coverage: settings.autoCoverage });
      } catch (error) {
        console.debug('Library loudness target could not be read:', error);
      }
      if (this.replayGainReady === ready) settings.autoTarget = computeAutoTarget(settings, stats);
    });
    this.replayGainReady = ready;
    return ready;
  }

  applyPlaybackSpeed(speed) {
    this.stateManager.updateState({ playbackSpeed: speed }, 'playback_speed_change');
    this.contextManager.applyPlaybackSpeed();
  }

  setVolume(volume) {
    this.contextManager.setPlayerVolume(volume);
    this.playbackManager?.saveExplicitPlayerSetting?.('playerVolume');
  }

  setMute(mute) {
    this.contextManager.setPlayerMute(mute);
    this.playbackManager?.saveExplicitPlayerSetting?.('playerMute');
  }

  applyPreservePitch(enabled) {
    this.stateManager.updateState({ preservePitch: enabled }, 'preserve_pitch_change');
    // The speed is unchanged, so the next-track buffer and backend stay as they are.
    this.contextManager.applyPlaybackSpeedToElement(this.audioElement);
  }

  activateOpenHomePlaybackAdapter() {
    if (!this.openHomePlaybackAdapter) {
      this.openHomePlaybackAdapter = new OpenHomePlaybackAdapter(this);
    }
    return this.openHomePlaybackAdapter;
  }
  
  /**
   * Enhanced loadFiles with seamless playback support
   * @param {(string[]|File[])} files - Array of file paths or File objects to load
   * @param {boolean} append - Whether to append to existing playlist or replace it
   * @param {number|null} insertAt - Optional insertion index for append operations
   */
  async loadFiles(files, append = false, insertAt = null) {
    if (this.contextManager.nativeQueueOwned) {
      if (append) await this.playbackManager.loadFiles(files, true, insertAt);
      else {
        const tracks = files.map(file => this.playbackManager.createTrackEntry(file)).filter(Boolean);
        if (!tracks.length) return false;
        this.contextManager.nativeTracks = tracks;
        await this.contextManager.replaceNativeQueue({ tracks });
        if (!this.ui.container) this.ui.createPlayerUI();
        await this.contextManager.play();
      }
      return true;
    }
    // Start the resume while transient user activation is still available.
    // File loading and decoding below can outlive WebKit's activation window.
    const gestureResume = this.resumeAudioContextInGesture();
    // Stop the old source before activating the replacement queue.
    const stopOldPlayback = this.stop({ saveSession: false });
    const stopTokenBefore = this.contextManager?.stopRequestToken;
    this.playbackManager.loadFiles(files, append, insertAt);
    if (!this.ui.container) {
      this.ui.createPlayerUI();
    }
    return this.playbackManager.runWithPlaybackPending(async () => {
      // Capture the token before waiting so a later Stop remains a hard barrier.
      const [resumeReady] = await Promise.all([
        gestureResume,
        stopOldPlayback.then(() => true)
      ]);
      const pausedDuringLoad = typeof stopTokenBefore === 'number' &&
        this.contextManager?.stopRequestToken !== stopTokenBefore;
      if (pausedDuringLoad || !resumeReady) return false;
      const result = await this.playbackManager.selectQueueOrdinal(
        this.stateManager.getCurrentTrackIndex(),
        {
          play: true,
          userInitiated: true,
          skipUnavailable: true,
          playbackReady: resumeReady
        }
      );
      const stoppedDuringSelection = typeof stopTokenBefore === 'number' &&
        this.contextManager?.stopRequestToken !== stopTokenBefore;
      return result?.accepted === true && !stoppedDuringSelection;
    }, 3);
  }
  
  /**
   * Enhanced loadTrack with unified state management
   * @param {number} index - Index of the track to load
   */
  async loadTrack(index) {
    const track = this.playbackManager.getTrack(index);
    if (!track) {
      return false;
    }
    // UNIFIED STATE: Use context manager's loadTrack method.
    // Propagate the load result so callers can skip the follow-up play()
    // when the load was aborted by a user pause/stop.
    return await this.contextManager.loadTrack(track) !== false;
  }
  
  /**
   * Kick a suspended AudioContext resume synchronously within the caller's
   * user-gesture call stack. WebKit only honors resume() while the gesture's
   * transient activation is alive, so this must run before any awaits.
   */
  resumeAudioContextInGesture() {
    if (this.audioManager.isAndroid) return Promise.resolve(true);
    try {
      const controller = this.audioManager?.powerPolicyController;
      const result = controller?.enabled
        ? controller.beginUserGestureResume?.(
            this.contextManager?.getPlaybackResumeKind?.() || 'player-only-play'
          )
        : this.audioManager?.contextManager?.resumeAudioContext?.();
      return Promise.resolve(result ?? true).then(value => value !== false, () => false);
    } catch (_) {
      return Promise.resolve(false);
    }
  }

  /**
   * Resume playback for an explicit command received from a remote controller.
   * Electron permits this path without a DOM user-activation event.
   */
  resumeAudioContextForRemotePlayback() {
    if (this.audioManager.isAndroid) return Promise.resolve(true);
    try {
      const controller = this.audioManager?.powerPolicyController;
      const result = controller?.enabled
        ? controller.ensureActive?.(
            this.contextManager?.getPlaybackResumeKind?.() || 'player-only-play'
          )
        : this.audioManager?.contextManager?.resumeAudioContext?.();
      return Promise.resolve(result ?? true).then(value => value !== false, () => false);
    } catch (_) {
      return Promise.resolve(false);
    }
  }

  /**
   * Play the current track
   * @param {boolean} userInitiated - Whether this command is running in a user gesture
   */
  async play(userInitiated = true, options) {
    return await this.playbackManager.play(userInitiated, options);
  }
  
  /**
   * Pause the current track
   */
  async pause(options) {
    await this.playbackManager.pause(options);
  }
  
  /**
   * Toggle between play and pause
   */
  async togglePlayPause() {
    await this.playbackManager.togglePlayPause();
  }
  
  /**
   * Stop playback and reset position
   */
  async stop(options) {
    if (this.airPlayPlayback?.active) return this.airPlayPlayback.stopSession();
    await this.playbackManager.stop(options);
  }
  
  /**
   * Play the previous track
   * @param {boolean} userInitiated - Whether this command is running in a user gesture
   */
  async playPrevious(userInitiated = true) {
    return this.playbackManager.playPrevious(userInitiated);
  }
  
  /**
   * Play the next track
   * @param {boolean} userInitiated - Whether this was initiated by user action (default: true)
   */
  async playNext(userInitiated = true) {
    return this.playbackManager.playNext(userInitiated);
  }
  
  /**
   * Fast forward the current track by 10 seconds
   */
  fastForward() {
    this.playbackManager.fastForward(true);
  }
  
  /**
   * Rewind the current track by 10 seconds
   */
  rewind() {
    this.playbackManager.rewind(true);
  }
  
  /**
   * Set up state manager listeners for UI updates
   * Note: Most UI updates are now handled automatically by AudioPlayerUI's state monitoring
   */
  setupStateManagerListeners() {
    // Release live notes before preparing a track can take over the MIDI transport.
    this.stateManager.addListener('isPlaybackPending', () => {
      this.audioManager.dispatchEvent?.('playerPlaybackPendingChanged');
    });

    // Listen for UI state changes that require special handling
    this.stateManager.addListener('seekBarEnabled', (enabled) => {
      if (this.ui?.audioPlayer === this && this.ui.seekBar) {
        this.ui.seekBar.disabled = !enabled;
      }
    });
    
    this.stateManager.addListener('controlsEnabled', (enabled) => {
      if (this.ui?.audioPlayer === this) {
        const controls = [
          this.ui.playPauseButton,
          this.ui.stopButton,
          this.ui.prevButton,
          this.ui.nextButton,
          this.ui.repeatButton,
          this.ui.shuffleButton,
          this.ui.speedButton
        ];
        
        controls.forEach(control => {
          if (control) {
            control.disabled = !enabled;
          }
        });
      }
    });
  }
  
  /**
   * NEW: Enhanced close method with proper cleanup
   */
  close({ force = false } = {}) {
    if (!force && window.uiManager?.shouldRetainAudioPlayerForOpenHome?.(this)) {
      this.playbackManager.savePlayerState();
      const release = this.playbackManager.blockPlaybackSessionWrites?.({ suppress: true });
      void this.stop({ saveSession: false }).catch(() => {}).finally(release);
      this.ui.removeUI();
      return false;
    }

    if (!force) this.playbackManager.removePlaybackSession?.();
    console.log('[AudioPlayer] Closing audio player');
    
    // Save player state
    this.playbackManager.savePlayerState();
    
    // Disconnect audio context
    this.airPlayPlayback?.dispose();
    this.contextManager.disconnect();
    this.contextManager.clearNextTrackBuffer();
    
    // Remove UI
    this.ui.removeUI();
    
    // Dispose playback manager
    this.playbackManager.dispose();

    // Clear OS-level media controls and metadata
    this.mediaSessionManager?.dispose();
    this.mediaSessionAnchor?.dispose();
    this.openHomePlaybackAdapter?.dispose();

    // Release screen wake lock, if held
    this.wakeLockManager?.dispose();
    this.recentlyPlayedTracker?.destroy();
    this.audioManager?.powerPolicyController?.detachPlayer?.(this);

    // Clean up references
    this.audioElement = null;
    if (window.uiManager) {
      window.uiManager.audioPlayer = null;
    }
    
    console.log('[AudioPlayer] Audio player closed');
    return true;
  }
  
}
