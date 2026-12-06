import assert from 'node:assert/strict';
import test from 'node:test';

import { PlaybackManager } from '../../js/ui/audio-player/playback-manager.js';
import { AudioPlayer } from '../../js/ui/audio-player.js';
import { AudioContextManager } from '../../js/ui/audio-player/audio-context-manager.js';
import { CatalogPlaybackBridge } from '../../js/ui/audio-player/catalog-playback-bridge.js';
import { getPlaybackRegion } from '../../js/ui/audio-player/playback-region.js';
import { normalizePlaybackSourceDescriptor } from '../../js/ui/audio-player/playback-source-policy.js';
import {
  CatalogSequence,
  claimFolderPermissionAttempt
} from '../../js/ui/audio-player/playback-sequence.js';
import { StateManager } from '../../js/ui/audio-player/state-manager.js';
import { readReplayGain } from '../../js/ui/audio-player/replay-gain.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';

function createHarness() {
  const calls = [];
  const audioPlayer = {
    libraryOperationService: null,
    resumeAudioContextInGesture() {
      calls.push(['resume']);
      return true;
    },
    contextManager: {
      async loadTrack(track, ordinal) {
        calls.push(['loadTrack', track.entryInstanceId, ordinal]);
        return true;
      },
      async play() {
        calls.push(['play']);
        return true;
      },
      async seamlessTransition(track, ordinal) {
        calls.push(['seamlessTransition', track.entryInstanceId, ordinal]);
        return true;
      },
      async transitionToNextTrack(track, ordinal) {
        calls.push(['transitionToNextTrack', track.entryInstanceId, ordinal]);
        return true;
      },
      getDirectElectronMediaSource(track) {
        return typeof track?.path === 'string'
          ? `file:///${track.path.replace(/\\/g, '/')}`
          : null;
      },
      clearNextTrackBuffer() {},
      stop() {},
      isUsingBufferPlayback() { return false; }
    },
    audioElement: { currentTime: 0 },
    ui: { updatePlayerUIState() {}, updatePlayPauseButton() {} }
  };
  audioPlayer.stateManager = new StateManager(audioPlayer);
  const manager = new PlaybackManager(audioPlayer);
  audioPlayer.playbackManager = manager;
  return { audioPlayer, calls, manager };
}

function catalogDescriptor(overrides = {}) {
  const sourceCalls = overrides.sourceCalls ?? [];
  return {
    sequenceId: overrides.sequenceId ?? 'catalog-sequence',
    itemCount: overrides.itemCount ?? 1_000_000,
    async readPage({ startOrdinal, limit }) {
      return {
        rows: Array.from({ length: limit }, (_, index) => ({
          ...(overrides.firstEntryInstanceId &&
              startOrdinal + index === (overrides.provisionalOrdinal ?? 0)
            ? { entryInstanceId: overrides.firstEntryInstanceId }
            : {}),
          trackUid: `${overrides.prefix ?? 'track'}-${startOrdinal + index}`,
          title: `Track ${startOrdinal + index}`,
          artist: 'Catalog Artist'
        }))
      };
    },
    async resolveSource(request) {
      sourceCalls.push(request);
      return { path: `/music/${request.trackUid}.flac` };
    },
    sourceCalls,
    ...(overrides.shuffleSeed !== undefined ? { shuffleSeed: overrides.shuffleSeed } : {}),
    ...(overrides.shuffleEnabled !== undefined ? { shuffleEnabled: overrides.shuffleEnabled } : {})
  };
}

async function withPlaybackHarness(callback) {
  return withGlobals({
    document: { addEventListener() {}, removeEventListener() {} },
    window: {},
    File: class FakeFile {}
  }, () => callback(createHarness()));
}

test('moving a duplicate queue entry keeps playback, the saved position and the next track in sync', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    manager.loadFiles(['/a.flac', '/b.flac', '/a.flac', '/c.flac']);
    const [first, second, playing, last] = manager.playlist;
    const presentation = { ...playing, name: 'Playing A' };
    audioPlayer.stateManager.updateState({
      currentTrack: presentation, currentTrackIndex: 2, currentTrackPosition: 37,
      currentTrackDuration: 60, isPlaying: true, isStopped: false
    });
    const requests = [];
    audioPlayer.playbackSession = { request: (_player, options) => requests.push(options) };
    manager.notePlaybackSessionMediaTrack(presentation);
    const oldPlan = await manager.preparePlannedAutomaticMove();
    assert.equal(oldPlan.nextTrack, last);
    assert.equal(await manager.moveQueueEntry(2, 0, playing), true);
    assert.deepEqual(manager.playlist, [playing, first, second, last]);
    assert.deepEqual(manager.originalPlaylist.map(row => row.entryInstanceId), manager.playlist.map(row => row.entryInstanceId));
    assert.equal(await manager.moveQueueEntry(2, 0, playing), false);
    assert.equal(await manager.moveQueueEntry(0, 0, playing), false);
    assert.equal(manager.isPlannedAutomaticMoveCurrent(oldPlan), false);
    assert.equal((await manager.preparePlannedAutomaticMove()).nextTrack, first);
    const state = audioPlayer.stateManager.getStateSnapshot();
    assert.equal(state.currentTrack, presentation);
    assert.equal(state.currentTrackIndex, 0);
    assert.equal(state.isPlaying, true);
    assert.deepEqual(requests, [{ full: true }]);
    const saved = manager.capturePlaybackSession(true);
    assert.equal(saved.state.position, 37);
    assert.equal(saved.state.currentOrdinal, 0);
    assert.deepEqual(saved.queue.map(row => row.track.path), ['/a.flac', '/a.flac', '/b.flac', '/c.flac']);
  });
});

test('a move across a catalog page keeps its occurrence, page, shuffle and source resolution', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    for (const shuffled of [false, true]) {
      const sourceCalls = [];
      const sequence = new CatalogSequence(catalogDescriptor({ itemCount: 1000, shuffleEnabled: shuffled, shuffleSeed: 19, sourceCalls }));
      const current = await sequence.getEntry(160);
      await manager.installCatalogSequence(sequence, { currentOrdinal: 160, currentTrack: current });
      await manager.refreshCatalogQueuePage(81);
      audioPlayer.stateManager.updateState({ currentTrackPosition: 12, isPaused: true, isStopped: false, shuffleMode: shuffled });
      const moved = audioPlayer.stateManager.getStateSnapshot().queueWindow.rows[79];
      const next = await sequence.getEntry(161);
      assert.equal(await manager.moveQueueEntry(160, 161, moved), true);
      const state = audioPlayer.stateManager.getStateSnapshot();
      assert.equal(state.queueWindow.startOrdinal, 82);
      assert.equal(state.currentTrackIndex, 161);
      assert.equal(state.currentTrack, current);
      assert.equal(state.isPaused, true);
      assert.equal(state.currentTrackPosition, 12);
      assert.equal(manager.catalogSequence.shuffleEnabled, shuffled);
      assert.equal(state.queueWindow.rows[78].entryInstanceId, next.entryInstanceId);
      assert.equal(state.queueWindow.rows[79].entryInstanceId, current.entryInstanceId);
      assert.equal(await manager.moveQueueEntry(161, 158, state.queueWindow.rows[79]), true);
      const reordered = manager.catalogSequence;
      assert.ok(reordered.segments.every(segment => segment.sequence instanceof CatalogSequence));
      const entry = await reordered.getEntry(158);
      assert.equal(entry.entryInstanceId, current.entryInstanceId);
      assert.equal((await reordered.resolveEntrySource(entry)).path, `/music/${current.trackUid}.flac`);
      assert.equal(sourceCalls.at(-1).ordinal, current.canonicalOrdinal);
      const last = sequence.itemCount - 1;
      assert.equal(await manager.moveQueueEntry(158, last, entry), true);
      const lastPage = audioPlayer.stateManager.getStateSnapshot().queueWindow;
      assert.equal(lastPage.startOrdinal + lastPage.rows.length - 1, last);
      assert.equal(lastPage.rows.at(-1).entryInstanceId, current.entryInstanceId);
      assert.equal(await manager.moveQueueEntry(last, 0, lastPage.rows.at(-1)), true);
      const firstPage = audioPlayer.stateManager.getStateSnapshot();
      assert.equal(firstPage.queueWindow.startOrdinal, 0);
      assert.equal(firstPage.queueWindow.rows[0].entryInstanceId, current.entryInstanceId);
      assert.equal(firstPage.currentTrackIndex, 0);
      assert.equal(firstPage.currentTrackPosition, 12);
      assert.ok(calls.every(([action]) => action !== 'loadTrack' && action !== 'play'));
    }
  });
});

test('unshuffled Library Play saves the first track measurement before starting playback', { timeout: 10000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const operationId = 'loudness-play';
    const firstEntry = { entryInstanceId: 'first-track', trackUid: 'loudness-start', title: 'First track' };
    const file = Object.assign(new Blob([new Uint8Array(8)]), { lastModified: 1 });
    const pending = { trackUid: firstEntry.trackUid, relativePath: 'first.flac', size: file.size, mtimeMs: file.lastModified };
    let measurement;
    const client = {
      async listPendingLoudness({ afterTrackUid }) {
        return measurement || afterTrackUid ? { tracks: [], totalCount: 0 } : { tracks: [pending], totalCount: 1 };
      },
      async saveTrackLoudness({ measurements: [saved] }) {
        measurement = saved;
        calls.push(['saveMeasurement', saved.trackUid]);
      },
      async getTrackLoudness() { return measurement; },
      async resolveSequenceEntrySource() { return { file }; },
      async readSequencePage() { return { items: [firstEntry] }; }
    };
    const uiManager = {
      audioPlayer,
      libraryManager: { client, async refreshLoudness() {} }
    };
    Object.assign(window, { uiManager, audioManager: { dspModuleInfo: { bytes: new Uint8Array() } } });
    audioPlayer.replayGain = { mode: 'track', analyzeBeforePlay: true };
    Object.assign(audioPlayer.contextManager, { audioPlayer, isMidiTrack: () => false, readPlaybackReplayGain: readReplayGain });
    const bridge = new CatalogPlaybackBridge({
      uiManager,
      sequenceClient: client,
      service: {
        async start() { return { kind: 'started', operationId, provisionalEntry: firstEntry }; },
        async status() {
          return { terminalKind: 'succeeded', result: { state: 'succeeded', result: {
            operationKind: 'play', destination: 'replace', sequenceId: 'measured-sequence',
            itemCount: 1, firstOrdinal: 0, firstEntry
          } } };
        },
        subscribeOperation() { return () => {}; }
      }
    });
    const { promise: analysisStarted, resolve: started } = Promise.withResolvers();
    class AnalysisWorker {
      postMessage() { started(this); }
      terminate() {}
    }
    try {
      await withGlobals({ Worker: AnalysisWorker }, async () => {
        await bridge.start({ operationKind: 'play' });
        const { promise: completed, resolve: complete } = Promise.withResolvers();
        bridge.subscribeOperation(operationId, event => { if (event.kind === 'terminal') complete(event.result); });
        const worker = await analysisStarted;
        t.mock.timers.tick(60_000);
        assert.equal((await bridge.status(operationId)).terminalKind, undefined);
        assert.equal(calls.some(([action]) => action === 'seamlessTransition'), false);
        worker.onmessage({ data: { status: 'measured', integrated: -21, truePeak: -2 } });
        assert.equal((await completed).state, 'succeeded');
        assert.deepEqual(calls.filter(([action]) => action === 'saveMeasurement' || action === 'seamlessTransition'), [
          ['saveMeasurement', firstEntry.trackUid], ['seamlessTransition', firstEntry.entryInstanceId, 0]
        ]);
        assert.equal(manager.catalogSequence.sequenceId, 'measured-sequence');
      });
    } finally {
      bridge.close();
    }
  });
});

test('Stop cancels loudness analysis during Library Play without showing a failure', { timeout: 10000 }, async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const operationId = 'cancel-analysis';
    const firstEntry = { entryInstanceId: 'first-track', trackUid: 'first-track' };
    const file = Object.assign(new Blob([new Uint8Array(8)]), { lastModified: 1 });
    const pending = { trackUid: firstEntry.trackUid, relativePath: 'first.flac', size: file.size, mtimeMs: file.lastModified };
    const client = {
      async listPendingLoudness() { return { tracks: [pending], totalCount: 1 }; },
      async resolveSequenceEntrySource() { return { file }; },
      async readSequencePage() { return { items: [firstEntry] }; }
    };
    const messages = [];
    const uiManager = {
      audioPlayer,
      libraryManager: { client, async refreshLoudness() {} },
      setError: key => messages.push(key)
    };
    Object.assign(window, { uiManager, audioManager: { dspModuleInfo: { bytes: new Uint8Array() } } });
    audioPlayer.replayGain = { mode: 'track', analyzeBeforePlay: true };
    Object.assign(audioPlayer.contextManager, { audioPlayer, isMidiTrack: () => false, readPlaybackReplayGain: readReplayGain });
    const bridge = new CatalogPlaybackBridge({
      uiManager,
      sequenceClient: client,
      service: {
        async start() { return { kind: 'started', operationId, provisionalEntry: firstEntry }; },
        async cancel(id) { calls.push(['cancel', id]); },
        subscribeOperation() { return () => {}; }
      }
    });
    const { promise: analysisStarted, resolve: started } = Promise.withResolvers();
    class AnalysisWorker {
      postMessage() { started(); }
      terminate() { calls.push(['terminateAnalysis']); }
    }
    try {
      await withGlobals({ Worker: AnalysisWorker }, async () => {
        await bridge.start({ operationKind: 'play' });
        const { promise: completed, resolve: complete } = Promise.withResolvers();
        bridge.subscribeOperation(operationId, event => { if (event.kind === 'terminal') complete(event.result); });
        await analysisStarted;
        await manager.stop();
        assert.deepEqual(await completed, { state: 'cancelled', code: 'playbackCancelled' });
        assert.deepEqual(messages, []);
        assert.deepEqual(calls.filter(([action]) => action !== 'resume'), [
          ['terminateAnalysis'], ['cancel', operationId]
        ]);
      });
    } finally {
      bridge.close();
    }
  });
});

test('a failed loudness check leaves an explicit selection in place and automatic playback advances', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const messages = [];
    const pending = { trackUid: 'track-1', relativePath: 'unavailable.flac' };
    window.uiManager = {
      libraryManager: {
        client: {
          async listPendingLoudness({ trackUid, afterTrackUid }) {
            return trackUid === pending.trackUid && !afterTrackUid
              ? { tracks: [pending], totalCount: 1 } : { tracks: [], totalCount: 0 };
          },
          async resolveSequenceEntrySource() { return null; }
        },
        async refreshLoudness() {}
      },
      setError: key => messages.push(key)
    };
    audioPlayer.replayGain = { mode: 'track', analyzeBeforePlay: true };
    Object.assign(audioPlayer.contextManager, { audioPlayer, isMidiTrack: () => false, readPlaybackReplayGain: readReplayGain });
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 3 }), { currentOrdinal: 0, autoPlay: false });
    audioPlayer.stateManager.updateState({ isPlaying: true, isStopped: false }, 'playing first track');
    calls.length = 0;
    assert.deepEqual(await manager.selectQueueOrdinal(1), { accepted: false, reason: 'loudness-failed' });
    assert.equal(audioPlayer.stateManager.state.currentTrack.libraryTrackId, 'track-0');
    assert.deepEqual(messages, ['player.loudness.failed']);
    const next = await manager.transportNext(false);
    assert.equal(next.accepted, true);
    assert.equal(next.skippedCount, 1);
    assert.equal(audioPlayer.stateManager.state.currentTrack.libraryTrackId, 'track-2');
    assert.deepEqual(calls.filter(([action]) => action === 'loadTrack' || action === 'transitionToNextTrack')
      .map(([, , ordinal]) => ordinal), [2]);
  });
});

test('catalog score titles preserve MIDI decoding through provisional, playlist, and next-track playback', async () => {
  const midi = Uint8Array.from([
    77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96,
    77, 84, 114, 107, 0, 0, 0, 12,
    0, 0x90, 60, 100, 96, 0x80, 60, 0, 0, 0xff, 0x2f, 0
  ]);
  const xml = new TextEncoder().encode('<score-partwise><part-list><score-part id="P1"/></part-list>' +
    '<part id="P1"><measure><attributes><divisions>1</divisions></attributes>' +
    '<note><pitch><step>C</step><octave>4</octave></pitch><duration>1</duration></note>' +
    '</measure></part></score-partwise>');
  for (const extension of ['mid', 'midi', 'kar', 'musicxml', 'xml', 'mxl']) {
    await withPlaybackHarness(async ({ audioPlayer, manager }) => {
      const bytes = ['mid', 'midi', 'kar'].includes(extension) ? midi : xml;
      const activations = [];
      const decoder = Object.assign(Object.create(AudioContextManager.prototype), {
        audioPlayer: { audioContext: {
          sampleRate: 48000,
          createBufferSource: () => ({ start() {} }),
          createBuffer: () => ({})
        } },
        resolveTrackProvider: track => track,
        createPlaybackSourceDescriptor: normalizePlaybackSourceDescriptor,
        loadTrackData: descriptor => descriptor.readBytes(),
        preparePlaybackSource() {},
        connectPrivatePipelineSource: () => true
      });
      const activate = async (track, ordinal) => {
        assert.equal(track.name, 'Catalog title', extension);
        assert.equal(decoder.isMidiTrack(track), true, extension);
        const prepared = await decoder.prepareTrackTransitionRequest(track, ordinal, () => false);
        const candidate = await decoder.prepareTransitionCandidate(prepared, 1, () => false);
        assert.equal(candidate.mode, 'midi', extension);
        assert.ok(candidate.timeline.events.some(event => event.status === 0x90 && event.data1 === 60));
        activations.push(ordinal);
        return true;
      };
      Object.assign(audioPlayer.contextManager, {
        loadTrack: activate,
        seamlessTransition: activate,
        transitionToNextTrack: activate,
        resolveTrackProvider: decoder.resolveTrackProvider,
        createPlaybackRequestSnapshot: (track, ordinal) => decoder.createPlaybackRequestSnapshot(track, ordinal)
      });
      const source = () => ({ kind: 'electron-file', path: `D:\\Music\\piece.${extension}`,
        byteLength: bytes.byteLength, readBytes: async () => bytes.slice().buffer });
      const entry = { entryInstanceId: 'score-first', trackUid: 'score-0', title: 'Catalog title', fileName: `piece.${extension}` };
      assert.equal((await manager.installBulkPlayProvisional({ receipt: {
        operationId: `score-${extension}`, provisionalEntry: entry
      }, service: {}, resolveSource: source })).accepted, true);
      assert.equal((await manager.loadCatalogSequence({
        sequenceId: `score-playlist-${extension}`, itemCount: 2,
        readPage: async () => ({ rows: [entry, { ...entry, entryInstanceId: 'score-next', trackUid: 'score-1' }] }),
        resolveSource: source
      }, { currentOrdinal: 0, autoPlay: true })).accepted, true);
      audioPlayer.stateManager.updateState({ isPlaying: true, isPaused: false, isStopped: false }, 'playing score');
      const plan = await manager.preparePlannedAutomaticMove();
      assert.equal(plan.preparedRequest.decisionRecord.committedMode, 'midi');
      assert.equal((await manager.transportNext(true)).accepted, true);
      assert.deepEqual(activations, [0, 0, 1]);
    });
  }
});

test('score recognition uses source names before display titles and retains direct-open names', async () => {
  const decoder = Object.create(AudioContextManager.prototype);
  for (const extension of ['mid', 'midi', 'kar', 'musicxml', 'xml', 'mxl']) {
    assert.equal(decoder.isMidiTrack({ name: `Title.${extension}`, path: '/music/actual.flac' }), false);
    assert.equal(decoder.isMidiTrack({ name: 'Catalog title', fileName: `actual.${extension}` }), true);
    assert.equal(decoder.isMidiTrack({ name: 'Catalog title', file: { name: `actual.${extension}` } }), true);
    assert.equal(decoder.isMidiTrack({ name: `actual.${extension}` }), true);
    assert.equal(decoder.isMidiTrack({ path: `/music/actual.${extension}` }), true);
    assert.equal(decoder.isMidiTrack(`actual.${extension}`), true);
    await assert.rejects(decoder.prepareMidiTrack({ name: 'Catalog title', path: `/music/actual.${extension}` },
      { byteLength: 33 * 1024 * 1024 }, () => false), {
      code: ['mid', 'midi', 'kar'].includes(extension) ? 'midi-too-large' : 'musicxml-too-large'
    });
  }
});

test('million-item catalog playback pages metadata and resolves only the selected source', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const descriptor = catalogDescriptor();
    await manager.loadCatalogSequence(descriptor, { currentOrdinal: 0, autoPlay: false });
    assert.equal(Array.isArray(manager.playlist), false);
    assert.equal(manager.playlist.length, 1_000_000);
    assert.equal(descriptor.sourceCalls.length, 1);
    assert.equal(calls.filter(call => call[0] === 'loadTrack').length, 1);
    assert.equal(calls.filter(call => call[0] === 'play').length, 0);
    assert.equal(audioPlayer.stateManager.state.playlist.length, 0);

    const result = await manager.transportNext(true);
    assert.equal(result.accepted, true);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 1);
    assert.deepEqual(audioPlayer.stateManager.state.currentTrack.meta, {
      title: 'Track 1',
      artist: 'Catalog Artist',
      album: ''
    });
    assert.equal(descriptor.sourceCalls.length, 2);
    assert.equal(audioPlayer.stateManager.state.currentTrack.entryInstanceId, 'catalog-sequence:1');
    assert.ok(manager.catalogSequence.getCacheStats().cachedPageCount <= 5);
  });
});

test('catalog page eviction does not invalidate a prepared automatic move', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 10 }), { currentOrdinal: 0, autoPlay: false });
    audioPlayer.stateManager.updateState({ isPlaying: true, isPaused: false, isStopped: false }, 'playing catalog');
    const plan = await manager.preparePlannedAutomaticMove();
    assert.equal(plan.nextOrdinal, 1);
    manager.catalogSequence.clear();
    assert.equal(manager.catalogSequence.getCacheStats().cachedPageCount, 0);
    assert.equal(manager.isPlannedAutomaticMoveCurrent(plan), true);
  });
});

test('opened files without catalog tags leave the title empty for embedded tag reading', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    const loadedTracks = [];
    audioPlayer.contextManager.loadTrack = async track => {
      loadedTracks.push(track);
      return true;
    };
    manager.loadFiles(['/music/first.flac', '/music/tagged.flac']);

    const result = await manager.selectQueueOrdinal(1, { play: false });
    assert.equal(result.accepted, true);
    const track = loadedTracks.at(-1);
    assert.equal(track.name, 'tagged.flac');
    assert.equal(track.path, '/music/tagged.flac');
    assert.deepEqual(track.meta, { title: '', artist: '', album: '' });
  });
});

test('catalog playback resolves track indices without scanning the lazy playlist facade', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    const ordinal = 731_245;
    await manager.loadCatalogSequence(catalogDescriptor(), {
      currentOrdinal: ordinal,
      autoPlay: true
    });
    const track = audioPlayer.stateManager.state.currentTrack;

    assert.equal(manager.getTrackIndex(track, true), ordinal);
    assert.equal(manager.getTrackIndex({ ...track }, true), -1);
    assert.equal(manager.getTrackIndex({ ...track }), ordinal);
  });
});

test('catalog CUE selection preserves the currently displayed queue page', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence(catalogDescriptor(), {
      currentOrdinal: 0,
      autoPlay: false
    });
    await manager.refreshCatalogQueuePage(160);
    const refreshes = [];
    manager.refreshCatalogQueueWindow = ordinal => {
      refreshes.push(ordinal);
    };

    const result = await manager.selectSequenceOrdinal(239, {
      play: true,
      preserveQueueWindow: true
    });

    assert.equal(result.accepted, true);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 239);
    assert.equal(audioPlayer.stateManager.state.queueWindow.startOrdinal, 160);
    assert.deepEqual(refreshes, []);
  });
});

test('catalog playback reports skipped tracks and stops when none can play', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    globalThis.window.uiManager = {
      showTransientMessage(...args) {
        calls.push(['transientMessage', ...args]);
      }
    };
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 4 }), {
      currentOrdinal: 0,
      autoPlay: false
    });
    audioPlayer.contextManager.loadTrack = async (track, ordinal) => {
      calls.push(['loadTrackFailed', track.entryInstanceId, ordinal]);
      return false;
    };

    const result = await manager.transportNext(true);

    assert.deepEqual(result, { accepted: false, reason: 'no-playable-track', skippedCount: 3 });
    assert.deepEqual(calls.filter(call => call[0] === 'loadTrackFailed'), [
      ['loadTrackFailed', 'catalog-sequence:1', 1],
      ['loadTrackFailed', 'catalog-sequence:2', 2],
      ['loadTrackFailed', 'catalog-sequence:3', 3]
    ]);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 0);
    assert.equal(audioPlayer.stateManager.state.isStopped, true);
    assert.deepEqual(calls.find(call => call[0] === 'transientMessage'), [
      'transientMessage',
      'status.libraryTracksSkippedOffline',
      false,
      { count: 3 }
    ]);
  });
});

test('catalog selection skips an unavailable source once and loads the next playable occurrence', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const sourceCalls = [];
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 3 }),
      async resolveSource(request) {
        sourceCalls.push(request.trackUid);
        if (request.trackUid === 'track-0') throw Object.assign(new Error('offline'), { code: 'sourceUnavailable' });
        return { path: `/music/${request.trackUid}.flac` };
      }
    }, { currentOrdinal: 0, autoPlay: true });

    assert.deepEqual(sourceCalls, ['track-0', 'track-1']);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 1);
    assert.deepEqual(calls.filter(call => call[0] === 'loadTrack').map(call => call[2]), [1]);
    assert.equal(calls.filter(call => call[0] === 'play').length, 1);
  });
});

test('explicit catalog queue selection never treats another occurrence as the clicked track', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const sourceCalls = [];
    globalThis.window.uiManager = {
      setError(...args) {
        calls.push(['setError', ...args]);
      },
      showTransientMessage(...args) {
        calls.push(['transientMessage', ...args]);
      }
    };
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 3 }),
      async resolveSource(request) {
        sourceCalls.push(request.trackUid);
        if (request.trackUid === 'track-1') throw new Error('offline');
        return { path: `/music/${request.trackUid}.flac` };
      }
    }, { currentOrdinal: 0, autoPlay: false });
    sourceCalls.length = 0;

    const result = await manager.selectQueueOrdinal(1);

    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'source-unavailable');
    assert.deepEqual(sourceCalls, ['track-1']);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 0);
    assert.equal(calls.some(call => call[0] === 'play'), false);
    assert.equal(calls.some(call => call[0] === 'transientMessage'), false);
    assert.deepEqual(calls.find(call => call[0] === 'setError'), [
      'setError',
      'error.playbackCommandFailed',
      true
    ]);
  });
});

test('stopped catalog queue selection waits for playback readiness and starts only the clicked CUE entry', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const sourceCalls = [];
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 3 }),
      async resolveSource(request) {
        sourceCalls.push(request.trackUid);
        return { path: '/music/album.flac', startFrame: Number(request.trackUid.slice(6)) * 1000 };
      }
    }, { currentOrdinal: 0, autoPlay: false });
    sourceCalls.length = 0;
    calls.length = 0;
    let releasePlayback;
    audioPlayer.resumeAudioContextInGesture = () => new Promise(resolve => {
      releasePlayback = resolve;
    });

    const selected = manager.selectQueueOrdinal(2);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(sourceCalls, []);
    assert.equal(calls.some(call => call[0] === 'loadTrack'), false);

    releasePlayback(true);
    const result = await selected;

    assert.equal(result.accepted, true);
    assert.deepEqual(sourceCalls, ['track-2']);
    assert.deepEqual(calls.filter(call => call[0] === 'loadTrack'), [
      ['loadTrack', 'catalog-sequence:2', 2]
    ]);
    assert.equal(calls.filter(call => call[0] === 'play').length, 1);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 2);
  });
});

test('catalog track-ended handling re-resolves Repeat ONE and resets Repeat OFF in the session', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const sourceCalls = [];
    await manager.loadCatalogSequence(catalogDescriptor({
      itemCount: 2,
      sourceCalls
    }), { currentOrdinal: 1, autoPlay: false });
    sourceCalls.length = 0;
    calls.length = 0;
    audioPlayer.stateManager.updateState({ repeatMode: 'ONE' }, 'repeat one');

    const repeated = await manager.transportNext(false, { reason: 'ended' });

    assert.equal(repeated.accepted, true);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 1);
    assert.deepEqual(sourceCalls.map(request => request.trackUid), ['track-1']);
    assert.deepEqual(calls.filter(call => call[0] === 'loadTrack').map(call => call[2]), [1]);
    assert.equal(calls.filter(call => call[0] === 'play').length, 1);

    audioPlayer.stateManager.updateState({ repeatMode: 'OFF' }, 'repeat off');
    audioPlayer.contextManager.stop = async () => {
      calls.push(['stop']);
    };
    sourceCalls.length = 0;
    calls.length = 0;

    const ended = await manager.transportNext(false, { reason: 'ended' });

    assert.equal(ended.accepted, true);
    assert.equal(ended.stoppedAtEnd, true);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 0);
    assert.deepEqual(sourceCalls.map(request => request.trackUid), ['track-0']);
    assert.deepEqual(calls.filter(call => ['loadTrack', 'stop'].includes(call[0])), [
      ['loadTrack', 'catalog-sequence:0', 0],
      ['stop']
    ]);
  });
});

test('manual catalog Next and Previous move through the queue during Repeat ONE', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 3 }), {
      currentOrdinal: 1,
      autoPlay: false
    });
    audioPlayer.stateManager.updateState({ repeatMode: 'ONE' }, 'repeat one');

    assert.equal((await manager.transportNext(true)).accepted, true);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 2);

    assert.equal((await manager.transportPrevious(true)).accepted, true);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 1);
    assert.equal(audioPlayer.stateManager.state.repeatMode, 'ONE');
  });
});

test('premature catalog load recovery ignores Repeat ONE and reuses candidate skip-or-stop', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    globalThis.window.uiManager = {
      showTransientMessage(...args) {
        calls.push(['transientMessage', ...args]);
      }
    };
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 3 }), {
      currentOrdinal: 0,
      autoPlay: false
    });
    audioPlayer.stateManager.updateState({ repeatMode: 'ONE' }, 'repeat one');
    audioPlayer.contextManager.loadTrack = async (track, ordinal) => {
      calls.push(['recoveryLoadTrack', track.entryInstanceId, ordinal]);
      return ordinal !== 1;
    };

    const error = Object.assign(new Error('source ended early'), { code: 'mediaLoadFailed' });
    const result = await manager.recoverCatalogTrackLoadFailure(error, 0);

    assert.equal(result.accepted, true);
    assert.equal(result.skippedCount, 1);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 2);
    assert.deepEqual(calls.filter(call => call[0] === 'recoveryLoadTrack'), [
      ['recoveryLoadTrack', 'catalog-sequence:1', 1],
      ['recoveryLoadTrack', 'catalog-sequence:2', 2]
    ]);
    assert.deepEqual(
      calls.filter(call => call[0] === 'transientMessage').map(call => call[4]?.count ?? call[3]?.count),
      [1, 1]
    );
  });
});

test('a failed prepared catalog next is loaded again instead of stopping silently', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    globalThis.window.uiManager = {
      showTransientMessage(...args) {
        calls.push(['transientMessage', ...args]);
      }
    };
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 3 }), {
      currentOrdinal: 0,
      autoPlay: false
    });
    audioPlayer.contextManager.loadTrack = async (track, ordinal) => {
      calls.push(['recoveryLoadTrack', track.entryInstanceId, ordinal]);
      return true;
    };

    const result = await manager.recoverCatalogTrackLoadFailure(new Error('transition failed'), 1);

    assert.equal(result.accepted, true);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 1);
    assert.deepEqual(calls.filter(call => call[0] === 'recoveryLoadTrack'), [
      ['recoveryLoadTrack', 'catalog-sequence:1', 1]
    ]);
    assert.equal(calls.some(call => call[0] === 'transientMessage'), false);
  });
});

test('a premature CUE end stops at the last catalog track with Repeat ALL enabled', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const descriptor = catalogDescriptor({ itemCount: 2 });
    const resolveSource = descriptor.resolveSource;
    descriptor.resolveSource = async request => ({
      ...await resolveSource(request),
      ...(request.trackUid === 'track-1' && { startFrame: 0, endFrame: 750, durationSec: 10 })
    });
    await manager.loadCatalogSequence(descriptor, { currentOrdinal: 1, autoPlay: false });
    const { stateManager } = audioPlayer;
    stateManager.updateState({ repeatMode: 'ALL' }, 'repeat all');

    // Manual movement still wraps in both directions.
    assert.equal((await manager.transportNext(true)).accepted, true);
    assert.equal(stateManager.state.currentTrackIndex, 0);
    assert.equal((await manager.transportPrevious(true)).accepted, true);
    assert.equal(stateManager.state.currentTrackIndex, 1);

    const context = Object.assign(new AudioContextManager(audioPlayer, {}), audioPlayer.contextManager);
    audioPlayer.contextManager = context;
    const listeners = new Map();
    audioPlayer.audioElement = {
      currentTime: 6,
      addEventListener(type, listener) { listeners.set(type, listener); }
    };
    context.activeRegion = {
      region: getPlaybackRegion(stateManager.state.currentTrack),
      sourceGeneration: context.activeSourceGeneration,
      boundaryCommitted: false
    };
    context.stop = () => calls.push(['stop']);
    context.setupEventHandlers();
    const region = context.activeRegion;
    stateManager.updateState({
      playbackMode: 'audioElement', isPlaying: true, isStopped: false, isPaused: false
    }, 'playing the CUE entry');
    calls.length = 0;
    descriptor.sourceCalls.length = 0;

    listeners.get('ended')({ target: audioPlayer.audioElement });
    assert.ok(region.endedRecoveryPromise);
    const result = await region.endedRecoveryPromise;

    assert.equal(result.stoppedAtEnd, true);
    assert.equal(stateManager.state.currentTrackIndex, 0);
    assert.equal(stateManager.state.repeatMode, 'ALL');
    assert.deepEqual(descriptor.sourceCalls.map(request => request.trackUid), ['track-0']);
    assert.deepEqual(calls.filter(call =>
      ['loadTrack', 'stop', 'play', 'transitionToNextTrack'].includes(call[0])), [
      ['loadTrack', 'catalog-sequence:0', 0],
      ['stop']
    ]);
  });
});

test('catalog onTrackEnded identifies the command as an ended transition', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    manager.catalogSequence = {};
    audioPlayer.stateManager.updateState({
      isPlaying: true,
      isPaused: false,
      isStopped: false
    }, 'playing');
    const calls = [];
    manager.transportNext = async (...args) => {
      calls.push(args);
      return { accepted: true };
    };

    manager.onTrackEnded();
    await Promise.resolve();

    assert.deepEqual(calls, [[false, { reason: 'ended' }]]);
  });
});

test('an offline provisional first occurrence fails without starting a later track', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const sourceCalls = [];
    const receipt = {
      operationId: 'offline-first',
      provisionalEntry: {
        entryInstanceId: 'offline-entry',
        trackUid: 'track-0',
        title: 'Offline'
      }
    };
    await assert.rejects(manager.installBulkPlayProvisional({
      receipt,
      service: {},
      async resolveSource(entry) {
        sourceCalls.push(`provisional:${entry.trackUid}`);
        throw Object.assign(new Error('offline'), { code: 'sourceUnavailable' });
      }
    }), error => error.code === 'sourceUnavailable');
    assert.equal(calls.some(call => call[0] === 'seamlessTransition'), false);

    const sequence = new CatalogSequence({
      ...catalogDescriptor({
        sequenceId: 'published-after-offline',
        itemCount: 3,
        firstEntryInstanceId: 'offline-entry',
        provisionalOrdinal: 0
      }),
      async resolveSource(request) {
        sourceCalls.push(`published:${request.trackUid}`);
        if (request.trackUid === 'track-0') {
          throw Object.assign(new Error('offline'), { code: 'sourceUnavailable' });
        }
        return { path: `/music/${request.trackUid}.flac` };
      }
    });
    const published = await manager.commitCatalogDestination({
      operationId: 'offline-first',
      operationKind: 'play',
      sequence,
      currentOrdinal: 0
    });

    assert.deepEqual(published, { accepted: false, reason: 'playbackStartFailed' });
    assert.deepEqual(sourceCalls, ['provisional:track-0']);
    assert.equal(audioPlayer.stateManager.state.currentTrack, null);
    assert.equal(calls.some(call => call[0] === 'loadTrack'), false);
    assert.equal(manager.canUndoSessionTransport(), false);
    assert.equal(await manager.finishBulkPlayTerminal('offline-first'), true);
    assert.equal(manager.activeBulkPlay.phase, 'terminal');
  });
});

test('Web catalog CUE provisional handoff retains metadata needed for Player artwork lookup', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const receipt = {
      operationId: 'web-cue-artwork',
      provisionalEntry: {
        entryInstanceId: 'web-cue-entry',
        trackUid: 'web-cue-track',
        title: 'CUE Track',
        artist: 'Track Artist',
        albumArtist: 'Album Artist',
        album: 'CUE Album',
        artworkId: 'cue-artwork'
      }
    };

    const result = await manager.installBulkPlayProvisional({
      receipt,
      service: {},
      async resolveSource() {
        return {
          path: '/music/cue-album.flac',
          startFrame: 44_100,
          endFrame: 88_200,
          durationSec: 1
        };
      }
    });

    assert.equal(result.accepted, true);
    assert.deepEqual(audioPlayer.stateManager.state.currentTrack.meta, {
      title: 'CUE Track',
      artist: 'Track Artist',
      album: 'CUE Album'
    });
    assert.equal(audioPlayer.stateManager.state.currentTrack.libraryTrackId, 'web-cue-track');
    assert.equal(audioPlayer.stateManager.state.currentTrack.startFrame, 44_100);
    assert.deepEqual(calls.find(call => call[0] === 'seamlessTransition'), [
      'seamlessTransition', 'web-cue-entry', 0
    ]);
  });
});

test('Electron catalog source stays a direct path without a renderer byte provider', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 1 }),
      async resolveSource() {
        return {
          kind: 'electron-file',
          path: 'D:\\Music\\large.flac',
          trackUid: 'track-0',
          folderId: 'folder-1',
          lifecycleVersion: 12,
          fileName: 'large.flac',
          provider: () => { throw new Error('renderer byte provider must not be used'); }
        };
      }
    }, { currentOrdinal: 0, autoPlay: false });

    const track = audioPlayer.stateManager.state.currentTrack;
    assert.equal(track.path, 'D:\\Music\\large.flac');
    assert.equal(Object.hasOwn(track, 'mediaUrl'), false);
    assert.equal(track.sourceKind, 'electron-file');
    assert.equal(track.folderId, 'folder-1');
    assert.equal(track.sourceLifecycleVersion, 12);
    assert.equal('provider' in track, false);
  });
});

test('Stop aborts pending catalog source resolution and prevents late playback', async () => {
  await withPlaybackHarness(async ({ calls, manager }) => {
    let resolveSource;
    let sourceSignal;
    const loading = manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 1 }),
      async resolveSource(request) {
        sourceSignal = request.signal;
        return new Promise(resolve => {
          resolveSource = resolve;
        });
      }
    }, { currentOrdinal: 0, autoPlay: true });
    for (let turn = 0; turn < 10; turn += 1) {
      if (resolveSource) break;
      await Promise.resolve();
    }

    assert.equal(typeof resolveSource, 'function');
    assert.equal(sourceSignal.aborted, false);
    await manager.stop();
    assert.equal(sourceSignal.aborted, true);

    resolveSource({ path: '/music/late.flac' });
    assert.deepEqual(await loading, { accepted: false, reason: 'stale', generation: 2 });
    assert.equal(calls.some(call => call[0] === 'loadTrack'), false);
    assert.equal(calls.some(call => call[0] === 'play'), false);
  });
});

test('paused Web catalog buffer resumes at its position without source resolution or loading', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const descriptor = catalogDescriptor({ itemCount: 1 });
    await manager.loadCatalogSequence(descriptor, { currentOrdinal: 0, autoPlay: false });
    const currentTrack = audioPlayer.stateManager.state.currentTrack;
    audioPlayer.contextManager.hasCurrentBuffer = () => true;
    audioPlayer.contextManager.play = async (forcePlay, userInitiated, isCurrent) => {
      assert.equal(isCurrent(), true);
      calls.push(['play', forcePlay, userInitiated]);
      return true;
    };
    audioPlayer.stateManager.updateState({
      playbackMode: 'bufferSource',
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentTrackPosition: 37
    }, 'paused Web catalog track');
    descriptor.sourceCalls.length = 0;
    calls.length = 0;

    assert.equal(await manager.play(), true);

    assert.deepEqual(descriptor.sourceCalls, []);
    assert.deepEqual(calls, [['play', false, true]]);
    assert.equal(audioPlayer.stateManager.state.currentTrack, currentTrack);
    assert.equal(audioPlayer.stateManager.state.currentTrackPosition, 37);
  });
});

test('first Play after seeking a loaded catalog track checks loudness at the selected position', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const descriptor = catalogDescriptor({ itemCount: 1 });
    let unsupported = true;
    window.uiManager = { libraryManager: { client: {
      async listPendingLoudness() { return { totalCount: 0 }; },
      async getTrackLoudness() { return { status: unsupported ? 'unsupported' : 'measured' }; }
    } } };
    audioPlayer.replayGain = { mode: 'track', analyzeBeforePlay: true };
    Object.assign(audioPlayer.contextManager, {
      audioPlayer, hasCurrentBuffer: () => true, isMidiTrack: () => false, readPlaybackReplayGain: () => null
    });
    await manager.loadCatalogSequence(descriptor, { autoPlay: false });
    audioPlayer.contextManager.hasActiveGraphRebuildRequest = () => true;
    assert.equal(await manager.play(), false, 'a graph rebuild must not queue Play for an unmeasured track');
    audioPlayer.contextManager.hasActiveGraphRebuildRequest = () => false;
    audioPlayer.stateManager.updateState({ playbackMode: 'bufferSource', isPaused: true,
      isPlaying: false, isStopped: false, currentTrackPosition: 37 }, 'seek before first Play');
    assert.equal(await manager.play(), false);
    assert.equal(calls.some(([action]) => action === 'play'), false);
    unsupported = false;
    assert.equal(await manager.play(), true);
    assert.equal(audioPlayer.stateManager.state.currentTrackPosition, 37);
    assert.equal(descriptor.sourceCalls.length, 1);
  });
});

test('enabling pre-play analysis invalidates and refreshes a prepared transition immediately', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 2 }), { autoPlay: false });
    audioPlayer.stateManager.updateState({ isPlaying: true, isStopped: false }, 'playing catalog');
    const plan = await manager.preparePlannedAutomaticMove();
    assert.equal(manager.isPlannedAutomaticMoveCurrent(plan), true);
    let refreshed = 0;
    audioPlayer.contextManager.refreshActiveRegionTransportPlan = () => { refreshed++; };
    audioPlayer.contextManager.applyReplayGainPreference = () => {};
    const target = Promise.withResolvers();
    audioPlayer.refreshReplayGainTarget = () => target.promise;
    const applying = AudioPlayer.prototype.applyReplayGainPreference.call(audioPlayer, {
      mode: 'track', source: 'library', analyzeBeforePlay: true
    });
    assert.equal(refreshed, 1);
    assert.equal(manager.commitPlannedAutomaticMove(plan), false);
    target.resolve();
    await applying;
    await AudioPlayer.prototype.applyReplayGainPreference.call(audioPlayer, { ...audioPlayer.replayGain, preampDb: 2 });
    assert.equal(refreshed, 1);
  });
});

test('paused Electron catalog media resumes at its position without source resolution or loading', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    let resolveCalls = 0;
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 1 }),
      async resolveSource() {
        resolveCalls += 1;
        return {
          kind: 'electron-file',
          path: 'D:\\Music\\large.flac',
          folderId: 'folder-1',
          lifecycleVersion: 12
        };
      }
    }, { currentOrdinal: 0, autoPlay: false });
    const currentTrack = audioPlayer.stateManager.state.currentTrack;
    const mediaSource = audioPlayer.contextManager.getDirectElectronMediaSource(currentTrack);
    Object.assign(audioPlayer.audioElement, {
      src: mediaSource,
      currentSrc: mediaSource,
      currentTime: 51,
      error: null,
      ended: false
    });
    audioPlayer.contextManager.play = async (forcePlay, userInitiated, isCurrent) => {
      assert.equal(isCurrent(), true);
      calls.push(['play', forcePlay, userInitiated]);
      return true;
    };
    audioPlayer.stateManager.updateState({
      playbackMode: 'audioElement',
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentTrackPosition: 51
    }, 'paused Electron catalog track');
    resolveCalls = 0;
    calls.length = 0;

    assert.equal(await manager.play(), true);

    assert.equal(resolveCalls, 0);
    assert.deepEqual(calls, [['play', false, true]]);
    assert.equal(audioPlayer.stateManager.state.currentTrack, currentTrack);
    assert.equal(audioPlayer.stateManager.state.currentTrackPosition, 51);
    assert.equal(audioPlayer.audioElement.currentTime, 51);
  });
});

test('catalog Play restores a paused position only when reloading the same current entry', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const descriptor = catalogDescriptor({ itemCount: 1 });
    await manager.loadCatalogSequence(descriptor, { currentOrdinal: 0, autoPlay: false });
    audioPlayer.contextManager.hasCurrentBuffer = () => false;
    audioPlayer.contextManager.seek = async time => calls.push(['seek', time]);
    audioPlayer.stateManager.updateState({
      playbackMode: 'bufferSource',
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentTrackPosition: 37
    }, 'paused catalog track without source');

    for (const { state, hasCurrentBuffer, expectedSeek } of [
      { state: {}, hasCurrentBuffer: false, expectedSeek: [['seek', 37]] },
      { state: { isPaused: false, isStopped: true }, hasCurrentBuffer: true },
      {
        state: {
          isPaused: true,
          isStopped: false,
          playbackGeneration: manager.playbackGeneration - 1
        },
        hasCurrentBuffer: true
      }
    ]) {
      audioPlayer.stateManager.updateState(state, 'catalog resume fallback case');
      audioPlayer.contextManager.hasCurrentBuffer = () => hasCurrentBuffer;
      descriptor.sourceCalls.length = 0;
      calls.length = 0;

      assert.equal(await manager.play(), true);

      assert.equal(descriptor.sourceCalls.length, 1);
      assert.deepEqual(calls.filter(call => ['loadTrack', 'seek', 'play'].includes(call[0])), [
        ['loadTrack', audioPlayer.stateManager.state.currentTrack.entryInstanceId, 0],
        ...(expectedSeek ?? []),
        ['play']
      ]);
    }
  });
});

test('audio graph rebuild replaces the cached Electron source with a freshly authorized path', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    let resolveCalls = 0;
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 1 }),
      async resolveSource() {
        resolveCalls += 1;
        return resolveCalls === 1
          ? {
              kind: 'electron-file',
              path: 'D:\\Music\\Old.flac',
              folderId: 'folder-1',
              lifecycleVersion: 4
            }
          : {
              kind: 'electron-file',
              path: 'D:\\Music\\Fresh.flac',
              folderId: 'folder-1',
              lifecycleVersion: 4
            };
      }
    }, { currentOrdinal: 0, autoPlay: false });
    const oldTrack = audioPlayer.stateManager.state.currentTrack;

    const revalidated = await manager.prepareCatalogTrackForGraphRebuild(oldTrack, { play: false });

    assert.equal(revalidated.handled, false);
    assert.equal(revalidated.track.path, 'D:\\Music\\Fresh.flac');
    assert.equal(Object.hasOwn(revalidated.track, 'mediaUrl'), false);
    assert.equal(manager.getTrack(0), revalidated.track);
    assert.equal(resolveCalls, 2);
  });
});

test('late audio graph revalidation cannot replace a newer catalog track', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    let resolveRevalidation;
    let firstTrackResolutionCount = 0;
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 2 }),
      async resolveSource(request) {
        if (request.trackUid === 'track-1') return { path: 'D:\\Music\\New.flac' };
        firstTrackResolutionCount += 1;
        if (firstTrackResolutionCount === 1) {
          return {
            kind: 'electron-file',
            path: 'D:\\Music\\Old.flac',
            folderId: 'folder-1',
            lifecycleVersion: 4
          };
        }
        return new Promise(resolve => {
          resolveRevalidation = resolve;
        });
      }
    }, { currentOrdinal: 0, autoPlay: false });
    const oldTrack = audioPlayer.stateManager.state.currentTrack;
    const revalidation = manager.prepareCatalogTrackForGraphRebuild(oldTrack, { play: false });
    for (let turn = 0; turn < 10; turn += 1) {
      if (resolveRevalidation) break;
      await Promise.resolve();
    }

    assert.equal((await manager.selectSequenceOrdinal(1, { play: false })).accepted, true);
    resolveRevalidation({
      kind: 'electron-file',
      path: 'D:\\Music\\Late.flac',
      folderId: 'folder-1',
      lifecycleVersion: 4
    });

    assert.deepEqual(await revalidation, { handled: true, reason: 'stale' });
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 1);
    assert.equal(audioPlayer.stateManager.state.currentTrack.path, 'D:\\Music\\New.flac');
    assert.equal(manager.getTrack(0), null);
    assert.equal(manager.getTrack(1), audioPlayer.stateManager.state.currentTrack);
  });
});

test('catalog graph revalidation follows the same entry after shuffle retargets its ordinal', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    let gateGraphResolution = false;
    let releaseGraphResolution;
    let markGraphResolutionStarted;
    const graphResolutionStarted = new Promise(resolve => { markGraphResolutionStarted = resolve; });
    const descriptor = catalogDescriptor({
      itemCount: 5,
      shuffleSeed: 41
    });
    descriptor.resolveSource = async request => {
      if (gateGraphResolution && request.trackUid === 'track-1') {
        markGraphResolutionStarted();
        await new Promise(resolve => { releaseGraphResolution = resolve; });
      }
      return { kind: 'electron-file', path: `/music/${request.trackUid}.flac` };
    };
    await manager.loadCatalogSequence(descriptor, { currentOrdinal: 1, autoPlay: false });
    const currentTrack = audioPlayer.stateManager.state.currentTrack;
    gateGraphResolution = true;

    const revalidation = manager.prepareCatalogTrackForGraphRebuild(currentTrack);
    await graphResolutionStarted;
    await manager.setCatalogShuffleMode(true, audioPlayer.stateManager.getStateSnapshot());
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 2);
    gateGraphResolution = false;
    releaseGraphResolution();
    const result = await revalidation;

    assert.equal(result.handled, false);
    assert.equal(result.ordinal, 2);
    assert.equal(result.track.entryInstanceId, currentTrack.entryInstanceId);
    assert.equal(manager.getTrack(2), result.track);
  });
});

test('graph source refresh never issues transport while explicit Select remains the only command', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    let failCurrentSource = false;
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 2 }),
      async resolveSource(request) {
        if (failCurrentSource && request.trackUid === 'track-0') throw new Error('offline');
        return { path: `/music/${request.trackUid}.flac`, kind: 'electron-file' };
      }
    }, { currentOrdinal: 0, autoPlay: false });
    const currentTrack = audioPlayer.stateManager.state.currentTrack;
    const commandGeneration = audioPlayer.stateManager.state.transportCommandGeneration;
    failCurrentSource = true;

    const refresh = await manager.prepareCatalogTrackForGraphRebuild(currentTrack);
    assert.equal(refresh.handled, true);
    assert.equal(refresh.committed, false);
    assert.equal(refresh.reason, 'source-unavailable');
    assert.equal(
      audioPlayer.stateManager.state.transportCommandGeneration,
      commandGeneration
    );
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 0);

    const selected = await manager.selectSequenceOrdinal(1, { play: false });
    assert.equal(selected.accepted, true);
    assert.equal(
      audioPlayer.stateManager.state.transportCommandGeneration,
      commandGeneration + 1
    );
  });
});

test('repeat-all shuffle advances its epoch within the active session', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence({
      ...catalogDescriptor({ itemCount: 4 }),
      shuffleEnabled: true,
      shuffleSeed: 41,
      shuffleEpoch: 0,
      shuffleTransportOffset: 0
    }, { currentOrdinal: 3, autoPlay: false });
    audioPlayer.stateManager.updateState({ repeatMode: 'ALL' }, 'test repeat mode');
    const result = await manager.transportNext(true);

    const descriptor = manager.catalogSequence.getDescriptor();
    assert.equal(result.accepted, true);
    assert.equal(descriptor.shuffleEpoch, 1);
    assert.equal(descriptor.shuffleTransportOffset, 0);
  });
});

test('context Play Next uses its service command and never advances transport', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    const calls = [];
    const service = {
      async start(request) {
        calls.push(request);
        return { operationId: 'insert-operation' };
      }
    };
    const selectionDescriptor = {
      mode: 'all',
      contextToken: 'context-1',
      exclusions: []
    };
    audioPlayer.stateManager.updatePlaylist(
      Array.from({ length: 8 }, (_, index) => ({ name: `Track ${index}` })),
      7
    );

    await manager.contextPlayNext(selectionDescriptor, {
      service
    });

    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 7);
    assert.equal(audioPlayer.stateManager.state.contextCommandGeneration, 1);
    assert.equal(audioPlayer.stateManager.state.transportCommandGeneration, 0);
    assert.equal(calls[0].operationKind, 'playNext');
    assert.deepEqual(calls[0], {
      operationKind: 'playNext',
      selectionDescriptor,
      target: null,
      options: {}
    });
  });
});

test('catalog shuffle updates the active session without a service command', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence(catalogDescriptor({ itemCount: 8 }), {
      currentOrdinal: 0,
      autoPlay: false
    });
    await manager.setCatalogShuffleMode(true);
    assert.equal(manager.catalogSequence.getDescriptor().shuffleEnabled, true);
  });
});

test('Play Next inserts after current while Queue appends in the active session', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    await manager.loadCatalogSequence(catalogDescriptor({
      sequenceId: 'original',
      itemCount: 6,
      prefix: 'original'
    }), { currentOrdinal: 0, autoPlay: false });
    await manager.selectSequenceOrdinal(2, { play: false });

    const insertedDescriptor = catalogDescriptor({ sequenceId: 'inserted', itemCount: 2, prefix: 'inserted' });
    const inserted = new CatalogSequence(insertedDescriptor);
    await manager.commitCatalogDestination({
      operationId: 'insert-operation',
      operationKind: 'playNext',
      sequence: inserted
    });
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, 2);
    assert.deepEqual(
      (await manager.catalogSequence.getWindow({ startOrdinal: 0, limit: 8 })).rows.map(row => row.trackUid),
      ['original-0', 'original-1', 'original-2', 'inserted-0', 'inserted-1', 'original-3', 'original-4', 'original-5']
    );

    const appended = new CatalogSequence(catalogDescriptor({
      sequenceId: 'appended',
      itemCount: 2,
      prefix: 'appended'
    }));
    await manager.commitCatalogDestination({
      operationId: 'append-operation',
      operationKind: 'queue',
      sequence: appended
    });
    assert.deepEqual(
      (await manager.catalogSequence.getWindow({ startOrdinal: 8, limit: 2 })).rows.map(row => row.trackUid),
      ['appended-0', 'appended-1']
    );
  });
});

test('empty-queue Play Next and Queue share one folder prompt per action', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    const prompts = [];
    const scopes = [];
    const permissionError = Object.assign(new Error('permission required'), {
      code: 'folderPermissionRequired',
      details: { folderId: 'folder-1', lifecycleVersion: 8 }
    });
    const unavailableSequence = operationKind => new CatalogSequence({
      ...catalogDescriptor({ sequenceId: `${operationKind}-sequence`, itemCount: 2 }),
      async resolveSource(request) {
        scopes.push(request.resolutionScope);
        if (claimFolderPermissionAttempt(request.resolutionScope, 'folder-1', 8)) {
          prompts.push(operationKind);
        }
        throw permissionError;
      }
    });

    await manager.commitCatalogDestination({
      operationId: 'play-next-operation',
      operationKind: 'playNext',
      sequence: unavailableSequence('playNext')
    });
    audioPlayer.audioElement.pause = () => {};
    manager.clear();
    await manager.commitCatalogDestination({
      operationId: 'queue-operation',
      operationKind: 'queue',
      sequence: unavailableSequence('queue')
    });

    assert.deepEqual(prompts, ['playNext', 'queue']);
    assert.equal(scopes[0], scopes[1]);
    assert.equal(scopes[2], scopes[3]);
    assert.notEqual(scopes[0], scopes[2]);
  });
});

test('cancelling an uncommitted bulk candidate preserves the old media position with the real StateManager', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    manager.loadFiles(['/music/previous.flac']);
    const previousTrack = audioPlayer.stateManager.state.currentTrack;
    audioPlayer.audioElement.currentTime = 37;
    audioPlayer.stateManager.updateState({
      currentTrackPosition: 37, isPlaying: true, isPaused: false, isStopped: false
    }, 'previous track playing');
    let releaseTransition;
    let transitionStarted;
    const started = new Promise(resolve => { transitionStarted = resolve; });
    audioPlayer.contextManager.seamlessTransition = async (track, ordinal) => {
      calls.push(['seamlessTransition', track.entryInstanceId, ordinal]);
      transitionStarted();
      await new Promise(resolve => { releaseTransition = resolve; });
      return true;
    };
    const controller = new AbortController();
    const pending = manager.installBulkPlayProvisional({
      receipt: {
        operationId: 'held-transition',
        provisionalEntry: { entryInstanceId: 'candidate', trackUid: 'candidate-track' }
      },
      signal: controller.signal,
      resolveSource: async () => ({ path: '/music/candidate.flac' })
    });
    const rejected = assert.rejects(pending, error => error.name === 'AbortError');
    await started;
    assert.equal(audioPlayer.stateManager.state.currentTrack.entryInstanceId, 'candidate');
    assert.equal(manager.activeBulkPlay.provisionalLoaded, false);
    controller.abort();
    await rejected;
    assert.equal(calls.filter(call => call[0] === 'seamlessTransition').length, 1);
    assert.equal(audioPlayer.stateManager.state.currentTrack, previousTrack);
    assert.equal(audioPlayer.stateManager.state.currentTrackPosition, 37);
    assert.equal(audioPlayer.audioElement.currentTime, 37);
    assert.equal(audioPlayer.stateManager.state.isPlaying, true);
    assert.equal(audioPlayer.stateManager.state.isPlaybackPending, false);
    releaseTransition();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(audioPlayer.stateManager.state.currentTrack, previousTrack);
    assert.equal(audioPlayer.audioElement.currentTime, 37);
  });
});

test('bulk Play restores its previous queue on cancel and publishes without position reset', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    const serviceCalls = [];
    let operationNumber = 0;
    const service = {
      async start() {
        operationNumber += 1;
        return {
          operationId: `bulk-${operationNumber}`,
          provisionalEntry: {
            entryInstanceId: 'clicked-instance',
            libraryTrackId: 'clicked-track',
            path: '/music/clicked.flac',
            name: 'Clicked'
          }
        };
      },
      async cancel(operationId) {
        serviceCalls.push(['cancel', operationId]);
        return { kind: 'cancelRequested', operationId };
      }
    };
    const selectionDescriptor = { mode: 'all', contextToken: 'context-1', exclusions: [] };
    audioPlayer.stateManager.updateState({ shuffleMode: true }, 'shuffle enabled');
    await manager.startBulkPlay({
      selectionDescriptor,
      service
    });
    assert.equal(manager.playlist.length, 1);
    assert.equal(manager.playlist[0].entryInstanceId, 'clicked-instance');
    assert.equal(calls.filter(call => call[0] === 'loadTrack').length, 0);
    assert.equal(calls.filter(call => call[0] === 'seamlessTransition').length, 1);

    assert.deepEqual(await manager.cancelBulkPlay('bulk-1'), {
      accepted: true,
      phase: 'cancelled'
    });
    assert.equal(manager.playlist.length, 0);
    assert.deepEqual(serviceCalls, []);
    assert.equal(await manager.finishBulkPlayTerminal('bulk-1'), false);
    assert.equal(manager.activeBulkPlay.phase, 'terminal');
    assert.equal(manager.playlist.length, 0);

    await manager.startBulkPlay({
      selectionDescriptor,
      service
    });
    let regionPlanRefreshes = 0;
    audioPlayer.contextManager.refreshActiveRegionTransportPlan = () => {
      regionPlanRefreshes += 1;
      return true;
    };
    audioPlayer.stateManager.updateState({ currentTrackPosition: 37 }, 'position');
    const currentOrdinal = 123;
    const publishedSequence = new CatalogSequence(catalogDescriptor({
      sequenceId: 'published-sequence',
      firstEntryInstanceId: 'clicked-instance',
      provisionalOrdinal: currentOrdinal
    }));
    await manager.commitCatalogDestination({
      operationId: 'bulk-2',
      operationKind: 'play',
      sequence: publishedSequence,
      currentOrdinal
    });
    assert.equal(audioPlayer.stateManager.state.currentTrackPosition, 37);
    assert.equal(audioPlayer.stateManager.state.currentTrackIndex, currentOrdinal);
    assert.equal(audioPlayer.stateManager.state.currentTrack.entryInstanceId, 'clicked-instance');
    assert.equal(regionPlanRefreshes, 1);
    assert.deepEqual(await manager.cancelBulkPlay('bulk-2'), {
      accepted: false,
      reason: 'tooLate'
    });
    assert.equal(await manager.finishBulkPlayTerminal('bulk-2', { succeeded: true }), true);
    assert.equal(manager.canUndoSessionTransport(), true);
    const originalUndo = manager.sessionTransportUndo;

    await manager.startBulkPlay({ selectionDescriptor, service });
    assert.equal(manager.sessionTransportUndo, originalUndo);
    assert.equal(await manager.finishBulkPlayTerminal('bulk-3'), true);
    assert.equal(manager.sessionTransportUndo, originalUndo);

    await manager.startBulkPlay({ selectionDescriptor, service });
    const replacementSequence = new CatalogSequence(catalogDescriptor({
      sequenceId: 'replacement-sequence',
      firstEntryInstanceId: 'clicked-instance',
      provisionalOrdinal: 0
    }));
    await manager.commitCatalogDestination({
      operationId: 'bulk-4',
      operationKind: 'play',
      sequence: replacementSequence,
      currentOrdinal: 0
    });
    assert.notEqual(manager.sessionTransportUndo, originalUndo);
    assert.equal(manager.sessionTransportUndo.sequence, publishedSequence);

    assert.deepEqual(await manager.undoSessionTransport(), { kind: 'published' });
    assert.equal(manager.canUndoSessionTransport(), false);
    assert.equal(manager.catalogSequence, publishedSequence);
  });
});

test('Android bulk Play cancellation and Undo restore the service checkpoint', async () => {
  await withPlaybackHarness(async ({ audioPlayer, calls, manager }) => {
    Object.assign(audioPlayer.contextManager, {
      nativeQueueOwned: true,
      async seamlessTransition(_track, _ordinal, _play, options) {
        calls.push(['provisional', options.bulkPlayId]);
        return true;
      },
      async replaceNativeQueue({ bulkPlayId, preservePlayback, play }) {
        calls.push(['publish', bulkPlayId, preservePlayback, play]);
        return { accepted: true };
      },
      async restoreNativeQueue(operationId) { calls.push(['restore', operationId]); return true; }
    });
    const provisionalEntry = { entryInstanceId: 'selected', trackUid: 'selected', name: 'Selected' };
    const install = (operationId, provisionalUnavailable = false) => manager.installBulkPlayProvisional({
      receipt: { operationId, provisionalEntry }, provisionalUnavailable,
      resolveSource: async () => ({ uri: 'content://music/selected' })
    });
    assert.equal((await install('cancel')).accepted, true);
    assert.equal((await manager.cancelBulkPlay('cancel')).accepted, true);

    for (const [operationId, missing] of [['publish', false], ['missing-first-document', true]]) {
      assert.equal((await install(operationId, missing)).accepted, true);
      const sequence = new CatalogSequence(catalogDescriptor({ itemCount: 4, firstEntryInstanceId: 'selected' }));
      assert.equal((await manager.publishBulkPlaySequence({ operationId, sequence })).accepted, true);
      await manager.finishBulkPlayTerminal(operationId, { succeeded: true });
      assert.deepEqual(await manager.undoSessionTransport(), { kind: 'published' });
    }
    assert.deepEqual(calls, [
      ['provisional', 'cancel'], ['restore', 'cancel'],
      ['provisional', 'publish'], ['publish', 'publish', true, false], ['restore', 'publish'],
      ['publish', 'missing-first-document', false, true], ['restore', 'missing-first-document']
    ]);
  });
});

test('manual queue replacement and clear invalidate Library Play undo while append preserves it', async () => {
  await withPlaybackHarness(async ({ audioPlayer, manager }) => {
    const undo = { kind: 'catalog' };
    manager.sessionTransportUndo = undo;

    manager.loadFiles(['/music/appended.flac'], true);
    assert.equal(manager.sessionTransportUndo, undo);

    manager.loadFiles(['/music/replacement.flac'], false);
    assert.equal(manager.sessionTransportUndo, null);

    manager.sessionTransportUndo = undo;
    audioPlayer.audioElement.pause = () => {};
    manager.clear();
    assert.equal(manager.sessionTransportUndo, null);
  });
});
