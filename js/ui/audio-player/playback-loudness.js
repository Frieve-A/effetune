import { isAndroidHost } from '../../android/bridge.js';
import { getLibraryManager, invalidateReplayGain, readReplayGain, resolveReplayGain } from './replay-gain.js';

// Long enough for one song to decode; each progress update and the outcome replace the message.
const PROGRESS_MESSAGE_MS = 10 * 60 * 1000;
const readTagGain = track => readReplayGain(track, { source: 'tags', fallback: false });

// A prepared transition can be reused while the conditions for pre-play analysis match.
export function playbackLoudnessPolicy(settings) {
  if (!settings?.analyzeBeforePlay || (settings.mode !== 'track' && settings.mode !== 'album') ||
      isAndroidHost()) return null;
  return settings.mode + (settings.source === 'tags' ? ':tags' : ':library');
}

async function isUnsupported(catalog, trackUid) {
  return (await catalog.getTrackLoudness?.({ trackUid, statusOnly: true }))?.status === 'unsupported';
}

/**
 * The analysis a library track needs before it may play with "Analyze before playback",
 * or null when it plays now: the option is off, the track is not in the library, or the
 * preferred tags already carry a gain. An unsupported song needs a tag gain to play.
 * In album mode the rest of its album is measured too.
 */
export async function findPlaybackLoudnessWork(track, contextManager) {
  const settings = contextManager?.audioPlayer?.replayGain ?? {};
  const trackUid = track?.libraryTrackId;
  if (!playbackLoudnessPolicy(settings) || !trackUid || contextManager.isMidiTrack(track)) return null;
  if (settings.source === 'tags' && await readTagGain(track)) return null;
  const manager = await getLibraryManager();
  if (!manager?.client) return null;
  const scope = { trackUid, album: settings.mode === 'album' };
  const { totalCount } = await manager.client.listPendingLoudness({ ...scope, limit: 1 });
  if (totalCount) return { manager, scope };
  return await isUnsupported(manager.client, trackUid) && !await readTagGain(track)
    ? { unsupported: true } : null;
}

/**
 * Measure and save what the track needs, then report a gain the peak ceiling holds below the target.
 * Resolves to 'ready', 'cancelled' when `signal` aborts, or 'failed' when the track could not be
 * measured and must not play uncorrected.
 */
export async function preparePlaybackLoudness(track, contextManager, signal, onAnalysisStateChange) {
  const ui = globalThis.window?.uiManager;
  try {
    const work = await findPlaybackLoudnessWork(track, contextManager);
    signal?.throwIfAborted();
    let blocked = work?.unsupported === true;
    if (work && !blocked) {
      const { manager, scope } = work;
      const catalog = manager.client;
      const { runLoudnessAnalysis } = await import('../../library/loudness/analysis-job.js');
      signal?.throwIfAborted();
      let progressMessage;
      onAnalysisStateChange?.(true);
      try {
        await runLoudnessAnalysis({
          catalog: {
            listPendingLoudness: page => catalog.listPendingLoudness({ ...page, ...scope }),
            saveTrackLoudness: request => catalog.saveTrackLoudness(request)
          },
          resolveSource: ({ trackUid }) => manager.runtime === 'electron'
            ? manager.resolvePlaybackSource(trackUid) : catalog.resolveSequenceEntrySource({ trackUid }),
          signal,
          onProgress: progress => {
            if (!signal?.aborted) progressMessage = ui?.showTransientMessage?.(
              'player.loudness.analyzing', false, progress, PROGRESS_MESSAGE_MS);
          },
          refreshLoudness: () => manager.refreshLoudness()
        });
      } catch (error) {
        if (!signal?.aborted) console.warn('Loudness analysis before playback failed:', error);
      } finally {
        progressMessage?.clear?.();
        onAnalysisStateChange?.(false);
      }
      signal?.throwIfAborted();
      await invalidateReplayGain(contextManager);
      // Unreadable tracks stay pending and unsupported tracks are recorded. Either needs tags to play.
      const { totalCount } = await catalog.listPendingLoudness({ trackUid: scope.trackUid, limit: 1 });
      blocked = (totalCount || await isUnsupported(catalog, scope.trackUid)) && !await readTagGain(track);
    }
    if (blocked) {
      signal?.throwIfAborted();
      ui?.setError?.('player.loudness.failed', true);
      return 'failed';
    }
    const settings = contextManager?.audioPlayer?.replayGain;
    if (!settings?.analyzeBeforePlay) return 'ready';
    const { limitedDb } = resolveReplayGain(await contextManager.readPlaybackReplayGain(track), settings);
    signal?.throwIfAborted();
    if (limitedDb >= 0.05) ui?.setError?.('player.loudness.limited', false, { db: limitedDb.toFixed(1) });
    return 'ready';
  } catch (error) {
    if (signal?.aborted) return 'cancelled';
    console.warn('Loudness preparation before playback failed:', error);
    ui?.setError?.('player.loudness.failed', true);
    return 'failed';
  }
}
