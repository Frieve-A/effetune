import { getReplayGain } from '../../library/metadata/metadata-mapper.js';
import { isLocalFilePath } from './audio-context-manager-metadata.js';

// Reads per source, keyed by the song object; invalidation replaces both maps.
let replayGainCaches = { library: new WeakMap(), tags: new WeakMap() };
// Library playback creates a new track object per start, so Electron reads are also shared by path.
const replayGainPathCache = new Map();
const MAX_CACHED_REPLAY_GAIN_PATHS = 64;

/**
 * The object that identifies a song for ReplayGain: a converted playable copy shares its original's values.
 */
export function getReplayGainTrackKey(track) {
  const key = track?.presentationTrack ?? track;
  return key && typeof key === 'object' ? key : null;
}

/**
 * Linear playback gain for the stored ReplayGain values and player settings.
 * Returns 1 when ReplayGain is off or the file carries no usable gain.
 */
export function computeReplayGainFactor(replayGain, settings) {
  return resolveReplayGain(replayGain, settings).factor;
}

/**
 * The linear gain and how many dB the peak ceiling holds it below the target (0 when it does not).
 */
export function resolveReplayGain(replayGain, {
  mode, preampDb = 0, preventClipping, target, autoTarget = -18, peakCeilingDb = 0
} = {}) {
  if (!replayGain || (mode !== 'track' && mode !== 'album')) return { factor: 1, limitedDb: 0 };
  const preferAlbum = mode === 'album';
  const primaryGain = preferAlbum ? replayGain.albumGainDb : replayGain.trackGainDb;
  const useAlbum = Number.isFinite(primaryGain) ? preferAlbum : !preferAlbum;
  const gainDb = useAlbum ? replayGain.albumGainDb : replayGain.trackGainDb;
  if (!Number.isFinite(gainDb)) return { factor: 1, limitedDb: 0 };

  const adjustment = target === 'auto' ? autoTarget + 18 : (Number.isFinite(preampDb) ? preampDb : 0);
  const factor = 10 ** ((gainDb + adjustment) / 20);
  if (!preventClipping) return { factor, limitedDb: 0 };
  const primaryPeak = useAlbum ? replayGain.albumPeak : replayGain.trackPeak;
  const peak = Number.isFinite(primaryPeak) ? primaryPeak : (useAlbum ? replayGain.trackPeak : replayGain.albumPeak);
  if (!(peak > 0)) return { factor, limitedDb: 0 };
  const limit = 10 ** (peakCeilingDb / 20) / peak;
  return factor > limit ? { factor: limit, limitedDb: 20 * Math.log10(factor / limit) } : { factor, limitedDb: 0 };
}

export function computeAutoTarget({ mode, peakCeilingDb = 0 }, stats) {
  const plr = mode === 'album' ? stats?.albumPlr : stats?.trackPlr;
  return Number.isFinite(plr) ? peakCeilingDb - plr : -18;
}

export function replayGainSettings(preferences) {
  return {
    mode: preferences.replayGainMode,
    target: preferences.replayGainTarget,
    preampDb: preferences.replayGainPreampDb,
    autoCoverage: preferences.replayGainAutoCoverage,
    preventClipping: preferences.replayGainPreventClipping,
    peakCeilingDb: preferences.replayGainPeakCeilingDb,
    source: preferences.replayGainSource,
    analyzeBeforePlay: preferences.replayGainAnalyzeBeforePlay
  };
}

export async function getLibraryManager() {
  const ui = globalThis.window?.uiManager;
  const manager = ui?.libraryManager ?? await ui?.ensureLibraryManager?.();
  if (manager?.initPromise) await manager.initPromise;
  return manager;
}

export async function getLoudnessClient() {
  return (await getLibraryManager())?.client;
}

export function invalidateReplayGain(contextManager) {
  replayGainCaches = { library: new WeakMap(), tags: new WeakMap() };
  replayGainPathCache.clear();
  return contextManager?.applyReplayGainPreference?.();
}

/**
 * Read the values of the preferred source, the library measurement or the file's tags,
 * and the other source only when the preferred one has no usable gain.
 * Set `fallback` to false to read only that source. `readTags` replaces the default tag reader.
 */
export async function readReplayGain(track, { source = 'library', readTags = readTagReplayGain, fallback = true } = {}) {
  const key = getReplayGainTrackKey(track);
  if (!key) return null;
  const library = () => readCachedReplayGain('library', key, readLibraryReplayGain);
  const tags = () => readCachedReplayGain('tags', key, readTags);
  const [preferred, alternate] = source === 'tags' ? [tags, library] : [library, tags];
  return await preferred() ?? (fallback ? await alternate() : null);
}

function readCachedReplayGain(source, key, read) {
  const caches = replayGainCaches;
  let pending = caches[source].get(key);
  if (!pending) {
    pending = Promise.resolve().then(() => read(key)).then(usableReplayGain, error => {
      console.debug(`ReplayGain ${source} could not be read:`, error);
      return null;
    }).then(value => caches === replayGainCaches ? value : readCachedReplayGain(source, key, read));
    caches[source].set(key, pending);
  }
  return pending;
}

function usableReplayGain(value) {
  return Number.isFinite(value?.trackGainDb) || Number.isFinite(value?.albumGainDb) ? value : null;
}

async function readLibraryReplayGain(track) {
  if (!track.libraryTrackId) return null;
  const client = await getLoudnessClient();
  const row = await client?.getTrackLoudness?.({ trackUid: track.libraryTrackId });
  if (!Number.isFinite(row?.integrated)) return null;
  return {
    trackGainDb: -18 - row.integrated, trackPeak: 10 ** (row.truePeak / 20),
    albumGainDb: Number.isFinite(row.albumIntegrated) ? -18 - row.albumIntegrated : null,
    albumPeak: Number.isFinite(row.albumTruePeak) ? 10 ** (row.albumTruePeak / 20) : null
  };
}

function readTagReplayGain(track) {
  if (typeof Blob !== 'undefined' && track.file instanceof Blob) return readBlobReplayGain(track.file);
  const readByPath = typeof window !== 'undefined' ? window.electronAPI?.readReplayGain : null;
  if (typeof readByPath !== 'function' || !isLocalFilePath(track.path)) return null;
  // Least recently used order: a hit moves the path to the end, the oldest entry is evicted.
  let pending = replayGainPathCache.get(track.path);
  if (pending) replayGainPathCache.delete(track.path);
  else {
    pending = readByPath(track.path).then(replayGain => replayGain ?? null, error => {
      // Forget a failed read so a later track object for this path tries again.
      if (replayGainPathCache.get(track.path) === pending) replayGainPathCache.delete(track.path);
      throw error;
    });
  }
  replayGainPathCache.set(track.path, pending);
  if (replayGainPathCache.size > MAX_CACHED_REPLAY_GAIN_PATHS) {
    replayGainPathCache.delete(replayGainPathCache.keys().next().value);
  }
  return pending;
}

async function readBlobReplayGain(file) {
  const { parseBlob } = await import('../../vendor/music-metadata-browser.mjs');
  return getReplayGain(await parseBlob(file, { duration: false, skipCovers: true }));
}
