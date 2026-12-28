import { rememberDiagnosticNames } from '../../diagnostics/diagnostic-log.js';
import { readRiffInfoTagsFromBlob } from '../../library/metadata/riff-info.js';
import { repairLegacyMetadataMojibake } from '../../library/metadata/text-encoding.js';
import { createTrackFromMetadata } from '../../library/metadata/metadata-mapper.js';

export const audioContextManagerMetadataMethods = {
  getMetadataRepairHints(referenceTexts = []) {
    const cleanReferences = referenceTexts
      .filter(value => typeof value === 'string')
      .map(value => value.trim())
      .filter(Boolean);
    const navigatorRef = typeof navigator !== 'undefined' ? navigator : null;
    const uiManager = typeof window !== 'undefined' ? window.uiManager : null;
    return {
      languagePreference: uiManager?.languagePreference || '',
      language: uiManager?.userLanguage || '',
      browserLanguage: navigatorRef?.language || '',
      browserLanguages: Array.isArray(navigatorRef?.languages) ? navigatorRef.languages.slice(0, 8) : [],
      referenceTexts: cleanReferences
    };
  },

  normalizeMetadataTagText(value, referenceTexts = []) {
    if (value === null || value === undefined) return '';
    return repairLegacyMetadataMojibake(String(value), this.getMetadataRepairHints(referenceTexts)).trim();
  },

  // ===== METADATA HANDLING =====

  /**
   * Load metadata for a track
   */
  loadMetadata(track, loadRequest = null, targetIndex = null) {
    track = track?.presentationTrack ?? track;
    const metadataRequest = this.beginMetadataRequest(track, loadRequest, targetIndex);
    const currentIndex = metadataRequest.targetIndex >= 0
      ? metadataRequest.targetIndex
      : this.audioPlayer.stateManager.getCurrentTrackIndex();
    this.updateState({
      isTrackPresentationPending: true
    }, 'Track presentation metadata loading');

    if (track?.meta?.title) {
      if (!this.isActiveMetadataRequest(metadataRequest)) return;
      const displayText = this.getDisplayTrackName(track);
      const libraryManager = window.libraryManager;
      const artworkId = libraryManager?.runtime
        ? track.libraryTrackId
        : track.meta.artworkId;
      const metadataArtworkUrl = typeof track.meta.artworkUrl === 'string' && track.meta.artworkUrl
        ? track.meta.artworkUrl
        : this.createArtworkURL(track.meta.picture);
      const shouldLoadArtwork = !metadataArtworkUrl && !!artworkId && !!libraryManager?.getArtworkThumbURL;
      this.updateState({
        currentTrackName: displayText,
        artworkUrl: metadataArtworkUrl,
        isTrackPresentationPending: shouldLoadArtwork
      }, 'Catalog metadata loaded');
      this.updateTrackNameDisplayText(displayText);
      if (shouldLoadArtwork) {
        libraryManager.getArtworkThumbURL(
          artworkId,
          libraryManager.runtime ? { reason: 'now-playing' } : undefined
        ).then(async artworkUrl => {
          if (!this.isMetadataRequestCurrent(metadataRequest, currentIndex)) return;
          const ownedUrl = await this.adoptLibraryArtworkURL(artworkUrl);
          const isOwnedArtworkUrl = !!ownedUrl && ownedUrl !== artworkUrl;
          if (!this.isMetadataRequestCurrent(metadataRequest, currentIndex)) {
            // The request went stale while duplicating the artwork. Revoke only
            // our freshly-created owned URL so a late sibling never revokes the
            // current track's live artwork (and the duplicate does not leak).
            if (isOwnedArtworkUrl && typeof URL !== 'undefined' &&
              typeof URL.revokeObjectURL === 'function') {
              try {
                URL.revokeObjectURL(ownedUrl);
              } catch (_) {
                // Ignore revoke failures for stale URLs.
              }
            }
            return;
          }
          if (isOwnedArtworkUrl) {
            // Install as the current owned URL, revoking the previous owned URL.
            this.clearArtworkURL();
            this.currentArtworkURL = ownedUrl;
          }
          this.updateState({
            artworkUrl: ownedUrl || '',
            isTrackPresentationPending: false
          }, 'Catalog artwork loaded');
        }).catch(() => {
          if (!this.isMetadataRequestCurrent(metadataRequest, currentIndex)) return;
          this.updateState({
            artworkUrl: '',
            isTrackPresentationPending: false
          }, 'Catalog artwork unavailable');
        });
      }
      this.updateMediaSessionWithTags(
        track.meta.title,
        track.meta.artist || '',
        track.meta.album || '',
        metadataArtworkUrl
      );
      return;
    }

    if (isReadableFile(track.file)) {
      this.readFileTags(track.file, currentIndex, metadataRequest);
    } else if (this.shouldUseElectronFileRead(track.path) && window.electronAPI.readTrackTags) {
      this.readTrackTagsFromPath(track, currentIndex, metadataRequest);
    } else {
      this.fallbackToMediaSession(currentIndex, metadataRequest);
    }
  },

  /**
   * Show embedded tags ({ title, artist, album, picture }) as the current track presentation
   */
  applyTagMetadata(tags, fallbackName, label) {
    const title = this.normalizeMetadataTagText(tags.title || '', [fallbackName]);
    const tagReferenceTexts = [title, fallbackName];
    const artist = this.normalizeMetadataTagText(tags.artist || '', tagReferenceTexts);
    const album = this.normalizeMetadataTagText(tags.album || '', tagReferenceTexts);
    rememberDiagnosticNames('track', [title, artist, album]);
    const artworkUrl = this.createArtworkURL(tags.picture);
    const displayText = title ? (artist ? `${artist} - ${title}` : title) : fallbackName;

    this.updateState({
      currentTrackName: displayText,
      artworkUrl,
      isTrackPresentationPending: false
    }, label);
    this.updateTrackNameDisplayText(displayText);

    this.updateMediaSessionWithTags(title || fallbackName, artist, album, artworkUrl);
  },

  /**
   * Read embedded tags from a file, mapped as the library scan does so both show the same text
   */
  async readFileTags(file, currentIndex, metadataRequest = null) {
    let tags = null;
    try {
      const { parseBlob } = await import('../../vendor/music-metadata-browser.mjs');
      const [metadata, riffInfoTags] = await Promise.all([
        parseBlob(file, { duration: false, skipCovers: false }),
        readRiffInfoTagsFromBlob(file).catch(() => [])
      ]);
      const { title, artist, album } = createTrackFromMetadata(
        { fileName: file.name, size: file.size },
        metadata, Date.now(), { languageHints: this.getMetadataRepairHints(), riffInfoTags });
      tags = { title, artist, album, picture: metadata.common?.picture?.[0] };
    } catch (error) {
      console.debug('File metadata unavailable:', error);
    }
    if (!this.isMetadataRequestCurrent(metadataRequest, currentIndex)) return;
    if (tags) {
      this.applyTagMetadata(tags, file.name, 'File metadata loaded');
    } else {
      this.fallbackToMediaSession(currentIndex, metadataRequest);
    }
  },

  /**
   * Read tags of a local desktop file by path in the main process
   */
  async readTrackTagsFromPath(track, currentIndex, metadataRequest = null) {
    let tags = null;
    try {
      tags = await window.electronAPI.readTrackTags(track.path);
    } catch (error) {
      console.warn('Error reading track tags by path:', error);
    }
    // Diagnostics describe the source format from this read instead of parsing the file again.
    if (tags?.sourceFormat) track.sourceFormat = tags.sourceFormat;
    if (!this.isMetadataRequestCurrent(metadataRequest, currentIndex)) return;
    if (tags) {
      this.applyTagMetadata(tags, track.name, 'Path metadata loaded');
    } else {
      this.fallbackToMediaSession(currentIndex, metadataRequest);
    }
  },

  /**
   * Update MediaSession API with metadata
   */
  updateMediaSessionWithTags(title, artist, album, artworkUrl = '') {
    if (this.audioPlayer?.mediaSessionManager?.updateMetadataFromTags) {
      this.audioPlayer.mediaSessionManager.updateMetadataFromTags(title, artist, album, artworkUrl);
      return;
    }

    const navigatorRef = typeof navigator !== 'undefined' ? navigator : null;
    if (navigatorRef && 'mediaSession' in navigatorRef && typeof MediaMetadata !== 'undefined') {
      const metadata = {
        title: title || 'Unknown Title',
        artist: artist || 'Unknown Artist',
        album: album || 'Unknown Album'
      };
      if (artworkUrl) {
        metadata.artwork = [{ src: artworkUrl }];
      }
      navigatorRef.mediaSession.metadata = new MediaMetadata({
        ...metadata
      });

      const state = this.getCurrentState();
      navigatorRef.mediaSession.playbackState = state?.isPlaying ? 'playing' : 'paused';
      this.setupMediaSessionHandlers();
    }
  },

  updateTrackNameDisplayText(displayText) {
    const playerUi = this.audioPlayer.ui;
    if (typeof playerUi?.setTrackNameDisplayText === 'function') {
      playerUi.setTrackNameDisplayText(displayText);
    } else if (playerUi?.trackNameDisplay) {
      playerUi.trackNameDisplay.textContent = displayText;
    }
  },

  createArtworkURL(picture) {
    if (!picture?.data?.length || !picture.format || typeof Blob === 'undefined' || typeof URL === 'undefined') {
      this.clearArtworkURL();
      return '';
    }

    try {
      this.clearArtworkURL();
      const bytes = picture.data instanceof Uint8Array ? picture.data : new Uint8Array(picture.data);
      const blob = new Blob([bytes], { type: picture.format });
      this.currentArtworkURL = URL.createObjectURL(blob);
      return this.currentArtworkURL;
    } catch (error) {
      console.warn('Failed to create artwork URL:', error);
      this.clearArtworkURL();
      return '';
    }
  },

  /**
   * Duplicate a library artwork object URL into a player-owned object URL so
   * the library cache can revoke its copy without breaking the player state
   * or MediaSession artwork.
   */
  async adoptLibraryArtworkURL(artworkUrl) {
    if (!artworkUrl) return '';
    if (typeof fetch !== 'function' || typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function') {
      return artworkUrl;
    }
    try {
      const response = await fetch(artworkUrl);
      const blob = await response.blob();
      // Only create and return the owned URL. The caller installs it as
      // this.currentArtworkURL after re-checking staleness, or revokes it if
      // the request went stale, so a late sibling never revokes the current
      // track's live artwork URL.
      return URL.createObjectURL(blob);
    } catch (_) {
      // Fall back to the shared cache URL if duplication fails.
      return artworkUrl;
    }
  },

  clearArtworkURL() {
    if (this.currentArtworkURL && typeof URL !== 'undefined') {
      try {
        URL.revokeObjectURL(this.currentArtworkURL);
      } catch (error) {
        // Ignore stale object URLs.
      }
    }
    this.currentArtworkURL = null;
  },

  /**
   * Set up MediaSession API action handlers for media controls
   */
  setupMediaSessionHandlers() {
    if (this.audioPlayer?.mediaSessionManager?.setupActionHandlers) {
      this.audioPlayer.mediaSessionManager.setupActionHandlers();
      return;
    }

    const navigatorRef = typeof navigator !== 'undefined' ? navigator : null;
    if (!navigatorRef || !('mediaSession' in navigatorRef)) return;

    navigatorRef.mediaSession.setActionHandler('play', () => {
      this.audioPlayer?.resumeAudioContextInGesture?.();
      const result = this.play();
      navigatorRef.mediaSession.playbackState = 'playing';
      return result;
    });

    navigatorRef.mediaSession.setActionHandler('pause', () => {
      const result = this.pause();
      navigatorRef.mediaSession.playbackState = 'paused';
      return result;
    });

    navigatorRef.mediaSession.setActionHandler('nexttrack', () => {
      return this.audioPlayer.playNext();
    });

    navigatorRef.mediaSession.setActionHandler('previoustrack', () => {
      return this.audioPlayer.playPrevious();
    });

    navigatorRef.mediaSession.setActionHandler('stop', () => {
      const result = this.stop();
      navigatorRef.mediaSession.playbackState = 'paused';
      return result;
    });

    navigatorRef.mediaSession.setActionHandler('seekto', (details) => {
      if (details.seekTime !== undefined) {
        this.audioPlayer?.resumeAudioContextInGesture?.();
        return this.seek(details.seekTime);
      }
      return undefined;
    });
  },

  /**
   * Fallback to MediaSession API with basic track info
   */
  fallbackToMediaSession(currentIndex, metadataRequest = null) {
    if (!this.isMetadataRequestCurrent(metadataRequest, currentIndex)) return;

    const track = metadataRequest?.track ?? this.audioPlayer.playbackManager?.getTrack(currentIndex);
    if (track?.meta?.title) return;

    if (this.audioPlayer.audioElement?.duration > 0) {
      if (this.audioPlayer.audioElement.title) {
        this.clearArtworkURL();
        this.updateState({
          currentTrackName: this.audioPlayer.audioElement.title,
          artworkUrl: '',
          isTrackPresentationPending: false
        }, 'Audio element metadata fallback');
        this.updateTrackNameDisplayText(this.audioPlayer.audioElement.title);
        this.updateMediaSessionWithTags(this.audioPlayer.audioElement.title, '', '', '');
        return;
      }
    }

    if (track && track.name) {
      const displayText = this.getDisplayTrackName(track);
      this.clearArtworkURL();
      this.updateState({
        currentTrackName: displayText,
        artworkUrl: '',
        isTrackPresentationPending: false
      }, 'Track name metadata fallback');
      this.updateTrackNameDisplayText(displayText);
      this.updateMediaSessionWithTags(displayText, '', '', '');
      return;
    }

    this.updateState({
      isTrackPresentationPending: false
    }, 'Track presentation metadata fallback completed');
  },

  /**
   * Update track name from audio metadata
   */
  updateTrackNameFromMetadata() {
    if (!this.audioPlayer.audioElement) return;

    const currentIndex = this.audioPlayer.stateManager.getCurrentTrackIndex();
    this.fallbackToMediaSession(currentIndex);
  },
};

export function isFileObject(value) {
  return typeof File !== 'undefined' && value instanceof File;
}

// Native mobile documents offer the name and range reads of a File without being File instances.
function isReadableFile(value) {
  return typeof value?.name === 'string' && typeof value.slice === 'function';
}

// Local file paths that only the Electron main process can read; URL-like sources do not qualify.
export function isLocalFilePath(path) {
  if (typeof path !== 'string') return false;
  if (/^[A-Za-z]:[\\/]/.test(path)) return true;
  if (/^[A-Za-z][A-Za-z\d+\-.]*:/.test(path)) return false;
  return path.startsWith('/') || path.startsWith('\\\\') || path.includes('\\');
}
