import { getSettingsStorage } from '../../settings-storage.js';
import { isIOSHost } from '../../ios/bridge.js';
/**
 * AudioPlayerUI - Handles player UI creation and management
 * Manages user input and display updates
 * UNIFIED STATE MANAGEMENT: UI automatically updates based on state changes
 */

import { validateSelectionDescriptor } from '../../library/repository/selection-descriptor.js';
import { updateRangeFill } from '../range-fill.js';
import { escapeHtml } from '../../utils/escape-html.js';
import { isPwaNetworkArtworkUrl } from '../../network-music/pwa-connection.js';
import { SynchronizedVideo } from './synchronized-video.js';
import { formatTrackInformation, getTrackInformation } from './track-information.js';
import {
  PLAYBACK_SPEED_MAX,
  PLAYBACK_SPEED_MIN,
  PLAYBACK_SPEED_STEP,
  PLAYBACK_SPEED_STEPS,
  normalizePlaybackSpeed
} from './playback-speed.js';

const VIDEO_GESTURE_INTERVAL = 500;
const VIDEO_GESTURE_MOVEMENT = 10;

const SPEED_SLIDER_MAX = 4000;
const SPEED_SLIDER_RATIO = PLAYBACK_SPEED_MAX / PLAYBACK_SPEED_MIN;

function speedToSliderPosition(speed) {
  return Math.round(Math.log(speed / PLAYBACK_SPEED_MIN) / Math.log(SPEED_SLIDER_RATIO) * SPEED_SLIDER_MAX);
}

function sliderPositionToSpeed(position) {
  return normalizePlaybackSpeed(PLAYBACK_SPEED_MIN * SPEED_SLIDER_RATIO ** (position / SPEED_SLIDER_MAX));
}

// Inline transport-control icons (colored white via the .player-button CSS rule).
// Kept as a shared map so play/pause and repeat icon swaps reuse the same markup.
const PLAYER_ICONS = {
  mute: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4zM16 9l6 6M22 9l-6 6"/></svg>',
  play: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round" draggable="false"><path d="M8 5.14a1 1 0 0 1 1.52-.85l10.5 6.86a1 1 0 0 1 0 1.7L9.52 19.71A1 1 0 0 1 8 18.86z"/></svg>',
  pause: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round" stroke-linecap="round" draggable="false"><rect x="7" y="5" width="3.6" height="14" rx="1.4"/><rect x="13.4" y="5" width="3.6" height="14" rx="1.4"/></svg>',
  stop: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round" stroke-linecap="round" draggable="false"><rect x="6" y="6" width="12" height="12" rx="2.2"/></svg>',
  previous: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round" stroke-linecap="round" draggable="false"><path d="M13 7.15a.8.8 0 0 0-1.25-.66l-7.2 5.05a.9.9 0 0 0 0 1.48l7.2 5.05A.8.8 0 0 0 13 17.4z"/><path d="M20 7.15a.8.8 0 0 0-1.25-.66l-6.2 4.45a.9.9 0 0 0 0 1.48l6.2 4.45A.8.8 0 0 0 20 17.4z"/></svg>',
  next: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round" stroke-linecap="round" draggable="false"><path d="M11 6.6a.8.8 0 0 1 1.25-.66l7.2 5.05a.9.9 0 0 1 0 1.48l-7.2 5.05A.8.8 0 0 1 11 16.85z"/><path d="M4 6.6a.8.8 0 0 1 1.25-.66l6.2 4.45a.9.9 0 0 1 0 1.48l-6.2 4.45A.8.8 0 0 1 4 16.85z"/></svg>',
  shuffle: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.8-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/></svg>',
  repeat: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>',
  repeat1: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11.3 10.3 13 9.5V15" stroke-width="1.8"/></svg>',
  close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  expand: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="m6 9 6 6 6-6"/></svg>',
  collapse: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="m6 15 6-6 6 6"/></svg>',
  miniPlayer: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="M4 9h6V3M20 15h-6v6"/><path d="m10 9-7-7M14 15l7 7"/></svg>',
  restore: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="M10 3H4v6M14 21h6v-6"/><path d="m4 3 7 7M20 21l-7-7"/></svg>',
  pin: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" draggable="false"><path d="m14 4 6 6-3 1-4 4-1 4-7-7 4-1 4-4z"/><path d="m9 16-5 5"/></svg>'
};

// Desktop-only preference: whether the player is expanded to show the
// artwork and queue below the transport row.
const PLAYER_QUEUE_EXPANDED_STORAGE_KEY = 'playerQueueExpanded';

function readStoredQueueExpanded() {
  try {
    return getSettingsStorage()?.getItem?.(PLAYER_QUEUE_EXPANDED_STORAGE_KEY) === 'true';
  } catch (_) {
    return false;
  }
}

function storeQueueExpanded(expanded) {
  try {
    getSettingsStorage()?.setItem?.(PLAYER_QUEUE_EXPANDED_STORAGE_KEY, expanded ? 'true' : 'false');
  } catch (_) {
    // Storage may be unavailable (private mode); the toggle still works for the session.
  }
}

const PLAYER_ARTWORK_PLACEHOLDER = '<svg width="72" height="72" viewBox="0 0 72 72" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" draggable="false"><path d="M28 50V20l24-5v30"/><circle cx="22" cy="50" r="7"/><circle cx="46" cy="45" r="7"/></svg>';

export class AudioPlayerUI {
  constructor(audioPlayer) {
    this.audioPlayer = audioPlayer;
    this.localAudioPlayer = audioPlayer;
    this.container = null;
    this.trackNameDisplay = null;
    this.seekBar = null;
    this.isSeeking = false;
    this.timeDisplay = null;
    this.playPauseButton = null;
    this.stopButton = null;
    this.prevButton = null;
    this.nextButton = null;
    this.repeatButton = null;
    this.shuffleButton = null;
    this.speedButton = null;
    this.volumeSlider = null;
    this.volumeValue = null;
    this.muteButton = null;
    this.closeButton = null;
    this.expandButton = null;
    this.miniPlayerButton = null;
    this.restoreButton = null;
    this.pinButton = null;
    this.desktopQueueExpanded = readStoredQueueExpanded();
    this.lastAutoExpandedVideoSource = null;
    this.artworkImage = null;
    this.videoElement = null;
    this.video = new SynchronizedVideo();
    this.videoRaf = null;
    this.onVideoLoaded = () => {
      this.refreshVideoPlayback();
      this.refreshVideoRotation();
    };
    this.videoExpanded = false;
    this.videoRotated = false;
    this.videoViewportWidth = 0;
    this.videoViewportHeight = 0;
    this.onVideoViewportChange = () => this.refreshVideoRotation();
    this.videoControlsTimer = null;
    this.videoGestureTimer = null;
    this.videoGesture = null;
    this.videoPointer = null;
    this.onVideoKeyDown = event => {
      if (event.key === 'Escape' && this.videoExpanded && !this.playerPopup?.contains(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        this.setVideoExpanded(false);
        this.videoExpandButton?.focus();
      }
    };
    this.mobileTrackPresentationPending = false;
    this.trackPresentationGeneration = 0;
    this.pendingArtworkPreload = null;
    this.pendingArtworkPreloadUrl = null;
    this.lastAppliedArtworkUrl = null;
    this.playlistDisplay = null;
    this.playerPopup = null;
    this.playerPopupCleanup = null;
    this.playerPopupReturnFocus = null;
    this.queueDrag = null;
    this.positionRaf = null;
    this._powerUiEnabled = true;
    this.isDisposed = false;
    this.documentRef = globalThis.document || null;
    this.onVisibilityChange = () => {
      const player = this.container;
      if (this.documentRef?.visibilityState === 'visible' && isIOSHost() && this.isMobileLayout() &&
          this.documentRef.body?.classList.contains('view-player') && player?.isConnected && !this.videoExpanded) {
        // After iOS unlock, WKWebView's scroll layer can disagree with the DOM offset and misdirect taps.
        const { scrollTop } = player;
        const overflow = player.style.overflow;
        player.style.overflow = 'clip';
        void player.scrollTop; // Update layout with the scroll layer disabled.
        player.style.overflow = overflow;
        player.scrollTop = scrollTop;
      }
      this.refreshPowerUiScheduling();
      this.refreshVideoPlayback();
    };
    this.documentRef?.addEventListener?.('visibilitychange', this.onVisibilityChange);
    
    // State change listeners
    this.stateListeners = [];
    
    // Initialize state monitoring
    this.initStateMonitoring();
  }
  
  /**
   * Initialize state monitoring for automatic UI updates
   */
  initStateMonitoring() {
    const stateManager = this.audioPlayer.stateManager;
    if (!stateManager || this.stateListeners.length > 0) return;

    const addStateListener = (key, callback) => {
      stateManager.addListener(key, callback);
      this.stateListeners.push({ key, callback });
    };
    
    // Listen to all state changes
    addStateListener('*', (newValue, key, source) => {
      this.handleStateChange(key, newValue, source);
    });
    
    // Listen to specific state changes
    addStateListener('currentTrack', (track) => {
      this.resetVideoGestures();
      this.updateVideoPresentation();
      this.updateControlsState();
      this.handleCurrentTrackChange(track);
      this.notifyLibraryNowPlaying(track);
    });

    addStateListener('playbackMode', () => {
      this.updateControlsState();
      this.updateVideoPresentation();
    });

    addStateListener('currentTrackName', () => {
      this.updateTrackDisplay();
    });
    addStateListener('liveInputInformation', () => this.updateTrackDisplay());

    addStateListener('artworkUrl', (artworkUrl) => {
      this.handleArtworkUrlChange(artworkUrl);
    });

    addStateListener('isTrackPresentationPending', (isPending) => {
      this.handleTrackPresentationPending(isPending);
    });

    addStateListener('isPlaybackPending', () => {
      this.updateLoadingState();
    });

    addStateListener('playlist', () => {
      this.updatePlaylistDisplay();
      this.notifyLibraryNowPlaying();
    });

    addStateListener('queueWindow', () => {
      if (stateManager.getStateSnapshot().sequenceKind === 'catalog') this.updatePlaylistDisplay();
    });

    addStateListener('currentTrackIndex', () => {
      // Move the active highlight and reveal it without rebuilding the queue,
      // which would flicker and reset the current scroll position.
      this.updatePlaylistActiveState();
      this.notifyLibraryNowPlaying();
    });
    
    addStateListener('currentTrackPosition', (position) => {
      if (stateManager.getStateSnapshot().isPlaying && !this.audioPlayer.isRemote) {
        this.schedulePositionUpdate();
      } else {
        this.updateTimeDisplay();
      }
      this.refreshVideoPlayback();
    });
    
    addStateListener('currentTrackDuration', (duration) => {
      this.updateTimeDisplay();
    });
    
    addStateListener('isPlaying', (isPlaying) => {
      if (isPlaying) this.flashSilentPlaybackControls();
      this.updatePlayPauseButton();
      this.updateTimeDisplay();
      this.refreshPowerUiScheduling();
      this.updateVideoPresentation();
    });
    
    addStateListener('playbackSpeed', () => this.refreshVideoPlayback());

    addStateListener('isPaused', (isPaused) => {
      this.updatePlayPauseButton();
    });
    
    addStateListener('isStopped', (isStopped) => {
      this.updateTimeDisplay();
      this.updatePlayPauseButton();
    });
  }

  setPlaybackTarget(player = this.localAudioPlayer) {
    if (this.audioPlayer === player) return;
    this.isSeeking = false;
    this.closePlayerPopup();
    this.resetVideoGestures();
    this.setVideoExpanded(false);
    this.removeStateListeners();
    this.cancelArtworkPreload();
    this.trackPresentationGeneration += 1;
    this.mobileTrackPresentationPending = false;
    this.audioPlayer = player;
    if (this.closeButton) this.closeButton.disabled = false;
    this.initStateMonitoring();
    if (this.container) {
      this.syncVolumeControls();
      this.updateVideoPresentation();
      this.updateTrackDisplay();
      this.updateArtwork();
      this.updatePlaylistDisplay();
      this.updateTimeDisplay();
      this.updatePlayPauseButton();
      this.updatePlayerUIState();
      this.updateLoadingState();
    }
    this.refreshPowerUiScheduling();
    window.uiManager?.mobileNav?.attachPlayerState?.();
  }

  updateControlsState() {
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
    const enabled = state?.controlsEnabled !== false;
    const capabilities = state?.transportCapabilities;
    for (const [control, action] of [
      [this.playPauseButton, state?.isPlaying ? 'pause' : 'play'],
      [this.stopButton, 'stop'], [this.prevButton, 'previous'], [this.nextButton, 'next'],
      [this.repeatButton, 'repeat'], [this.shuffleButton, 'shuffle'], [this.speedButton, 'speed']
    ]) {
      if (control) control.disabled = !enabled || (capabilities && capabilities[action] !== true) ||
        (control === this.shuffleButton && state?.repeatMode === 'ONE');
    }
    if (this.seekBar) this.seekBar.disabled = state?.seekBarEnabled === false;
    if (this.speedButton) {
      const fixedSpeed = this.audioPlayer.contextManager?.requiresNormalSpeed === true;
      this.speedButton.hidden = this.audioPlayer.isRemote === true || fixedSpeed;
      if (fixedSpeed && this.playerPopup?.getAttribute('data-kind') === 'speed') this.closePlayerPopup();
    }
    if (this.audioPlayer.isRemote) {
      for (const item of this.playlistDisplay?.querySelectorAll('.player-playlist-item') ?? []) {
        item.disabled = !enabled || capabilities?.seekId !== true;
      }
    }
    if (this.volumeSlider) {
      this.volumeSlider.hidden = this.audioPlayer.isRemote ? capabilities?.volume !== true : false;
      this.volumeSlider.disabled = !enabled || state?.liveInputActive === true || (capabilities != null && capabilities.volume !== true);
      this.volumeSlider.max = String(state?.volumeMax ?? 100);
      this.volumeSlider.step = String(state?.volumeStep ?? 1);
      this.volumeSlider.value = String(state?.volume ?? 100);
      updateRangeFill(this.volumeSlider);
      if (this.volumeValue) {
        this.volumeValue.hidden = this.volumeSlider.hidden;
        this.volumeValue.textContent = this.volumeSlider.value;
      }
    }
    if (this.muteButton) {
      this.muteButton.hidden = this.audioPlayer.isRemote ? capabilities?.mute !== true : false;
      this.muteButton.disabled = !enabled || state?.liveInputActive === true || (capabilities != null && capabilities.mute !== true);
      const muted = (this.audioPlayer.isRemote ? state?.mute : state?.playerMute) === true;
      this.muteButton.setAttribute('aria-pressed', String(muted));
      this.muteButton.setAttribute('data-active', String(muted));
    }
  }

  flashSilentPlaybackControls() {
    const state = this.audioPlayer.stateManager?.getStateSnapshot();
    if (this.audioPlayer.isRemote || state?.liveInputActive) return;
    for (const [control, silent] of [
      [this.muteButton, state?.playerMute === true],
      [this.volumeSlider, state?.volume === 0],
      [this.volumeValue, state?.volume === 0]
    ]) {
      if (!control) continue;
      control.classList.remove('player-silence-feedback');
      if (!silent) continue;
      void control.offsetWidth;
      control.classList.add('player-silence-feedback');
    }
  }

  syncVolumeControls() {
    this.volumeSlider?.parentNode?.removeChild(this.volumeSlider);
    this.volumeValue?.parentNode?.removeChild(this.volumeValue);
    this.muteButton?.parentNode?.removeChild(this.muteButton);
    this.volumeSlider = null;
    this.volumeValue = null;
    this.muteButton = null;
    if (!this.container) return;
    const target = this.audioPlayer;
    const slider = document.createElement('input');
    slider.className = 'player-volume';
    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    slider.step = '1';
    slider.hidden = true;
    slider.title = window.uiManager ? window.uiManager.t('networkMusic.volume') : 'Volume';
    slider.setAttribute('aria-label', slider.title);
    slider.addEventListener('input', () => {
      if (this.audioPlayer !== target) return;
      this.volumeValue.textContent = slider.value;
      return target.setVolume?.(Number(slider.value));
    });
    this.container.querySelector('.player-controls').insertBefore(slider,
      this.miniPlayerButton || this.expandButton || this.closeButton);
    this.volumeSlider = slider;
    const value = document.createElement('span');
    value.className = 'player-volume-value';
    value.hidden = true;
    value.setAttribute('aria-hidden', 'true');
    slider.parentNode.insertBefore(value, slider.nextSibling ?? null);
    this.volumeValue = value;
    const mute = document.createElement('button');
    mute.type = 'button';
    mute.className = 'player-button player-mute';
    mute.innerHTML = PLAYER_ICONS.mute;
    mute.title = window.uiManager ? window.uiManager.t('networkMusic.mute') : 'Mute';
    mute.setAttribute('aria-label', mute.title);
    mute.hidden = true;
    mute.setAttribute('aria-pressed', 'false');
    mute.addEventListener('click', () => {
      if (this.audioPlayer !== target) return;
      const state = target.stateManager.getStateSnapshot();
      return target.setMute?.((target.isRemote ? state.mute : state.playerMute) !== true);
    });
    slider.parentNode.insertBefore(mute, slider.nextSibling ?? null);
    this.muteButton = mute;
  }

  canRunPlayerUi() {
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
    const context = this.audioPlayer.audioContext;
    // Remote and Android native players advance without a local AudioContext.
    return !this.isDisposed && this._powerUiEnabled && !this.documentRef?.hidden &&
      state?.isPlaying === true && (this.audioPlayer.isRemote ||
        this.audioPlayer.contextManager?.nativeQueueOwned === true || (this.audioPlayer.audioManager?.processingContextState ?? context?.state) === 'running');
  }

  schedulePositionUpdate() {
    if (!this.canRunPlayerUi() || this.positionRaf !== null) return;
    this.positionRaf = requestAnimationFrame(() => {
      this.positionRaf = null;
      if (!this.canRunPlayerUi()) return;
      this.audioPlayer.audioManager?.incrementPowerDiagnostic?.('playerPositionRafCallbacks');
      this.updateTimeDisplay();
      this.schedulePositionUpdate();
    });
  }

  setPowerUiEnabled(enabled) {
    this._powerUiEnabled = enabled !== false;
    this.refreshPowerUiScheduling();
    this.refreshVideoPlayback();
  }

  refreshPowerUiScheduling() {
    if (this.canRunPlayerUi()) {
      this.schedulePositionUpdate();
      return;
    }
    if (this.positionRaf !== null) {
      cancelAnimationFrame(this.positionRaf);
      this.positionRaf = null;
    }
  }

  removeStateListeners() {
    const stateManager = this.audioPlayer?.stateManager;
    if (stateManager?.removeListener) {
      this.stateListeners.forEach(({ key, callback }) => {
        stateManager.removeListener(key, callback);
      });
    }
    this.stateListeners = [];
  }
  
  /**
   * Handle state changes and update UI accordingly
   */
  handleStateChange(key, newValue, source) {
    if (['controlsEnabled', 'seekBarEnabled', 'transportCapabilities', 'repeatMode', 'shuffleMode', 'volume', 'volumeMax', 'volumeStep', 'mute', 'playerMute', 'liveInputActive'].includes(key)) {
      this.updatePlayerUIState();
    }
  }
  
  /**
   * Create the player UI
   */
  createPlayerUI() {
    this.isDisposed = false;
    this.initStateMonitoring();
    window.addEventListener?.('resize', this.onVideoViewportChange);

    // Create container
    const container = document.createElement('div');
    container.className = 'audio-player';
    container.setAttribute('data-dpad-region', '');
    
    // Set initial play/pause and repeat icons based on state
    const ICON = PLAYER_ICONS;
    const state = this.audioPlayer.stateManager?.getStateSnapshot();
    const repeatIcon = state?.repeatMode === 'ONE' ? ICON.repeat1 : ICON.repeat;
    const miniPlayerControls = window.electronAPI ? `
        <button class="player-button mini-player-button" title="${window.uiManager ? window.uiManager.t('ui.title.miniPlayer') : 'Mini player'}">${ICON.miniPlayer}</button>
        <button class="player-button restore-button" title="${window.uiManager ? window.uiManager.t('ui.title.exitMiniPlayer') : 'Exit mini player'}">${ICON.restore}</button>
        <button class="player-button pin-button" title="${window.uiManager ? window.uiManager.t('ui.title.alwaysOnTop') : 'Always on top'}" aria-pressed="false">${ICON.pin}</button>
    ` : '';

    container.innerHTML = `
     <h2>Player</h2>
     <div class="player-artwork">
       <div class="player-artwork-placeholder" aria-hidden="true">${PLAYER_ARTWORK_PLACEHOLDER}</div>
       <img class="player-artwork-image" alt="" hidden>
       <div class="player-loading-spinner player-loading-spinner-artwork" role="status" aria-label="Loading"></div>
     </div>
     <div class="track-name-container">
       <div class="player-loading-spinner player-loading-spinner-inline" role="status" aria-label="Loading"></div>
       <div class="track-name">No track loaded</div>
     </div>
     <div class="player-controls">
        <input type="range" class="seek-bar" min="0" max="100" value="0" step="0.1">
        <div class="time-display">00:00</div>
        <button class="player-button play-pause-button" title="${window.uiManager ? window.uiManager.t('ui.title.playPause') : 'Play or pause'}">${ICON.play}</button>
        <button class="player-button stop-button" title="${window.uiManager ? window.uiManager.t('ui.title.stop') : 'Stop'}">${ICON.stop}</button>
        <button class="player-button prev-button" title="${window.uiManager ? window.uiManager.t('ui.title.prevTrack') : 'Previous track'}">${ICON.previous}</button>
        <button class="player-button next-button" title="${window.uiManager ? window.uiManager.t('ui.title.nextTrack') : 'Next track'}">${ICON.next}</button>
        <button class="player-button repeat-button" title="${window.uiManager ? window.uiManager.t('ui.title.repeat') : 'Toggle repeat mode'}">${repeatIcon}</button>
        <button class="player-button shuffle-button" title="${window.uiManager ? window.uiManager.t('ui.title.shuffle') : 'Toggle shuffle'}">${ICON.shuffle}</button>
        <button class="player-button speed-button" type="button" title="${window.uiManager ? window.uiManager.t('ui.title.playbackSpeed') : 'Playback speed'}" aria-haspopup="dialog" aria-expanded="false">${state?.playbackSpeed ?? 1}x</button>
        ${miniPlayerControls}
        <button class="player-button expand-button" title="${window.uiManager ? window.uiManager.t('ui.title.expandPlayer') : 'Expand player'}">${this.desktopQueueExpanded ? ICON.collapse : ICON.expand}</button>
        <button class="player-button close-button" title="${window.uiManager ? window.uiManager.t('ui.title.closePlayer') : 'Close player'}">${ICON.close}</button>
        <div class="player-playlist" aria-label="Playlist"></div>
      </div>
    `;

    // Store references to UI elements
    this.container = container;
    this.trackNameDisplay = container.querySelector('.track-name');
    this.seekBar = container.querySelector('.seek-bar');
    this.timeDisplay = container.querySelector('.time-display');
    this.playPauseButton = container.querySelector('.play-pause-button');
    this.stopButton = container.querySelector('.stop-button');
    this.prevButton = container.querySelector('.prev-button');
    this.nextButton = container.querySelector('.next-button');
    this.repeatButton = container.querySelector('.repeat-button');
    this.shuffleButton = container.querySelector('.shuffle-button');
    this.speedButton = container.querySelector('.speed-button');
    this.closeButton = container.querySelector('.close-button');
    this.expandButton = container.querySelector('.expand-button');
    this.miniPlayerButton = container.querySelector('.mini-player-button');
    this.restoreButton = container.querySelector('.restore-button');
    this.pinButton = container.querySelector('.pin-button');
    this.syncVolumeControls();
    this.artworkImage = container.querySelector('.player-artwork-image');
    this.artworkImage.addEventListener('error', () => this.applyArtwork(''));
    this.videoExpandButton = document.createElement('button');
    this.videoExpandButton.className = 'player-button player-video-expand';
    this.videoExpandButton.type = 'button';
    this.videoExpandButton.hidden = true;
    this.videoExpandButton.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6"/></svg>';
    this.artworkImage.parentNode.appendChild(this.videoExpandButton);
    this.videoExpandButton.addEventListener('click', () => this.setVideoExpanded(!this.videoExpanded));
    if (isIOSHost()) {
      this.iosPipButton = document.createElement('button');
      this.iosPipButton.className = 'player-button player-video-expand ios-video-pip';
      this.iosPipButton.type = 'button';
      this.iosPipButton.hidden = true;
      this.iosPipButton.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="2" y="4" width="20" height="15" rx="2"/><rect x="12" y="11" width="7" height="5" rx="1"/></svg>';
      this.iosPipButton.addEventListener('click', () => this.toggleIOSPip());
      this.artworkImage.parentNode.appendChild(this.iosPipButton);
    }
    for (const eventName of ['pointerenter', 'pointermove', 'pointerdown', 'focusin', 'keydown']) {
      container.addEventListener(eventName, () => this.showVideoControls());
    }
    this.documentRef?.addEventListener?.('keydown', this.onVideoKeyDown, true);
    this.updateVideoPresentation();
    this.lastAppliedArtworkUrl = null;
    this.playlistDisplay = container.querySelector('.player-playlist');
    for (const type of ['dragover', 'drop']) {
      this.playlistDisplay.addEventListener(type, event => this.handleQueueDrag(event));
    }
    this.playlistDisplay.addEventListener('dragleave', event => {
      if (!this.playlistDisplay.contains(event.relatedTarget)) this.clearQueueDropMarker();
    });
    this.playlistDisplay.addEventListener('dragend', () => this.endQueueDrag());
    this.playlistDisplay.addEventListener('pointerdown', event => {
      this.cancelQueueHold();
      this.heldQueueItem = null;
      const item = event.target.closest?.('.player-playlist-item');
      if (!item || this.audioPlayer.isRemote || event.pointerType !== 'touch' || !event.isPrimary) return;
      const { clientX, clientY } = event;
      this.queueHold = { item, clientX, clientY, timer: setTimeout(() => {
        item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY }));
      }, 500) };
    });
    this.playlistDisplay.addEventListener('pointermove', event => {
      const hold = this.queueHold;
      if (hold && Math.hypot(event.clientX - hold.clientX, event.clientY - hold.clientY) > 10) this.cancelQueueHold();
    });
    for (const type of ['pointerup', 'pointercancel']) {
      this.playlistDisplay.addEventListener(type, () => this.cancelQueueHold());
    }
    const initialState = this.audioPlayer.stateManager?.getStateSnapshot?.();
    if (this.isMobileLayout() && initialState?.isTrackPresentationPending === true) {
      this.mobileTrackPresentationPending = true;
    } else {
      this.updateTrackDisplay();
    }
    container.addEventListener('dragover', event => {
      if (!hasLibraryTrackDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    });
    container.addEventListener('drop', event => this.handleLibraryTrackDrop(event));
    this.trackNameDisplay.tabIndex = 0;
    this.trackNameDisplay.addEventListener('contextmenu', event => {
      this.openLibraryTrackMenu(event, this.getCurrentTrack(), this.audioPlayer.stateManager.getCurrentTrackIndex?.());
    });
    this.trackNameDisplay.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        const track = this.getCurrentTrack();
        if (!track) return;
        event.preventDefault();
        const rect = this.trackNameDisplay.getBoundingClientRect?.() || { left: 16, bottom: 48 };
        this.openLibraryTrackMenu({
          preventDefault() {},
          clientX: rect.left + 12,
          clientY: rect.bottom + 4,
          currentTarget: this.trackNameDisplay
        }, track, this.audioPlayer.stateManager.getCurrentTrackIndex?.());
      }
    });

    const runPlaybackCommand = command => {
      const sharedExecutor = this.audioPlayer.playbackManager?.runPlaybackCommand;
      if (typeof sharedExecutor === 'function') {
        return sharedExecutor.call(this.audioPlayer.playbackManager, command);
      }
      try {
        return Promise.resolve(command()).catch(error => {
          console.error('Audio player command failed:', error);
          window.uiManager?.setError?.('error.playbackCommandFailed', true);
          return false;
        });
      } catch (error) {
        console.error('Audio player command failed:', error);
        window.uiManager?.setError?.('error.playbackCommandFailed', true);
        return Promise.resolve(false);
      }
    };

    container.addEventListener('pointerdown', event => this.beginVideoGesture(event));
    container.addEventListener('pointermove', event => {
      const start = this.videoPointer;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > VIDEO_GESTURE_MOVEMENT) {
        this.resetVideoGestures();
      }
    });
    container.addEventListener('pointerup', event => this.finishVideoGesture(event, runPlaybackCommand));
    for (const eventName of ['pointercancel', 'dragstart']) {
      container.addEventListener(eventName, () => this.resetVideoGestures());
    }

    // Add event listeners
    this.playPauseButton.addEventListener('click', () => {
      void runPlaybackCommand(() => this.audioPlayer.togglePlayPause());
    });
    this.stopButton.addEventListener('click', () => void runPlaybackCommand(() => this.audioPlayer.stop()));
    this.prevButton.addEventListener('click', () => void runPlaybackCommand(() => this.audioPlayer.playPrevious()));
    this.nextButton.addEventListener('click', () => void runPlaybackCommand(() => this.audioPlayer.playNext()));
    this.closeButton.addEventListener('click', async () => {
      if (this.closeButton.disabled) return;
      const player = this.audioPlayer;
      this.closeButton.disabled = true;
      const paused = await runPlaybackCommand(() => player.pause());
      if (this.audioPlayer === player) {
        if (paused !== false) player.close();
        else if (this.closeButton) this.closeButton.disabled = false;
      }
    });

    this.expandButton?.addEventListener('click', () => {
      this.setDesktopQueueExpanded(!this.desktopQueueExpanded);
    });
    this.miniPlayerButton?.addEventListener('click', () => window.uiManager?.toggleMiniPlayer?.());
    this.restoreButton?.addEventListener('click', () => window.uiManager?.toggleMiniPlayer?.());
    this.pinButton?.addEventListener('click', () => {
      window.uiManager?.setMiniPlayerAlwaysOnTop?.(!window.uiManager?.miniPlayerAlwaysOnTop);
    });

    // Add repeat button event listener
    this.repeatButton.addEventListener('click', () => void runPlaybackCommand(
      () => this.audioPlayer.playbackManager.toggleRepeatMode()
    ));
    
    // Add shuffle button event listener
    this.shuffleButton.addEventListener('click', () => void runPlaybackCommand(
      () => this.audioPlayer.playbackManager.toggleShuffleMode()
    ));
    this.speedButton.addEventListener('click', () => this.openSpeedPopup(runPlaybackCommand));
    
    // Update UI based on loaded state
    this.setMiniMode(window.uiManager?.miniPlayerMode === true);
    this.updatePlayerUIState();
    this.updateArtwork();
    this.updateLoadingState();
    this.updatePlaylistDisplay();
    
    const seek = () => {
      // Check if seeking is enabled
      if (this.audioPlayer.stateManager) {
        const state = this.audioPlayer.stateManager.getStateSnapshot();
        if (!state.seekBarEnabled) {
          return;
        }
      }
      
      // Handle seeking using unified state management
      if (this.audioPlayer.contextManager) {
        const state = this.audioPlayer.contextManager.getCurrentState();
        const duration = state.currentTrackDuration;
        if (duration > 0) {
          const seekTime = (this.seekBar.value / 100) * duration;
          if (isFinite(seekTime)) {
            this.audioPlayer.resumeAudioContextInGesture?.();
            this.audioPlayer.contextManager.seek(seekTime);
            this.updateTimeDisplay();
          }
        }
      } else if (this.audioPlayer.audioElement) {
        // Check if audio element has valid duration and is not paused
        if (this.audioPlayer.audioElement.duration && 
            isFinite(this.audioPlayer.audioElement.duration) && 
            !this.audioPlayer.audioElement.paused) {
          const seekTime = (this.seekBar.value / 100) * this.audioPlayer.audioElement.duration;
          if (isFinite(seekTime)) {
            this.audioPlayer.resumeAudioContextInGesture?.();
            this.audioPlayer.contextManager.handleSeek(seekTime, 'user');
            this.updateTimeDisplay();
          }
        }
      }
    };
    let touchSeeking = false;
    let touchChange = false;
    this.seekBar.addEventListener('pointerdown', event => {
      touchChange = event.pointerType === 'touch';
      if (event.pointerType === 'touch') {
        touchSeeking = true;
        this.isSeeking = true;
        return;
      }
      if (!this.audioPlayer.isRemote) return;
      this.isSeeking = true;
      this.seekBar.setPointerCapture?.(event.pointerId);
    });
    this.seekBar.addEventListener('input', () => {
      if (touchSeeking || this.audioPlayer.isRemote) {
        this.isSeeking = true;
        this.updateTimeDisplay();
      } else seek();
    });
    this.seekBar.addEventListener('change', () => {
      if (touchChange) {
        touchChange = false;
      } else if (this.audioPlayer.isRemote) {
        this.isSeeking = true;
        seek();
        this.isSeeking = false;
      }
    });
    this.seekBar.addEventListener('pointerup', () => {
      if (!touchSeeking) return;
      touchSeeking = false;
      seek();
      this.isSeeking = false;
    });
    this.seekBar.addEventListener('pointercancel', () => {
      if (!touchSeeking) return;
      touchSeeking = false;
      touchChange = false;
      this.isSeeking = false;
      this.updateTimeDisplay();
    });
    this.seekBar.addEventListener('keydown', () => { touchChange = false; });
    for (const event of ['pointerup', 'pointercancel', 'blur']) {
      this.seekBar.addEventListener(event, () => { this.isSeeking = false; });
    }

    this.mountContainerForLayout();

    this.updateTimeDisplay();
    this.refreshPowerUiScheduling();

    return container;
  }

  /**
   * Move the existing player container to the active layout.
   * @param {'mobile'|'desktop'=} mode Optional forced destination.
   */
  mountContainerForLayout(mode = undefined) {
    if (!this.container) return;

    const useMobile = mode === 'mobile' || (mode === undefined && window.uiManager?.layoutMode?.isMobile);
    const mobilePlayerView = typeof document.getElementById === 'function'
      ? document.getElementById('mobilePlayerView')
      : null;

    if (useMobile && mobilePlayerView) {
      // Expanded video must remain visible even when another mobile tab hides the player view.
      const parent = this.videoExpanded ? document.body : mobilePlayerView;
      if (this.container.parentNode !== parent) {
        parent.appendChild(this.container);
      }
      window.uiManager?.releaseAudioPlayerLayoutPlaceholder?.();
      this.applyDesktopQueueExpansion();
      this.updateArtwork();
      window.uiManager?.mobileNav?.updatePlayerPlaceholder?.();
      this.refreshVideoRotation();
      return;
    }

    // Desktop keeps the player above the Double Blind Test panel when one is open,
    // otherwise just above the main application container.
    const mainContainer = document.querySelector('.main-container');
    const dbtPanel = document.querySelector('.double-blind-test');
    const insertTarget = dbtPanel || mainContainer;
    if (insertTarget && insertTarget.parentNode) {
      const targetParent = insertTarget.parentNode;
      if (this.container.parentNode !== targetParent || this.container.nextSibling !== insertTarget) {
        targetParent.insertBefore(this.container, insertTarget);
      }
    }
    window.uiManager?.releaseAudioPlayerLayoutPlaceholder?.();
    this.cancelArtworkPreload();
    this.mobileTrackPresentationPending = false;
    this.trackPresentationGeneration += 1;
    this.applyDesktopQueueExpansion();
    this.updateTrackDisplay();
    this.updateArtwork();
    window.uiManager?.mobileNav?.updatePlayerPlaceholder?.();
    this.refreshVideoRotation();
  }

  /**
   * Whether the desktop player is expanded to show the artwork and queue.
   * The stored preference only takes effect outside the mobile layout.
   */
  isDesktopQueueExpanded() {
    return !this.isMobileLayout() && this.container?.getAttribute('data-mini-player') !== 'true' &&
      this.desktopQueueExpanded === true;
  }

  setMiniMode(enabled) {
    if (!this.container) return;
    const miniMode = enabled === true;
    this.resetVideoGestures();
    this.container.setAttribute('data-mini-player', miniMode ? 'true' : 'false');
    if (miniMode) {
      this.setVideoExpanded(false);
      this.hideVideoControls();
    }
    this.setMiniPlayerAlwaysOnTop(window.uiManager?.miniPlayerAlwaysOnTop === true);
    this.applyDesktopQueueExpansion();
    this.updateArtwork();
  }

  setMiniPlayerAlwaysOnTop(enabled) {
    this.pinButton?.setAttribute('aria-pressed', enabled === true ? 'true' : 'false');
    this.pinButton?.setAttribute('data-active', enabled === true ? 'true' : 'false');
  }

  setDesktopQueueExpanded(expanded) {
    this.desktopQueueExpanded = expanded === true;
    storeQueueExpanded(this.desktopQueueExpanded);
    this.applyDesktopQueueExpansion();
    this.updateArtwork();
    if (this.isDesktopQueueExpanded()) this.updatePlaylistActiveState();
  }

  /**
   * Sync the container attribute, toggle button face, and queue placement
   * with the current expansion state and layout mode.
   */
  applyDesktopQueueExpansion() {
    if (!this.container) return;
    const expanded = this.isDesktopQueueExpanded();
    this.container.setAttribute('data-expanded', expanded ? 'true' : 'false');
    if (this.expandButton) {
      this.expandButton.innerHTML = expanded ? PLAYER_ICONS.collapse : PLAYER_ICONS.expand;
      this.expandButton.title = expanded
        ? this.t('ui.title.collapsePlayer')
        : this.t('ui.title.expandPlayer');
    }
    this.syncQueuePlacement();
  }

  /**
   * The queue lives inside .player-controls (mobile grid area), but the
   * expanded desktop layout places it as a direct grid child of the player.
   */
  syncQueuePlacement() {
    if (!this.container || !this.playlistDisplay) return;
    if (this.isDesktopQueueExpanded()) {
      if (this.playlistDisplay.parentNode !== this.container) {
        this.container.appendChild(this.playlistDisplay);
      }
      return;
    }
    const controls = this.container.querySelector('.player-controls');
    if (controls && this.playlistDisplay.parentNode !== controls) {
      controls.appendChild(this.playlistDisplay);
    }
  }

  /**
   * Update player UI based on current state
   */
  updatePlayerUIState() {
    if (!this.repeatButton || !this.shuffleButton) return;
    
    // Get state from StateManager
    const state = this.audioPlayer.stateManager?.getStateSnapshot();
    const repeatMode = state?.repeatMode || 'OFF';
    const shuffleMode = state?.shuffleMode || false;
    const playbackSpeed = state?.playbackSpeed ?? 1;

    if (this.speedButton) {
      this.speedButton.textContent = `${playbackSpeed}x`;
      this.speedButton.setAttribute('data-active', playbackSpeed === 1 ? 'false' : 'true');
    }
    this.syncSpeedPopup(playbackSpeed);

    // Keep the visual state in sync and let CSS render the active face.
    const repeatActive = repeatMode === 'ALL' || repeatMode === 'ONE';
    this.repeatButton.setAttribute('data-active', repeatActive ? 'true' : 'false');
    
    // Update repeat button state
    switch (repeatMode) {
      case 'ALL':
        this.repeatButton.innerHTML = PLAYER_ICONS.repeat;
        break;
      case 'ONE':
        this.repeatButton.innerHTML = PLAYER_ICONS.repeat1;
        
        // Disable shuffle button in ONE mode
        this.shuffleButton.disabled = true;
        this.shuffleButton.style.opacity = '0.5';
        break;
      case 'OFF':
      default:
        this.repeatButton.innerHTML = PLAYER_ICONS.repeat;
        
        // Enable shuffle button
        this.shuffleButton.disabled = false;
        this.shuffleButton.style.opacity = '1';
        break;
    }
    
    // Update shuffle button state
    const shuffleActive = shuffleMode && repeatMode !== 'ONE';
    this.shuffleButton.setAttribute('data-active', shuffleActive ? 'true' : 'false');
    this.updateControlsState();
  }

  /**
   * Update play/pause button state
   */
  updatePlayPauseButton() {
    if (!this.playPauseButton) return;
    
    // Get state from StateManager (single source of truth)
    let isPlaying = false;
    
    if (this.audioPlayer.stateManager) {
      const state = this.audioPlayer.stateManager.getStateSnapshot();
      isPlaying = state.isPlaying;
    } else {
      console.warn('[AudioPlayerUI] StateManager not available for updatePlayPauseButton');
      return;
    }
    
    if (isPlaying) {
      this.playPauseButton.innerHTML = PLAYER_ICONS.pause;
    } else {
      this.playPauseButton.innerHTML = PLAYER_ICONS.play;
    }
    this.updateControlsState();
  }

  /**
   * Update track display with track name
   */
  updateTrackDisplay(track = null) {
    if (!this.trackNameDisplay || this.shouldDeferMobileTrackPresentation()) return;
    const snapshot = this.audioPlayer.stateManager?.getStateSnapshot?.();
    
    // Get track from state if not provided
    let currentTrackName = '';
    if (!track && this.audioPlayer.stateManager) {
      const state = this.audioPlayer.stateManager.getStateSnapshot();
      track = state.currentTrack;
      currentTrackName = state.currentTrackName || '';
    }
    const information = snapshot?.liveInputActive ? snapshot.liveInputInformation : getTrackInformation(track);
    this.trackNameDisplay.title = formatTrackInformation(information, (key, fallback) => {
      const value = this.t(key);
      return value && value !== key ? value : fallback;
    }, snapshot?.liveInputActive ? 'AirPlay' : '');
    
    const displayName = this.getDisplayTrackName(track);
    if (currentTrackName) {
      this.trackNameDisplay.textContent = currentTrackName;
    } else if (displayName) {
      this.trackNameDisplay.textContent = displayName;
    } else {
      this.trackNameDisplay.textContent = 'No track loaded';
    }
  }

  setTrackNameDisplayText(text) {
    if (!this.trackNameDisplay || this.shouldDeferMobileTrackPresentation()) return false;
    this.trackNameDisplay.textContent = text;
    return true;
  }

  isMobileLayout() {
    return globalThis.window?.uiManager?.layoutMode?.isMobile === true;
  }

  shouldDeferMobileTrackPresentation() {
    return this.isMobileLayout() && this.mobileTrackPresentationPending;
  }

  handleCurrentTrackChange(track) {
    if (this.isMobileLayout() && track) {
      const generation = this.beginMobileTrackPresentation();
      queueMicrotask(() => {
        if (generation !== this.trackPresentationGeneration ||
            !this.mobileTrackPresentationPending) return;
        const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
        if (state?.isTrackPresentationPending !== true) {
          this.commitMobileTrackPresentation();
        }
      });
      return;
    }

    // Desktop: leave any in-flight artwork preload alone. Playback commits
    // re-publish currentTrack (with an unchanged value) while the artwork is
    // still decoding, and cancelling here would drop the swap for good; the
    // preload verifies itself against the latest artworkUrl when it finishes.
    if (this.isMobileLayout()) this.cancelArtworkPreload();
    this.mobileTrackPresentationPending = false;
    this.trackPresentationGeneration += 1;
    this.updateTrackDisplay(track);
  }

  handleTrackPresentationPending(isPending) {
    if (!this.isMobileLayout()) {
      // Desktop holds the previous artwork while metadata resolves; once the
      // pending flag clears, swap to whatever the final state carries.
      if (isPending === false) {
        const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
        this.scheduleDesktopArtworkSwap(state?.artworkUrl || '');
      }
      return;
    }
    if (isPending === true) {
      if (!this.mobileTrackPresentationPending) this.beginMobileTrackPresentation();
      return;
    }
    if (this.mobileTrackPresentationPending) this.commitMobileTrackPresentation();
  }

  handleArtworkUrlChange(artworkUrl) {
    if (this.isMobileLayout()) {
      this.updateArtwork(artworkUrl);
      return;
    }
    this.scheduleDesktopArtworkSwap(artworkUrl || '');
  }

  /**
   * Flicker-free desktop artwork update: keep the current image on screen
   * until the replacement is decoded, and ignore the transient empty URL that
   * precedes an asynchronous artwork load.
   */
  scheduleDesktopArtworkSwap(artworkUrl) {
    if (artworkUrl === this.lastAppliedArtworkUrl) {
      this.cancelArtworkPreload();
      return;
    }
    if (this.pendingArtworkPreload && this.pendingArtworkPreloadUrl === artworkUrl) {
      return;
    }
    this.cancelArtworkPreload();

    if (!artworkUrl) {
      const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
      // A cleared URL while presentation is pending is just the load gap;
      // the final artwork (or a definitive empty) arrives with pending=false.
      if (state?.isTrackPresentationPending === true) return;
      this.applyArtwork('');
      return;
    }

    const ImageConstructor = this.documentRef?.defaultView?.Image ?? globalThis.Image;
    if (typeof ImageConstructor !== 'function') {
      this.applyArtwork(artworkUrl);
      return;
    }

    const preloader = new ImageConstructor();
    let settled = false;
    const finish = visibleArtworkUrl => {
      if (settled) return;
      settled = true;
      // Superseded preloads (a newer swap replaced this one) simply drop out.
      if (this.isDisposed || this.pendingArtworkPreload !== preloader) return;
      this.pendingArtworkPreload = null;
      this.pendingArtworkPreloadUrl = null;
      // State may have moved on while the image decoded; only apply if this
      // is still the artwork the current state asks for.
      const latestUrl = this.audioPlayer.stateManager?.getStateSnapshot?.()?.artworkUrl || '';
      if (latestUrl !== artworkUrl) return;
      this.applyArtwork(visibleArtworkUrl);
    };
    preloader.onload = () => {
      if (typeof preloader.decode !== 'function') {
        finish(artworkUrl);
        return;
      }
      Promise.resolve()
        .then(() => preloader.decode())
        .then(() => finish(artworkUrl), () => finish(artworkUrl));
    };
    preloader.onerror = () => finish('');
    this.pendingArtworkPreload = preloader;
    this.pendingArtworkPreloadUrl = artworkUrl;
    if (isPwaNetworkArtworkUrl(artworkUrl)) preloader.crossOrigin = 'anonymous';
    preloader.src = artworkUrl;
    if (preloader.complete && preloader.naturalWidth > 0) {
      queueMicrotask(() => preloader.onload?.());
    }
  }

  beginMobileTrackPresentation() {
    this.cancelArtworkPreload();
    this.mobileTrackPresentationPending = true;
    this.trackPresentationGeneration += 1;
    return this.trackPresentationGeneration;
  }

  commitMobileTrackPresentation() {
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
    const expectedTrack = state?.currentTrack ?? null;
    const artworkUrl = state?.artworkUrl || '';
    const generation = ++this.trackPresentationGeneration;
    const applyPresentation = visibleArtworkUrl => {
      if (generation !== this.trackPresentationGeneration || this.isDisposed) return;
      const currentState = this.audioPlayer.stateManager?.getStateSnapshot?.();
      if ((currentState?.currentTrack ?? null) !== expectedTrack) return;
      this.pendingArtworkPreload = null;
      this.mobileTrackPresentationPending = false;
      this.applyArtwork(visibleArtworkUrl);
      this.updateTrackDisplay();
    };

    if (!artworkUrl) {
      applyPresentation('');
      return;
    }

    const ImageConstructor = this.documentRef?.defaultView?.Image ?? globalThis.Image;
    if (typeof ImageConstructor !== 'function') {
      applyPresentation(artworkUrl);
      return;
    }

    const preloader = new ImageConstructor();
    let settled = false;
    const finish = visibleArtworkUrl => {
      if (settled) return;
      settled = true;
      applyPresentation(visibleArtworkUrl);
    };
    preloader.onload = () => {
      if (typeof preloader.decode !== 'function') {
        finish(artworkUrl);
        return;
      }
      Promise.resolve()
        .then(() => preloader.decode())
        .then(() => finish(artworkUrl), () => finish(artworkUrl));
    };
    preloader.onerror = () => finish('');
    this.pendingArtworkPreload = preloader;
    if (isPwaNetworkArtworkUrl(artworkUrl)) preloader.crossOrigin = 'anonymous';
    preloader.src = artworkUrl;
    if (preloader.complete && preloader.naturalWidth > 0) {
      queueMicrotask(() => preloader.onload?.());
    }
  }

  cancelArtworkPreload() {
    if (this.pendingArtworkPreload) {
      this.pendingArtworkPreload.onload = null;
      this.pendingArtworkPreload.onerror = null;
      this.pendingArtworkPreload = null;
    }
    this.pendingArtworkPreloadUrl = null;
  }

  getCurrentTrack() {
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
    const playlist = Array.isArray(state?.playlist) ? state.playlist : [];
    return state?.currentTrack || playlist[state?.currentTrackIndex ?? -1] || null;
  }

  notifyLibraryNowPlaying(track = null) {
    const current = track || this.getCurrentTrack();
    window.uiManager?.libraryView?.setNowPlayingTrack?.(
      current?.libraryTrackId || current?.trackUid || null
    );
    window.uiManager?.networkMusicView?.refreshLibraryNowPlaying?.();
  }

  updateArtwork(artworkUrl = null) {
    if (!this.artworkImage || this.shouldDeferMobileTrackPresentation()) return;

    if (artworkUrl === null && this.audioPlayer.stateManager) {
      const state = this.audioPlayer.stateManager.getStateSnapshot();
      artworkUrl = state.artworkUrl || '';
    }

    this.applyArtwork(artworkUrl);
  }

  applyArtwork(artworkUrl) {
    if (!this.artworkImage) return;

    const nextUrl = artworkUrl || '';
    // Re-assigning an identical src forces a repaint that can blink, so only
    // touch the image when the URL actually changes.
    if (this.lastAppliedArtworkUrl !== nextUrl) {
      if (isPwaNetworkArtworkUrl(nextUrl)) this.artworkImage.crossOrigin = 'anonymous';
      else this.artworkImage.removeAttribute('crossorigin');
      this.artworkImage.src = nextUrl;
      this.lastAppliedArtworkUrl = nextUrl;
    }
    this.artworkImage.hidden = !!this.videoElement || !artworkUrl;
    const artworkContainer = this.artworkImage.parentNode;
    const placeholder = artworkContainer?.querySelector?.('.player-artwork-placeholder');
    if (placeholder) {
      placeholder.hidden = !!this.videoElement || !!artworkUrl;
    }
    if (artworkContainer?.style) {
      const miniPlayer = this.container?.getAttribute('data-mini-player') === 'true';
      const keepPlaceholder = miniPlayer || window.uiManager?.layoutMode?.isMobile ||
        this.isDesktopQueueExpanded();
      const hasArtworkLayout = !!this.videoElement || !!artworkUrl || !!keepPlaceholder;
      artworkContainer.style.display = hasArtworkLayout ? '' : 'none';
      this.container?.setAttribute('data-artwork-layout', hasArtworkLayout ? 'true' : 'false');
    }
  }

  updateVideoPresentation() {
    if (!this.artworkImage) return;
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
    const element = this.audioPlayer.audioElement;
    const hasVideo = !this.isDisposed && state?.playbackMode === 'audioElement' &&
      element?.tagName === 'VIDEO' && element.videoWidth > 0;
    this.video.setEnabled(!this.isDisposed);
    const presentation = this.audioPlayer.contextManager?.getVideoPresentation?.();
    if (presentation) this.video.setPresentation(presentation);
    else this.video.load(hasVideo ? element.currentSrc || element.src : null);
    this.applyVideoElement(state, true);
    const contextManager = this.audioPlayer.contextManager;
    const rebuildingGraph = !!contextManager?.activeGraphRebuildRequest;
    if (rebuildingGraph || (hasVideo && state.isPlaying)) {
      const playbackSource = contextManager?.activeSourceGeneration || element;
      if (this.lastAutoExpandedVideoSource !== playbackSource) {
        // Rebind notifications precede clearing the rebuild flag; consume even before video metadata or resume.
        this.lastAutoExpandedVideoSource = playbackSource;
        if (!rebuildingGraph && !this.isMobileLayout() &&
            this.container?.getAttribute('data-mini-player') !== 'true' &&
            window.uiManager?.miniPlayerMode !== true && !this.desktopQueueExpanded) {
          this.setDesktopQueueExpanded(true);
        }
      }
    }
    this.refreshVideoPlayback();
    this.refreshVideoRotation();
  }

  applyVideoElement(state, refresh = false) {
    const video = this.video.element;
    this.updateIOSPip(video ? this.audioPlayer.audioElement : null);
    const changed = this.videoElement !== video;
    if (!changed && !refresh) return;
    if (changed) {
      this.resetVideoGestures();
      this.videoElement?.removeEventListener('loadeddata', this.onVideoLoaded);
      this.videoElement?.removeEventListener('seeked', this.onVideoLoaded);
      this.videoElement?.removeEventListener('resize', this.onVideoLoaded);
      this.videoElement?.parentNode?.removeChild(this.videoElement);
      this.videoElement = video;
      if (video) {
        video.className = 'player-video';
        video.addEventListener('loadeddata', this.onVideoLoaded);
        video.addEventListener('seeked', this.onVideoLoaded);
        video.addEventListener('resize', this.onVideoLoaded);
        this.artworkImage.parentNode.appendChild(video);
      }
    }
    if (!video) {
      this.setVideoExpanded(false);
      this.hideVideoControls();
    }
    this.container?.setAttribute('data-video', video ? 'true' : 'false');
    if (this.videoExpandButton) {
      this.videoExpandButton.hidden = !video;
      const label = this.t(this.videoExpanded ? 'ui.title.restoreVideo' : 'visualizer.expand');
      this.videoExpandButton.title = label;
      this.videoExpandButton.setAttribute('aria-label', label);
      this.videoExpandButton.setAttribute('aria-pressed', String(this.videoExpanded));
    }
    if (changed || video) this.applyArtwork(state?.artworkUrl || '');
    if (changed) this.refreshVideoRotation();
  }

  updateIOSPip(source) {
    if (!this.iosPipButton) return;
    const next = typeof source?.webkitSetPresentationMode === 'function' && source.tagName === 'VIDEO' ? source : null;
    if (next !== this.iosPipSource) {
      const previous = this.iosPipSource;
      previous?.removeEventListener('loadedmetadata', this.syncIOSPipButton);
      previous?.removeEventListener('webkitpresentationmodechanged', this.syncIOSPipButton);
      try {
        if (previous?.webkitPresentationMode === 'picture-in-picture') previous.webkitSetPresentationMode('inline');
      } catch (error) { console.warn('Picture in Picture could not close:', error); }
      if (previous?.classList.contains('ios-pip-source')) previous.remove();
      this.iosPipSource = next;
      this.syncIOSPipButton ??= () => this.updateIOSPip(this.iosPipSource);
      next?.addEventListener('loadedmetadata', this.syncIOSPipButton);
      next?.addEventListener('webkitpresentationmodechanged', this.syncIOSPipButton);
    }
    const active = next?.webkitPresentationMode === 'picture-in-picture';
    this.iosPipButton.hidden = !next?.webkitSupportsPresentationMode?.('picture-in-picture');
    const title = this.t(active ? 'ui.title.exitPictureInPicture' : 'ui.title.pictureInPicture');
    this.iosPipButton.title = title;
    this.iosPipButton.setAttribute('aria-label', title);
    this.iosPipButton.setAttribute('aria-pressed', String(active));
  }

  toggleIOSPip() {
    const source = this.iosPipSource;
    if (!source?.webkitSupportsPresentationMode?.('picture-in-picture')) return;
    try {
      if (!source.isConnected) {
        source.classList.add('ios-pip-source');
        this.container.appendChild(source);
      }
      source.webkitSetPresentationMode(source.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
    } catch (error) {
      console.warn('Picture in Picture could not be opened:', error);
      window.uiManager?.setError?.('error.pictureInPictureFailed', true);
    }
  }

  refreshVideoPlayback() {
    if (this.videoRaf !== null) {
      cancelAnimationFrame(this.videoRaf);
      this.videoRaf = null;
    }
    const state = this.audioPlayer.stateManager?.getStateSnapshot();
    const presentation = this.audioPlayer.contextManager?.getVideoPresentation?.();
    if (presentation) this.video.setPresentation(presentation);
    const active = !this.isDisposed && !!this.videoElement && !this.documentRef?.hidden &&
      (!state.isPlaying || this._powerUiEnabled);
    this.video.setActive(active);
    if (!active) return;
    const target = this.audioPlayer.audioManager.getAudiblePlaybackPosition(
      this.audioPlayer.audioElement?.currentTime ?? state.currentTrackPosition, state.playbackSpeed);
    this.video.frame(target, state.playbackSpeed, state.isPlaying);
    this.applyVideoElement(state);
    if (state.isPlaying || this.video.needsFrame) {
      this.videoRaf = requestAnimationFrame(() => {
        this.videoRaf = null;
        this.refreshVideoPlayback();
      });
    }
  }

  refreshVideoRotation() {
    if (!this.container) return;
    const width = window.innerWidth || 0;
    const height = window.innerHeight || 0;
    const media = this.video.ready ? this.videoElement : this.audioPlayer.audioElement;
    const videoWidth = media?.videoWidth || 0;
    const videoHeight = media?.videoHeight || 0;
    const eligible = !this.isDisposed && this.videoExpanded && !!this.videoElement &&
      this.isMobileLayout() && this.container.getAttribute('data-mini-player') !== 'true' &&
      window.appConfig?.videoAutoRotate !== false;
    const rotated = eligible && width > 0 && height > 0 && videoWidth > 0 && videoHeight > 0 &&
      Math.min(height / videoWidth, width / videoHeight) > Math.min(width / videoWidth, height / videoHeight);
    if (rotated !== this.videoRotated || width !== this.videoViewportWidth || height !== this.videoViewportHeight) {
      this.resetVideoGestures();
      if (rotated !== this.videoRotated) this.closePlayerPopup();
    }
    this.videoRotated = rotated;
    this.videoViewportWidth = width;
    this.videoViewportHeight = height;
    this.container.setAttribute('data-video-rotated', String(rotated));
    this.container.style.setProperty('--video-rotated-width', rotated ? `${height}px` : '');
    this.container.style.setProperty('--video-rotated-height', rotated ? `${width}px` : '');
  }

  resetVideoGestures() {
    clearTimeout(this.videoGestureTimer);
    this.videoGestureTimer = null;
    this.videoGesture = null;
    this.videoPointer = null;
  }

  isVideoGestureSurface(event) {
    return !this.isDisposed && !!this.videoElement && event.target === this.videoElement &&
      this.container?.getAttribute('data-mini-player') !== 'true';
  }

  beginVideoGesture(event) {
    if (this.videoPointer) this.resetVideoGestures();
    if (!this.isVideoGestureSurface(event) || event.button !== 0 || event.isPrimary === false) {
      this.resetVideoGestures();
      return;
    }
    // Freeze the first click's decision while the second press is in progress.
    clearTimeout(this.videoGestureTimer);
    this.videoGestureTimer = null;
    this.videoPointer = { id: event.pointerId, type: event.pointerType, x: event.clientX, y: event.clientY };
  }

  finishVideoGesture(event, runPlaybackCommand) {
    const start = this.videoPointer;
    if (!start) return;
    const pending = this.videoGesture;
    this.resetVideoGestures();
    if (!this.isVideoGestureSurface(event) || event.pointerId !== start.id ||
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > VIDEO_GESTURE_MOVEMENT) return;

    if (start.type === 'touch') {
      // Touch compatibility clicks are deliberately unused; tapping never toggles playback.
      if (!this.videoExpanded) return;
      const bounds = this.videoElement.getBoundingClientRect();
      // A clockwise turn maps the video's local horizontal axis onto viewport Y.
      const fraction = this.videoRotated
        ? (event.clientY - bounds.top) / bounds.height
        : (event.clientX - bounds.left) / bounds.width;
      const side = fraction < 0.5 ? 'left' : 'right';
      if (pending?.type === 'touch' && pending.side === side) {
        const state = this.audioPlayer.stateManager.getStateSnapshot();
        if (!state.seekBarEnabled || !Number.isFinite(state.currentTrackDuration) || state.currentTrackDuration <= 0) return;
        void runPlaybackCommand(() => side === 'left'
          ? this.audioPlayer.playbackManager.rewind()
          : this.audioPlayer.playbackManager.fastForward());
        return;
      }
      this.videoGesture = { type: 'touch', side };
      this.videoGestureTimer = setTimeout(() => this.resetVideoGestures(), VIDEO_GESTURE_INTERVAL);
      return;
    }

    if (pending?.type === 'mouse' &&
        Math.hypot(event.clientX - pending.x, event.clientY - pending.y) <= VIDEO_GESTURE_MOVEMENT) {
      this.setVideoExpanded(!this.videoExpanded);
      return;
    }
    // Resume in the actual user gesture, before the single-click decision timer.
    this.audioPlayer.resumeAudioContextInGesture?.();
    this.videoGesture = { type: 'mouse', x: event.clientX, y: event.clientY };
    this.videoGestureTimer = setTimeout(() => {
      this.resetVideoGestures();
      void runPlaybackCommand(() => this.audioPlayer.togglePlayPause());
    }, VIDEO_GESTURE_INTERVAL);
  }

  setVideoExpanded(expanded) {
    const next = expanded === true && !!this.videoElement;
    if (this.videoExpanded === next) return;
    this.resetVideoGestures();
    this.videoExpanded = next;
    this.closePlayerPopup();
    const hadPlayerFocus = this.container?.contains(this.documentRef?.activeElement);
    this.container?.setAttribute('data-video-expanded', String(next));
    if (next) this.container?.setAttribute('data-dpad-trap', '');
    else this.container?.removeAttribute('data-dpad-trap');
    this.mountContainerForLayout();
    this.updateVideoPresentation();
    this.hideVideoControls();
    this.showVideoControls();
    if ((next || hadPlayerFocus) && !this.container?.contains(this.documentRef?.activeElement)) {
      this.videoExpandButton?.focus({ preventScroll: true });
    }
  }

  showVideoControls() {
    if (!this.videoElement || this.container?.getAttribute('data-mini-player') === 'true') return;
    this.container?.setAttribute('data-video-controls', 'true');
    clearTimeout(this.videoControlsTimer);
    this.videoControlsTimer = setTimeout(() => this.hideVideoControls(), 2500);
  }

  hideVideoControls() {
    clearTimeout(this.videoControlsTimer);
    this.videoControlsTimer = null;
    this.container?.setAttribute('data-video-controls', 'false');
  }

  updateLoadingState() {
    if (!this.container) return;
    const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
    this.container.setAttribute('data-loading', state?.isPlaybackPending === true ? 'true' : 'false');
  }

  getDisplayTrackName(track) {
    const title = track?.meta?.title || track?.title;
    const artist = track?.meta?.artist || track?.artist || track?.albumArtist;
    if (title && artist) return `${artist} - ${title}`;
    if (title) return title;
    return track?.name || track?.fileName || '';
  }

  selectQueueOrdinal(ordinal, preserveQueueWindow = false) {
    return this.audioPlayer.playbackManager?.selectQueueOrdinal?.(ordinal, {
      play: true,
      userInitiated: true,
      preserveQueueWindow
    });
  }

  /**
   * Move the active queue highlight without rebuilding the list so track
   * changes neither flicker nor reset the queue scroll position.
   */
  updatePlaylistActiveState() {
    if (!this.playlistDisplay || !this.audioPlayer.stateManager) return;
    const state = this.audioPlayer.stateManager.getStateSnapshot();
    const items = Array.from(this.playlistDisplay.querySelectorAll?.('.player-playlist-item') || []);
    if (!items.length) {
      this.updatePlaylistDisplay();
      return;
    }
    let activeItem = null;
    items.forEach(item => {
      const isActive = Number(item.dataset.ordinal) === state.currentTrackIndex;
      setElementClass(item, 'active', isActive);
      if (isActive) activeItem = item;
    });
    revealPlaylistItem(this.playlistDisplay, activeItem);
  }

  updatePlaylistDisplay() {
    if (!this.playlistDisplay || !this.audioPlayer.stateManager) return;

    this.endQueueDrag();
    this.cancelQueueHold();
    this.heldQueueItem = null;
    const state = this.audioPlayer.stateManager.getStateSnapshot();
    if (state.sequenceKind === 'catalog') {
      this.renderCatalogQueueWindow(state);
      return;
    }
    const playlist = Array.isArray(state.playlist) ? state.playlist : [];
    this.playlistDisplay.innerHTML = '';
    this.playlistDisplay.style.display = playlist.length > 1 ? '' : 'none';

    playlist.forEach((track, index) => this.appendQueueItem(track, index, state));
  }

  appendQueueItem(track, ordinal, state) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'player-playlist-item';
    item.dataset.ordinal = String(ordinal);
    setElementClass(item, 'active', ordinal === state.currentTrackIndex);
    item.textContent = this.getDisplayTrackName(track) || this.t('library.queue.trackNumber', { number: ordinal + 1 });
    if (this.audioPlayer.isRemote) {
      item.disabled = state.controlsEnabled === false || state.transportCapabilities?.seekId !== true;
    } else {
      item.draggable = true;
      item.addEventListener('dragstart', event => {
        if (!this.audioPlayer.playbackManager.canMoveQueueEntry?.()) {
          event.preventDefault();
          return;
        }
        this.cancelQueueHold();
        if (this.heldQueueItem === item) this.closePlayerPopup();
        this.queueDrag = { item, ordinal, track };
        event.dataTransfer.setData('application/x-effetune-queue-entry', String(ordinal));
        event.dataTransfer.effectAllowed = 'move';
      });
    }
    item.addEventListener('contextmenu', event => {
      if (this.queueHold?.item === item) {
        this.heldQueueItem = item;
        this.cancelQueueHold();
      } else if (this.heldQueueItem === item && event.pointerType === 'touch') {
        event.preventDefault();
        return;
      }
      return this.openLibraryTrackMenu(event, track, ordinal);
    });
    item.addEventListener('click', event => {
      if (this.heldQueueItem === item && event.detail !== 0) return;
      return this.selectQueueOrdinal(ordinal, state.sequenceKind === 'catalog');
    });
    this.playlistDisplay.appendChild(item);
    return item;
  }

  clearQueueDropMarker() {
    if (this.queueDrag?.target) {
      delete this.queueDrag.target.dataset.dropEdge;
      this.queueDrag.target = null;
    }
  }

  cancelQueueHold() {
    if (this.queueHold) clearTimeout(this.queueHold.timer);
    this.queueHold = null;
  }

  endQueueDrag() {
    this.clearQueueDropMarker();
    this.queueDrag = null;
  }

  handleQueueDrag(event) {
    const drag = this.queueDrag;
    if (!drag || drag.item.parentNode !== this.playlistDisplay) return;
    const target = event.target.closest('.player-playlist-item');
    this.clearQueueDropMarker();
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    const rect = target.getBoundingClientRect();
    const after = event.clientY >= rect.top + rect.height / 2;
    const boundary = Number(target.dataset.ordinal) + (after ? 1 : 0);
    const to = boundary > drag.ordinal ? boundary - 1 : boundary;
    if (event.type === 'drop') {
      this.endQueueDrag();
      if (to !== drag.ordinal) return this.moveQueueItem(drag.ordinal, to, drag.track);
    } else if (to !== drag.ordinal) {
      target.dataset.dropEdge = after ? 'after' : 'before';
      drag.target = target;
    }
  }

  async moveQueueItem(from, to, track, focus = true) {
    const player = this.audioPlayer;
    const playback = player.playbackManager;
    const moved = await playback.runPlaybackCommand(() => playback.moveQueueEntry(from, to, track));
    if (moved && focus && this.audioPlayer === player) {
      const item = this.playlistDisplay?.querySelector(`[data-ordinal="${to}"]`);
      item?.focus({ preventScroll: true });
      revealPlaylistItem(this.playlistDisplay, item);
    }
  }

  renderCatalogQueueWindow(state) {
    const queueWindow = state.queueWindow;
    const rows = Array.isArray(queueWindow?.rows) ? queueWindow.rows.slice(0, 80) : [];
    const startOrdinal = queueWindow?.startOrdinal ?? 0;
    const totalCount = queueWindow?.totalCount ?? state.playlistLength;
    this.playlistDisplay.innerHTML = '';
    this.playlistDisplay.style.display = state.playlistLength > 1 ? '' : 'none';
    const navigation = document.createElement('div');
    navigation.className = 'player-queue-pagination';
    const previous = document.createElement('button');
    previous.type = 'button';
    previous.className = 'player-queue-page-previous';
    previous.setAttribute('aria-label', this.t('library.queue.previousPage'));
    previous.textContent = '‹';
    previous.disabled = startOrdinal <= 0;
    previous.addEventListener('click', () => {
      void this.audioPlayer.playbackManager?.refreshCatalogQueuePage?.(Math.max(0, startOrdinal - 80));
    });
    const position = document.createElement('span');
    position.className = 'player-queue-page-position';
    const visibleEnd = Math.min(totalCount, startOrdinal + rows.length);
    position.textContent = `${startOrdinal + 1}–${visibleEnd} / ${totalCount}`;
    const next = document.createElement('button');
    next.type = 'button';
    next.className = 'player-queue-page-next';
    next.setAttribute('aria-label', this.t('library.queue.nextPage'));
    next.textContent = '›';
    next.disabled = visibleEnd >= totalCount;
    next.addEventListener('click', () => {
      void this.audioPlayer.playbackManager?.refreshCatalogQueuePage?.(startOrdinal + 80);
    });
    navigation.appendChild(previous);
    navigation.appendChild(position);
    navigation.appendChild(next);
    this.playlistDisplay.appendChild(navigation);
    let activeItem = null;
    rows.forEach((track, index) => {
      const ordinal = startOrdinal + index;
      const item = this.appendQueueItem(track, ordinal, state);
      if (ordinal === state.currentTrackIndex) activeItem = item;
    });
    revealPlaylistItem(this.playlistDisplay, activeItem);
  }

  openSpeedPopup(runPlaybackCommand) {
    if (!this.speedButton || this.speedButton.hidden || this.speedButton.disabled) return;
    if (this.playerPopup?.getAttribute('data-kind') === 'speed') {
      this.closePlayerPopup();
      return;
    }

    this.closePlayerPopup();
    const popup = document.createElement('div');
    popup.className = 'player-speed-popup';
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', this.speedButton.title);
    popup.setAttribute('data-kind', 'speed');
    if (!this.videoRotated) {
      const rect = this.speedButton.getBoundingClientRect?.() || { left: 16, bottom: 48 };
      popup.style.left = `${Math.max(4, rect.left)}px`;
      popup.style.top = `${Math.max(4, rect.bottom + 4)}px`;
    }
    const currentSpeed = this.audioPlayer.stateManager?.getStateSnapshot?.()?.playbackSpeed ?? 1;
    const presets = document.createElement('div');
    presets.className = 'player-speed-presets';
    let selectedPreset = null;
    const applySpeed = speed => {
      void runPlaybackCommand(() => this.audioPlayer.playbackManager.setPlaybackSpeed(speed));
      this.syncSpeedPopup(this.audioPlayer.stateManager?.getStateSnapshot?.()?.playbackSpeed ?? 1);
    };
    for (const speed of PLAYBACK_SPEED_STEPS) {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'player-speed-preset';
      item.dataset.speed = String(speed);
      item.setAttribute('aria-pressed', speed === currentSpeed ? 'true' : 'false');
      item.textContent = `${speed}x`;
      item.addEventListener('click', () => applySpeed(speed));
      presets.appendChild(item);
      if (speed === currentSpeed) selectedPreset = item;
    }
    const custom = document.createElement('div');
    custom.className = 'player-speed-custom';
    const slider = document.createElement('input');
    slider.className = 'player-speed-slider';
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(SPEED_SLIDER_MAX);
    slider.step = '1';
    slider.value = String(speedToSliderPosition(currentSpeed));
    slider.setAttribute('aria-label', this.speedButton.title);
    slider.addEventListener('input', () => {
      const speed = sliderPositionToSpeed(Number(slider.value));
      if (speed !== null) applySpeed(speed);
    });
    slider.addEventListener('keydown', event => {
      if (!slider.hasAttribute('data-dpad-adjusting')) return;
      const direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
      if (direction === undefined && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      const current = this.audioPlayer.stateManager?.getStateSnapshot?.()?.playbackSpeed ?? 1;
      const speed = event.key === 'Home' ? PLAYBACK_SPEED_MIN : event.key === 'End' ? PLAYBACK_SPEED_MAX :
        Math.min(PLAYBACK_SPEED_MAX, Math.max(PLAYBACK_SPEED_MIN, Math.round((current + direction * PLAYBACK_SPEED_STEP) * 100) / 100));
      if (speed !== current) applySpeed(speed);
    });
    const number = document.createElement('input');
    number.className = 'player-speed-number';
    number.type = 'number';
    number.inputMode = 'decimal';
    number.min = String(PLAYBACK_SPEED_MIN);
    number.max = String(PLAYBACK_SPEED_MAX);
    number.step = String(PLAYBACK_SPEED_STEP);
    number.value = String(currentSpeed);
    number.setAttribute('aria-label', this.speedButton.title);
    const commitNumber = () => {
      const speed = normalizePlaybackSpeed(number.value);
      if (speed !== null) applySpeed(speed);
      this.syncSpeedPopup(this.audioPlayer.stateManager?.getStateSnapshot?.()?.playbackSpeed ?? 1);
    };
    number.addEventListener('change', commitNumber);
    number.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      commitNumber();
    });
    // Kept outside the presets container, which syncSpeedPopup treats as speed presets only.
    const pitch = document.createElement('button');
    pitch.type = 'button';
    pitch.className = 'player-speed-pitch';
    pitch.textContent = this.t('ui.preservePitch');
    pitch.title = pitch.textContent;
    pitch.addEventListener('click', () => {
      void runPlaybackCommand(() => this.audioPlayer.playbackManager.togglePreservePitch());
      this.syncSpeedPopup(this.audioPlayer.stateManager?.getStateSnapshot?.()?.playbackSpeed ?? 1);
    });
    custom.appendChild(slider);
    custom.appendChild(number);
    custom.appendChild(pitch);
    popup.appendChild(presets);
    popup.appendChild(custom);
    (this.videoRotated ? this.container : document.body).appendChild(popup);
    this.playerPopup = popup;
    this.playerPopupReturnFocus = this.speedButton;
    this.speedButton.setAttribute('aria-expanded', 'true');
    this.syncSpeedPopup(currentSpeed);
    this.attachPlayerPopupDismiss(popup, this.speedButton);
    if (!this.videoRotated) clampMenuToViewport(popup);
    (selectedPreset || slider).focus?.();
  }

  syncSpeedPopup(speed) {
    if (this.playerPopup?.getAttribute('data-kind') !== 'speed') return;
    const slider = this.playerPopup.querySelector('.player-speed-slider');
    slider.value = String(speedToSliderPosition(speed));
    slider.setAttribute('aria-valuetext', `${speed}x`);
    updateRangeFill(slider);
    this.playerPopup.querySelector('.player-speed-number').value = String(speed);
    for (const preset of this.playerPopup.querySelector('.player-speed-presets').children) {
      preset.setAttribute('aria-pressed', Number(preset.dataset.speed) === speed ? 'true' : 'false');
    }
    const preservePitch = this.audioPlayer.stateManager?.getStateSnapshot?.()?.preservePitch ?? true;
    const pitchControl = this.playerPopup.querySelector('.player-speed-pitch');
    pitchControl.setAttribute('aria-pressed', preservePitch ? 'true' : 'false');
    pitchControl.disabled = this.audioPlayer.stateManager?.getStateSnapshot?.()?.playbackMode === 'midi';
  }

  async openLibraryTrackMenu(event, track, ordinal) {
    if (!track) return;
    event.preventDefault?.();
    if (this.audioPlayer.isRemote) return this.openRemoteQueueMenu(event, track);
    const player = this.audioPlayer;
    const trigger = event.currentTarget || event.target;
    let libraryTrackId = track.libraryTrackId || track.trackUid;
    if (!libraryTrackId) {
      try {
        const manager = await this.getLibraryManager();
        const libraryTrack = manager?.findTrackForPlaybackEntry?.(track);
        libraryTrackId = libraryTrack?.trackUid || libraryTrack?.id;
      } catch (error) {
        console.warn('Unable to look up the queue entry in the library.', error);
      }
    }
    if (this.audioPlayer !== player || trigger?.isConnected === false) return;
    const state = player.stateManager.getStateSnapshot();
    const count = state.playlistLength ?? state.playlist?.length;
    const queueItem = Number.isInteger(ordinal) && count > 1 && !state.liveInputActive;
    const canMove = queueItem && player.playbackManager?.canMoveQueueEntry?.(state);
    const moves = queueItem ? [
      ['move-up', 'library.action.moveUp', ordinal - 1],
      ['move-down', 'library.action.moveDown', ordinal + 1],
      ['move-to-top', 'library.action.moveToTop', 0],
      ['move-to-bottom', 'library.action.moveToBottom', count - 1]
    ] : [];
    this.closePlayerPopup();
    const menu = document.createElement('div');
    menu.className = 'player-library-context-menu';
    menu.setAttribute('role', 'menu');
    const anchor = !event.clientX && !event.clientY ? trigger?.getBoundingClientRect?.() : null;
    menu.style.left = `${Math.max(4, anchor?.left || event.clientX || 0)}px`;
    menu.style.top = `${Math.max(4, anchor?.bottom || event.clientY || 0)}px`;
    menu.innerHTML = `
      ${moves.map(([action, label, destination]) => {
        const disabled = !canMove || destination < 0 || destination >= count || destination === ordinal;
        return `<button type="button" role="menuitem" data-action="${action}"${disabled ? ' disabled' : ''}>${escapeHtml(this.t(label))}</button>`;
      }).join('')}
      ${queueItem ? '<hr>' : ''}
      ${libraryTrackId ? `
        <button type="button" role="menuitem" data-action="show">${escapeHtml(this.t('library.action.showInLibrary'))}</button>
        <button type="button" role="menuitem" data-action="album">${escapeHtml(this.t('library.action.goToAlbum'))}</button>
        <button type="button" role="menuitem" data-action="artist">${escapeHtml(this.t('library.action.goToArtist'))}</button>
        <button type="button" role="menuitem" data-action="playlist">${escapeHtml(this.t('library.action.addToPlaylist'))}</button>
        <hr>
      ` : ''}
      <button type="button" role="menuitem" data-action="save-queue">${escapeHtml(this.t('library.action.saveQueueAsPlaylist'))}</button>
    `;
    for (const [action, , destination] of moves) {
      menu.querySelector(`[data-action="${action}"]`).addEventListener('click', () => {
        this.closePlayerPopup();
        if (this.audioPlayer === player && trigger?.isConnected !== false) {
          return this.moveQueueItem(ordinal, destination, track, trigger !== this.trackNameDisplay);
        }
      });
    }
    menu.querySelector('[data-action="show"]')?.addEventListener('click', async () => {
      await window.uiManager?.showLibraryTrack?.(libraryTrackId);
      this.closePlayerPopup();
    });
    menu.querySelector('[data-action="album"]')?.addEventListener('click', async () => {
      await window.uiManager?.showLibraryTrack?.(libraryTrackId, { view: 'album' });
      this.closePlayerPopup();
    });
    menu.querySelector('[data-action="artist"]')?.addEventListener('click', async () => {
      await window.uiManager?.showLibraryTrack?.(libraryTrackId, { view: 'artist' });
      this.closePlayerPopup();
    });
    menu.querySelector('[data-action="playlist"]')?.addEventListener('click', async () => {
      const rect = menu.getBoundingClientRect?.() || { left: event.clientX || 0, top: event.clientY || 0 };
      await this.openPlayerPlaylistMenu({ clientX: rect.left, clientY: rect.top }, [libraryTrackId]);
    });
    menu.querySelector('[data-action="save-queue"]')?.addEventListener('click', async () => {
      this.closePlayerPopup();
      await this.saveQueueAsPlaylist();
    });
    document.body.appendChild(menu);
    this.playerPopup = menu;
    this.playerPopupReturnFocus = trigger || null;
    menu.addEventListener('keydown', keyEvent => this.handlePlayerMenuKeyDown(keyEvent));
    this.attachPlayerPopupDismiss(menu);
    clampMenuToViewport(menu);
    menu.querySelector('button:not(:disabled)')?.focus?.();
  }

  openRemoteQueueMenu(event, track) {
    this.closePlayerPopup();
    const player = this.audioPlayer;
    const state = player.stateManager.getStateSnapshot();
    const menu = document.createElement('div');
    menu.className = 'player-library-context-menu';
    menu.setAttribute('role', 'menu');
    menu.style.left = `${Math.max(4, event.clientX || 0)}px`;
    menu.style.top = `${Math.max(4, event.clientY || 0)}px`;
    for (const [label, key, action, command] of [
      ['Remove', 'networkMusic.remove', 'delete', () => player.playbackManager.removeQueueEntry(track)],
      ['Clear queue', 'networkMusic.clearQueue', 'clear', () => player.playbackManager.clearQueue()]
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'menuitem');
      button.textContent = label;
      button.title = this.t(key);
      button.disabled = !state.controlsEnabled || state.transportCapabilities?.[action] !== true;
      button.addEventListener('click', () => {
        this.closePlayerPopup();
        void player.playbackManager.runPlaybackCommand(command);
      });
      menu.appendChild(button);
    }
    document.body.appendChild(menu);
    this.playerPopup = menu;
    this.playerPopupReturnFocus = event.currentTarget || event.target || null;
    menu.addEventListener('keydown', keyEvent => this.handlePlayerMenuKeyDown(keyEvent));
    this.attachPlayerPopupDismiss(menu);
    clampMenuToViewport(menu);
    menu.querySelector('button:not(:disabled)')?.focus?.();
  }

  async openPlayerPlaylistMenu(point, trackIds) {
    try {
      const manager = await this.getLibraryManager();
      if (!manager) return;
      const playlists = await listAllPlayerPlaylists(manager.playlists);
      this.closePlayerPopup();
      const menu = document.createElement('div');
      menu.className = 'player-library-context-menu';
      menu.setAttribute('role', 'menu');
      menu.style.left = `${Math.max(4, point.clientX || 0)}px`;
      menu.style.top = `${Math.max(4, point.clientY || 0)}px`;
      menu.innerHTML = `
        <button type="button" role="menuitem" data-action="new">${escapeHtml(this.t('library.action.newPlaylist'))}</button>
        ${playlists.map(playlist => `<button type="button" role="menuitem" data-playlist-id="${escapeHtml(playlist.id)}">${escapeHtml(playlist.name)}</button>`).join('')}
      `;
      menu.querySelector('[data-action="new"]')?.addEventListener('click', async () => {
        this.closePlayerPopup();
        try {
          const name = await this.promptText('library.prompt.playlistName', this.t('library.prompt.queuePlaylistName'));
          if (name) await manager.playlists.create(name, trackIds);
        } catch (error) {
          reportLibraryActionError('Unable to create a playlist from the player.', error);
        }
      });
      menu.querySelectorAll('[data-playlist-id]').forEach(button => {
        button.addEventListener('click', async () => {
          const playlist = playlists.find(item => item.id === button.dataset.playlistId);
          let contextToken = null;
          try {
            contextToken = await manager.createContext({
              endpoint: 'tracks',
              query: '',
              sort: 'title',
              direction: 'asc',
              scope: { trackUids: normalizeLegacyTrackIds(trackIds) }
            });
            const selectionDescriptor = validateSelectionDescriptor({
              mode: 'explicit',
              contextToken,
              trackUids: normalizeLegacyTrackIds(trackIds)
            });
            const target = playlist ?? await manager.playlists.get(button.dataset.playlistId);
            if (!Number.isSafeInteger(target?.version) || target.version < 0) {
              throw new Error('Playlist version is unavailable');
            }
            await manager.playlists.addTracks(button.dataset.playlistId, selectionDescriptor, {
              expectedTargetVersion: target.version
            });
            this.closePlayerPopup();
          } finally {
            if (contextToken) await manager.releaseContext?.(contextToken);
          }
        });
      });
      document.body.appendChild(menu);
      this.playerPopup = menu;
      this.playerPopupReturnFocus = document.activeElement || null;
      menu.addEventListener('keydown', keyEvent => this.handlePlayerMenuKeyDown(keyEvent));
      this.attachPlayerPopupDismiss(menu);
      clampMenuToViewport(menu);
      menu.querySelector('button:not(:disabled)')?.focus?.();
    } catch (error) {
      reportLibraryActionError('Unable to open the player playlist menu.', error);
    }
  }

  async saveQueueAsPlaylist() {
    try {
      const manager = await this.getLibraryManager();
      if (!manager) return;
      const playback = this.audioPlayer.playbackManager;
      const queue = playback?.catalogSequence;
      const sequenceDescriptor = playback?.getActiveSequenceDescriptor?.();
      if (!queue?.getPlaylistTrackIds && (sequenceDescriptor?.kind === 'catalog' || sequenceDescriptor?.kind === 'composite')) {
        const name = await this.promptText('library.prompt.playlistName', this.t('library.prompt.queuePlaylistName'));
        if (name) {
          await window.uiManager?.libraryPlaybackBridge?.saveQueueAsPlaylist({
            name,
            sequenceDescriptor,
            libraryManager: manager
          });
        }
        return;
      }
      const state = this.audioPlayer.stateManager?.getStateSnapshot?.();
      const entries = Array.isArray(state?.playlist) ? state.playlist : [];
      const items = queue?.getPlaylistTrackIds ? await queue.getPlaylistTrackIds()
        : manager.createPlaylistItemsFromQueueEntries ? manager.createPlaylistItemsFromQueueEntries(entries)
        : entries.map(track => track?.libraryTrackId).filter(Boolean);
      if (!items.length) {
        window.uiManager?.setError?.(this.t('library.state.noResolvedTracks'), true);
        return;
      }
      const name = await this.promptText('library.prompt.playlistName', this.t('library.prompt.queuePlaylistName'));
      if (name) await manager.playlists.create(name, items);
    } catch (error) {
      reportLibraryActionError('Unable to save the playback queue as a playlist.', error);
    }
  }

  async handleLibraryTrackDrop(event) {
    const payload = getLibraryTrackDragPayload(event.dataTransfer);
    if (!payload) return;
    event.preventDefault?.();
    try {
      const manager = await this.getLibraryManager();
      if (payload.kind === 'selection') {
        if (typeof manager?.performSelectionAction !== 'function') {
          throw new Error('Durable Library queue actions are unavailable');
        }
        await manager.performSelectionAction('queue', payload.selectionDescriptor);
      } else {
        await manager?.addToQueue?.(payload.trackIds);
      }
    } catch (error) {
      reportLibraryActionError('Unable to add the dropped tracks to the queue.', error);
    }
  }

  async getLibraryManager() {
    if (window.uiManager?.ensureLibraryManager) {
      return window.uiManager.ensureLibraryManager();
    }
    return window.uiManager?.libraryManager || null;
  }

  // In-app replacement for window.prompt(): Electron defines prompt() but it
  // always throws, so playlist naming must use a DOM dialog instead.
  promptText(key, fallbackValue = '') {
    return new Promise(resolve => {
      const backdrop = document.createElement('div');
      backdrop.className = 'library-dialog-backdrop player-prompt-backdrop';
      const dialog = document.createElement('form');
      dialog.className = 'library-properties-dialog player-prompt-dialog';
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-label', this.t(key));
      dialog.style.width = 'min(360px, 100%)';
      dialog.style.padding = '14px';
      dialog.style.display = 'grid';
      dialog.style.gap = '10px';
      const label = document.createElement('label');
      label.className = 'player-prompt-label';
      label.textContent = this.t(key);
      const input = document.createElement('input');
      input.className = 'player-prompt-input';
      input.type = 'text';
      input.value = fallbackValue;
      const buttons = document.createElement('div');
      buttons.className = 'player-prompt-buttons';
      buttons.style.display = 'flex';
      buttons.style.justifyContent = 'flex-end';
      buttons.style.gap = '8px';
      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.className = 'player-prompt-cancel';
      cancelButton.textContent = this.t('library.action.cancel');
      const okButton = document.createElement('button');
      okButton.type = 'submit';
      okButton.className = 'player-prompt-ok';
      okButton.textContent = this.t('library.state.ok');
      buttons.appendChild(cancelButton);
      buttons.appendChild(okButton);
      dialog.appendChild(label);
      dialog.appendChild(input);
      dialog.appendChild(buttons);
      backdrop.appendChild(dialog);
      let settled = false;
      const finish = value => {
        if (settled) return;
        settled = true;
        if (backdrop.parentNode) {
          backdrop.parentNode.removeChild(backdrop);
        }
        resolve(value == null ? '' : String(value).trim());
      };
      dialog.addEventListener('submit', event => {
        event.preventDefault?.();
        finish(input.value);
      });
      cancelButton.addEventListener('click', () => finish(null));
      backdrop.addEventListener('pointerdown', event => {
        if (event.target === backdrop) finish(null);
      });
      dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          event.preventDefault?.();
          finish(null);
        }
      });
      document.body.appendChild(backdrop);
      input.focus?.();
      input.select?.();
    });
  }

  attachPlayerPopupDismiss(menu, trigger = null) {
    const closeOnPointerDown = event => {
      if (menu.contains?.(event.target) || trigger === event.target || trigger?.contains?.(event.target)) return;
      this.closePlayerPopup();
    };
    const closeOnKeyDown = event => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        this.closePlayerPopup();
      }
    };
    document.addEventListener?.('pointerdown', closeOnPointerDown);
    document.addEventListener?.('keydown', closeOnKeyDown);
    this.playerPopupCleanup = () => {
      document.removeEventListener?.('pointerdown', closeOnPointerDown);
      document.removeEventListener?.('keydown', closeOnKeyDown);
    };
  }

  closePlayerPopup() {
    const returnFocus = this.playerPopupReturnFocus;
    this.playerPopupCleanup?.();
    this.playerPopupCleanup = null;
    if (this.playerPopup?.parentNode) {
      this.playerPopup.parentNode.removeChild(this.playerPopup);
    }
    this.playerPopup = null;
    this.playerPopupReturnFocus = null;
    this.speedButton?.setAttribute('aria-expanded', 'false');
    returnFocus?.focus?.();
  }

  handlePlayerMenuKeyDown(event) {
    const items = Array.from(event.currentTarget.querySelectorAll?.('button:not(:disabled)') || []);
    const index = items.indexOf(document.activeElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      this.closePlayerPopup();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      (items[(index + step + items.length) % items.length] || items[0])?.focus?.();
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      (event.key === 'Home' ? items[0] : items.at(-1))?.focus?.();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      (items[index] || document.activeElement)?.click?.();
    }
  }

  /**
   * Update time display and seek bar
   */
  updateTimeDisplay() {
    if (!this.timeDisplay || !this.seekBar) {
      if (this.isDisposed || !this.container) {
        return;
      }
      console.warn('[AudioPlayerUI] Time display or seek bar not available');
      return;
    }
    
    let currentTime = 0;
    let duration = 0;
    
    // Read the live clock while playing; state position notifications are less frequent than frames.
    if (this.audioPlayer.stateManager) {
      const state = this.audioPlayer.stateManager.getStateSnapshot();
      currentTime = (state.isPlaying
        ? this.audioPlayer.contextManager?.getCurrentPlaybackTime?.() ?? state.currentTrackPosition
        : state.currentTrackPosition) || 0;
      duration = state.currentTrackDuration || 0;
    } else {
      console.warn('[AudioPlayerUI] StateManager not available for updateTimeDisplay');
      return;
    }
    
    // Ensure values are valid numbers
    currentTime = isFinite(currentTime) ? Math.max(0, currentTime) : 0;
    duration = isFinite(duration) ? Math.max(0, duration) : 0;
    const previewSeek = this.isSeeking;
    if (previewSeek) currentTime = Number(this.seekBar.value) / 100 * duration;
    
    // Format time display
    const timeText = `${this.formatTime(currentTime)} / ${this.formatTime(duration)}`;
    if (this.timeDisplay.textContent !== timeText) {
      this.timeDisplay.textContent = timeText;
    }
    
    // Update seek bar position
    if (previewSeek) return;
    let seekValue = 0; // Reset seek bar when no duration
    if (duration > 0) {
      seekValue = (currentTime / duration) * 100;
      if (!(isFinite(seekValue) && seekValue >= 0 && seekValue <= 100)) seekValue = null;
    }
    if (seekValue !== null) {
      // The browser snaps the bar to its step. A value at least 0.1 step away from a
      // rounding boundary, in the same step as the last write, on an unchanged bar,
      // cannot change its value or fill, so skip the per-frame write and restyle.
      const steps = seekValue / Number(this.seekBar.step);
      const step = Math.round(steps);
      const settled = Math.abs(steps - step) <= 0.4;
      const last = this.lastSeekBarWrite;
      if (settled && last?.bar === this.seekBar && last.step === step &&
          last.text === this.seekBar.value) return;
      this.seekBar.value = seekValue;
      this.lastSeekBarWrite = { bar: this.seekBar, step: settled ? step : null, text: this.seekBar.value };
    }
    updateRangeFill(this.seekBar);
  }

  /**
   * Format time in seconds to MM:SS format
   */
  formatTime(time) {
    if (isNaN(time)) return '00:00';
    
    const minutes = Math.floor(time / 60);
    const seconds = Math.floor(time % 60);
    
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  }

  /**
   * Remove player UI from DOM
   */
  removeUI() {
    this.isSeeking = false;
    this.endQueueDrag();
    this.cancelQueueHold();
    this.heldQueueItem = null;
    this.resetVideoGestures();
    this.setVideoExpanded(false);
    this.hideVideoControls();
    this.videoElement?.removeEventListener('loadeddata', this.onVideoLoaded);
    this.videoElement?.removeEventListener('seeked', this.onVideoLoaded);
    this.videoElement?.removeEventListener('resize', this.onVideoLoaded);
    window.removeEventListener?.('resize', this.onVideoViewportChange);
    this.video.setEnabled(false);
    this.videoElement = null;
    this.updateIOSPip(null);
    this.iosPipButton = null;
    this.refreshVideoPlayback();
    this.videoExpandButton = null;
    this.documentRef?.removeEventListener?.('keydown', this.onVideoKeyDown, true);
    this.isDisposed = true;
    this.cancelArtworkPreload();
    this.trackPresentationGeneration += 1;
    this.lastAppliedArtworkUrl = null;
    if (this.positionRaf !== null) {
      cancelAnimationFrame(this.positionRaf);
      this.positionRaf = null;
    }
    this.documentRef?.removeEventListener?.('visibilitychange', this.onVisibilityChange);
    this.closePlayerPopup();
    this.removeStateListeners();
    
    if (this.container && this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
    
    this.container = null;
    this.trackNameDisplay = null;
    this.seekBar = null;
    this.timeDisplay = null;
    this.playPauseButton = null;
    this.stopButton = null;
    this.prevButton = null;
    this.nextButton = null;
    this.repeatButton = null;
    this.shuffleButton = null;
    this.speedButton = null;
    this.volumeSlider = null;
    this.volumeValue = null;
    this.muteButton = null;
    this.closeButton = null;
    this.expandButton = null;
    this.miniPlayerButton = null;
    this.restoreButton = null;
    this.pinButton = null;
    this.artworkImage = null;
    this.playlistDisplay = null;
    window.uiManager?.mobileNav?.updatePlayerPlaceholder?.();
  }

  t(key, params = {}) {
    const text = window.uiManager?.t ? window.uiManager.t(key, params) : key;
    if (text !== key) return text;
    const fallback = {
      'library.action.showInLibrary': 'Show in Library',
      'library.action.goToAlbum': 'Go to Album',
      'library.action.goToArtist': 'Go to Artist',
      'library.action.addToPlaylist': 'Add to Playlist',
      'library.action.moveUp': 'Move Up',
      'library.action.moveDown': 'Move Down',
      'library.action.moveToTop': 'Move to Top',
      'library.action.moveToBottom': 'Move to Bottom',
      'library.action.saveQueueAsPlaylist': 'Save Queue as Playlist',
      'library.action.newPlaylist': 'New Playlist',
      'library.prompt.playlistName': 'Playlist name',
      'library.prompt.queuePlaylistName': 'Queue',
      'library.action.cancel': 'Cancel',
      'library.queue.previousPage': 'Previous queue page',
      'library.queue.nextPage': 'Next queue page',
      'library.queue.trackNumber': `Track ${params.number ?? ''}`,
      'library.state.ok': 'OK',
      'library.state.noResolvedTracks': 'There are no available library tracks.',
      'ui.title.expandPlayer': 'Expand player',
      'ui.title.collapsePlayer': 'Collapse player',
      'ui.title.restoreVideo': 'Restore video size',
      'visualizer.expand': 'Fill app window',
      'ui.preservePitch': 'Preserve Pitch'
    };
    return fallback[key] || String(key).replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
  }
}

function setElementClass(element, className, enabled) {
  if (typeof element?.classList?.toggle === 'function') {
    element.classList.toggle(className, enabled);
    return;
  }
  const classes = new Set(String(element?.className || '').split(/\s+/).filter(Boolean));
  if (enabled) classes.add(className);
  else classes.delete(className);
  element.className = [...classes].join(' ');
}

function revealPlaylistItem(playlist, item) {
  if (!playlist || !item) return;
  const playlistRect = playlist.getBoundingClientRect?.();
  const itemRect = item.getBoundingClientRect?.();
  if (!playlistRect || !itemRect) return;
  const paginationRect = playlist.querySelector?.('.player-queue-pagination')?.getBoundingClientRect?.();
  const visibleTop = paginationRect
    ? Math.min(playlistRect.bottom, Math.max(playlistRect.top, paginationRect.bottom))
    : playlistRect.top;
  let scrollDelta = 0;
  if (itemRect.top < visibleTop) scrollDelta = itemRect.top - visibleTop;
  else if (itemRect.bottom > playlistRect.bottom) scrollDelta = itemRect.bottom - playlistRect.bottom;
  if (scrollDelta !== 0) playlist.scrollTop += scrollDelta;
}

function reportLibraryActionError(context, error) {
  console.error(context, error);
  window.uiManager?.setError?.('library.error.actionFailed', true);
}

function clampMenuToViewport(menu) {
  const rect = menu.getBoundingClientRect?.();
  if (!rect || typeof window === 'undefined') return;
  const margin = 8;
  if (rect.right > window.innerWidth - margin) {
    menu.style.left = `${Math.max(margin, window.innerWidth - rect.width - margin)}px`;
  }
  if (rect.bottom > window.innerHeight - margin) {
    menu.style.top = `${Math.max(margin, window.innerHeight - rect.height - margin)}px`;
  }
}

function hasLibraryTrackDrag(dataTransfer) {
  return Array.from(dataTransfer?.types || []).includes('application/x-effetune-library-tracks');
}

function getLibraryTrackDragPayload(dataTransfer) {
  try {
    const raw = dataTransfer?.getData?.('application/x-effetune-library-tracks');
    const parsed = JSON.parse(raw || '[]');
    if (Array.isArray(parsed)) {
      const trackIds = normalizeLegacyTrackIds(parsed);
      return trackIds.length ? { kind: 'legacy', trackIds } : null;
    }
    if (
      !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.keys(parsed).sort().join(',') !== 'contextToken,selectionDescriptor' ||
      parsed.contextToken !== parsed.selectionDescriptor?.contextToken
    ) return null;
    const selectionDescriptor = validateSelectionDescriptor(parsed.selectionDescriptor);
    return { kind: 'selection', selectionDescriptor };
  } catch (_) {
    return null;
  }
}

function normalizeLegacyTrackIds(value) {
  if (!Array.isArray(value) || value.length > 4096) return [];
  const unique = [];
  const seen = new Set();
  for (const trackId of value) {
    if (typeof trackId !== 'string' || !trackId || seen.has(trackId)) continue;
    seen.add(trackId);
    unique.push(trackId);
  }
  return unique;
}

async function listAllPlayerPlaylists(service) {
  const context = await service.openListContext();
  const rows = [];
  let cursor = null;
  const seenCursors = new Set();
  try {
    do {
      const page = await service.readListContext(context.contextToken, { cursor, limit: 500 });
      rows.push(...(page.rows ?? []));
      if (rows.length > 10000) throw new Error('Playlist picker exceeds its supported item limit');
      cursor = page.nextCursor ?? null;
      if (cursor && seenCursors.has(cursor)) throw new Error('Playlist picker cursor did not advance');
      if (cursor) seenCursors.add(cursor);
    } while (cursor);
    return rows;
  } finally {
    await service.releaseListContext(context.contextToken);
  }
}
