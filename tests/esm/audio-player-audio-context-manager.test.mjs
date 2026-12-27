import { attachArtworkFiles } from '../../js/ui/audio-player/lyrics-file-links.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { PowerPolicyController } from '../../js/audio/power-policy-controller.js';
import { AudioManager } from '../../js/audio-manager.js';
import { AudioContextManager } from '../../js/ui/audio-player/audio-context-manager.js';
import { invalidateReplayGain, readReplayGain } from '../../js/ui/audio-player/replay-gain.js';
import { PlaybackManager } from '../../js/ui/audio-player/playback-manager.js';
import { AudioPlayer } from '../../js/ui/audio-player.js';
import { OpenHomePlaybackAdapter } from '../../js/ui/audio-player/openhome-playback-adapter.js';
import { NetworkMusicController } from '../../js/network-music/controller.js';
import { playPwaNetworkItems } from '../../js/network-music/pwa-playback-provider.js';
import { TrackLyrics } from '../../js/ui/audio-player/track-lyrics.js';
import { CatalogSequence } from '../../js/ui/audio-player/playback-sequence.js';
import { PCM16_STEREO_44100_TO_96000_PROFILE } from '../../js/ui/audio-player/rolling-pcm-core.js';
import {
  DEFAULT_ROLLING_PCM_PROFILE_ID,
  PRODUCTION_ROLLING_ENABLED_MATRIX,
  PRODUCTION_ROLLING_POLICY_MODE,
  PRODUCTION_ROLLING_SELECTION_EVIDENCE_RECORD,
  RollingPcmAdmissionLedger,
  RollingPolicyMode
} from '../../js/ui/audio-player/rolling-pcm-policy.js';
import { flushMicrotasks, withGlobals } from '../helpers/global-test-utils.mjs';
import { createDsfFixture } from '../helpers/dsd-fixture.mjs';

test('DSD preparation selects streaming with gapless disabled and preserves immutable source metadata', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const bytes = createDsfFixture();
    const track = Object.freeze({ name: 'track.dsf', bytes });
    const harness = createHarness({ calls, currentTrack: track });
    const { manager } = harness;
    const snapshots = [];
    manager.audioPlayer.gaplessPlayback = false;
    manager.createRollingPcmTransport = () => {
      const transport = { prepared: true, failed: false, disposed: false,
        async prepare(snapshot) {
          snapshots.push(snapshot);
          transport.metadata = { sampleRate: 48000, playbackSpeed: snapshot.playbackSpeed,
            preservePitch: snapshot.preservePitch, durationSec: 40001 / 2822400 };
          return transport.metadata;
        }, async dispose() { transport.disposed = true; } };
      return transport;
    };
    try {
      const record = await manager.preparePlaybackDecisionRecord(track, manager.createPlaybackSourceDescriptor(track));
      assert.equal(record.committedMode, 'rolling');
      assert.equal(record.decision.allowMediaFallback, false);
      assert.equal(record.playableTrack.sampleRate, 2822400);
      assert.equal(record.playableTrack.bitsPerSample, 1);
      assert.equal(track.meta, undefined);
      assert.equal(snapshots[0].byteLength, bytes.byteLength);
      const reader = await snapshots[0].createRangeReader();
      assert.deepEqual(await reader.read(0, 4), new Uint8Array([68, 83, 68, 32]));
      await reader.dispose();
      const prepared = await manager.prepareTrackTransitionRequest(track, 0, () => false,
        manager.createPlaybackRequestSnapshot(track, 0), null);
      assert.equal(prepared.decisionRecord.committedMode, 'rolling');
      assert.equal(prepared.playableTrack.codec, 'DSD');
    } finally { manager.disconnect(); }
  });
});

test('DSD gapless next-file commit retains probed source format without changing queue identity', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const tracks = [0, 1].map(index => ({ name: `track-${index}.dsf`,
      file: new Blob([createDsfFixture({ sampleRate: 5644800 })]) }));
    const harness = createHarness({ calls, playlist: tracks, isPlaying: true,
      isStopped: false, playbackMode: 'rollingPcm' });
    const { manager, state } = harness;
    const { entries, playbackManager } = installMaterializedPlaybackManager(harness, tracks);
    manager.loadMetadata = () => {};
    manager.setupBufferMonitoring = () => {};
    const transports = [];
    manager.createRollingPcmTransport = () => {
      const transport = { sourceNode: createNode(calls, `dsd-${transports.length}`),
        prepared: true, failed: false, disposed: false,
        async prepare() {
          this.metadata = { sampleRate: 48000, totalFrames: 48000, channelCount: 2, durationSec: 1 };
        }, canPromoteReservation: () => true, promoteReservation: () => true,
        activate: () => true, async dispose() { this.disposed = true; } };
      transports.push(transport);
      return transport;
    };
    try {
      const current = await manager.prepareTrackTransitionRequest(entries[0], 0, () => false, null, null);
      manager.currentPlaybackDecision = current.decisionRecord;
      manager.rollingTransport = transports[0];
      Object.assign(transports[0], { playing: true, anchorFrame: 0,
        anchorContextTime: harness.audioContext.currentTime });
      await manager.prepareNextTrackBufferWithRepeatMode();
      const scheduled = manager.scheduledRollingTransition;
      assert.ok(scheduled);
      assert.equal(scheduled.prepared.playableTrack, scheduled.prepared.decisionRecord.playableTrack);
      assert.equal(scheduled.plan.nextTrack, entries[1]);
      manager.prepareNextTrackBufferWithRepeatMode = async () => {};
      assert.equal(manager.commitScheduledRollingTransition(transports[0]), true);
      assert.equal(state.currentTrackIndex, 1);
      assert.equal(state.currentTrack.sampleRate, 5644800);
      assert.equal(state.currentTrack.bitsPerSample, 1);
      assert.equal(state.currentTrack.channels, 2);
      assert.equal(state.currentTrack.file, entries[1].file);
      assert.equal(state.currentTrack.entryInstanceId, entries[1].entryInstanceId);
      assert.equal(playbackManager.playlist[1], entries[1]);
      assert.equal(entries[1].sampleRate, undefined);
    } finally { manager.disconnect(); }
  });
});

test('DSD speed and pitch changes rebuild once without falling back to a media element', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'track.dsf' };
    const { manager, state } = createHarness({ calls, currentTrack: track,
      state: { playbackMode: 'rollingPcm', playbackSpeed: 1.5, preservePitch: true } });
    let rebuilds = 0;
    manager.rebindCurrentPlayback = async () => { rebuilds++; };
    manager.currentPlaybackDecision = { sourceSnapshot: { dsd: true } };
    manager.rollingTransport = { metadata: { playbackSpeed: 1.5, preservePitch: true } };
    try {
      manager.convergePlaybackSpeedBackend();
      assert.equal(rebuilds, 0);
      state.playbackSpeed = 1;
      manager.convergePlaybackSpeedBackend();
      assert.equal(rebuilds, 1);
      manager.rollingTransport.metadata.playbackSpeed = 1;
      state.preservePitch = false;
      manager.convergePlaybackSpeedBackend();
      assert.equal(rebuilds, 2);
    } finally { manager.rollingTransport = null; manager.disconnect(); }
  });
});

test('ALAC path playback reads only the prepared WAV and keeps original tags and lyrics', async () => {
  const reads = [];
  const tags = [];
  const lyrics = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async prepareLocalPlaybackSource(path) {
        assert.equal(path, '/music/original.mp4');
        return { success: true, converted: true, path: '/cache/converted.wav', byteLength: 4 };
      },
      async readFileBytes(path, size) { reads.push([path, size]); return new Uint8Array(4); },
      async readTrackTags(path) { tags.push(path); return { title: 'Original title', artist: 'Artist' }; },
      async readTrackLyrics(request) { lyrics.push(request); return null; }
    }
  }, async ({ calls }) => {
    const original = {
      name: 'original.mp4', path: '/music/original.mp4', sourceFileName: 'original.mp4',
      byteLength: 100, physicalSourceKey: 'original', bytes: new Uint8Array(100),
      readBytes() { assert.fail('Original ALAC must not be read'); },
      mediaSource: '/music/original.mp4'
    };
    const { manager, state, audioPlayer } = createHarness({ calls, playlist: [original], isStopped: true });
    try {
      assert.equal(await manager.loadTrack(original, 0), true);
      await flushMicrotasks();
      const playable = manager.currentPlaybackDecision.playableTrack;
      assert.equal(playable.path, '/cache/converted.wav');
      assert.equal(playable.sourceFileName, 'converted.wav');
      assert.equal(playable.physicalSourceKey, '/cache/converted.wav');
      assert.equal(manager.currentPlaybackDecision.descriptor.isVideo, false);
      assert.equal(state.currentTrack, original);
      assert.equal(state.currentTrackName, 'Artist - Original title');
      assert.deepEqual(reads, [['/cache/converted.wav', 4]]);
      assert.deepEqual(tags, ['/music/original.mp4']);
      await new TrackLyrics(audioPlayer).load(playable);
      assert.equal(lyrics[0].path, '/music/original.mp4');
      assert.deepEqual(lyrics[0].names, ['original']);
      assert.equal(original.bytes.byteLength, 100);
    } finally { manager.disconnect(); }
  });
});

test('Electron dropped ALAC File resolves its physical path and retains the File for metadata', async () => {
  let originalFile;
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      getPathForFile(file) { assert.equal(file, originalFile); return '/music/drop.m4a'; },
      async prepareLocalPlaybackSource(path) {
        assert.equal(path, '/music/drop.m4a');
        return { success: true, converted: true, path: '/cache/drop.wav', byteLength: 4 };
      },
      async readFileBytes(path) { assert.equal(path, '/cache/drop.wav'); return new Uint8Array(4); }
    }
  }, async ({ calls }) => {
    originalFile = createId3File('drop.m4a', { title: 'Dropped title' });
    originalFile.arrayBuffer = () => assert.fail('Original ALAC File must not be decoded');
    const original = { name: 'drop.m4a', file: originalFile };
    const { manager, state } = createHarness({ calls, playlist: [original], isStopped: true });
    try {
      assert.equal(await manager.loadTrack(original, 0), true);
      assert.equal(state.currentTrack, original);
      assert.equal(manager.currentPlaybackDecision.playableTrack.file, undefined);
      await settleFileTags();
      assert.equal(state.currentTrackName, 'Dropped title');
    } finally { manager.disconnect(); }
  });
});

test('AAC passthrough keeps the original source and unrelated sources resolve synchronously', async () => {
  const preparedPaths = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async prepareLocalPlaybackSource(path) {
        preparedPaths.push(path);
        return { success: true, converted: false, path, byteLength: 10 };
      }
    }
  }, async () => {
    const { manager } = createHarness();
    const aac = { name: 'aac.m4a', path: '/music/aac.m4a', byteLength: 10 };
    assert.equal(await manager.resolveTrackProvider(aac), aac);
    for (const path of ['/music/audio.wav', 'https://example.com/audio.m4a']) {
      const track = { path };
      assert.equal(manager.resolveTrackProvider(track), track);
    }
    window.electronIntegration.isElectron = false;
    assert.equal(manager.resolveTrackProvider(aac), aac);
    assert.deepEqual(preparedPaths, ['/music/aac.m4a']);
  });
});

test('ALAC platform failure reports the localized message without decoding or activating media', async () => {
  const errors = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: { async prepareLocalPlaybackSource() { return { success: false, code: 'alacRequiresMacDesktop' }; } },
    uiManager: { setError(...args) { errors.push(args); } }
  }, async ({ calls }) => {
    const track = { name: 'lossless.m4a', path: '/music/lossless.m4a' };
    const { manager } = createHarness({ calls, playlist: [track] });
    await assert.rejects(manager.loadTrack(track, 0), { code: 'alacRequiresMacDesktop' });
    assert.deepEqual(errors, [['error.alacRequiresMacDesktop', true]]);
    assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);
    assert.equal(FakeAudioElement.instances.length, 0);
  });
});

test('stale ALAC conversion results cannot replace the newly loaded track', async () => {
  let finishConversion;
  const reads = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      prepareLocalPlaybackSource() { return new Promise(resolve => { finishConversion = resolve; }); },
      async readFileBytes(path) { reads.push(path); return new Uint8Array(4); }
    }
  }, async ({ calls }) => {
    const alac = { name: 'old.m4a', path: '/music/old.m4a' };
    const next = { name: 'new.wav', path: '/music/new.wav', byteLength: 4 };
    const { manager, state } = createHarness({ calls, playlist: [alac, next], isStopped: true });
    try {
      const pending = manager.loadTrack(alac, 0);
      assert.equal(typeof finishConversion, 'function');
      assert.equal(await manager.loadTrack(next, 1), true);
      finishConversion({ success: true, converted: true, path: '/cache/old.wav', byteLength: 4 });
      assert.equal(await pending, false);
      assert.equal(state.currentTrack, next);
      assert.deepEqual(reads, ['/music/new.wav']);
    } finally { manager.disconnect(); }
  });
});

test('manual Next discards a pending ALAC load when its conversion completes', async () => {
  let finishConversion;
  const reads = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      prepareLocalPlaybackSource() { return new Promise(resolve => { finishConversion = resolve; }); },
      async readFileBytes(path) { reads.push(path); return new Uint8Array(4); }
    }
  }, async ({ calls }) => {
    const tracks = [
      { name: 'old.m4a', path: '/music/old.m4a' },
      { name: 'new.wav', path: '/music/new.wav', byteLength: 4 }
    ];
    const harness = createHarness({ calls, playlist: tracks, isStopped: true, noUi: true });
    const { manager, state } = harness;
    const { playbackManager, entries } = installMaterializedPlaybackManager(harness);
    try {
      const pending = manager.loadTrack(entries[0], 0);
      assert.equal(typeof finishConversion, 'function');
      assert.equal(await playbackManager.playNext(true), true);
      assert.equal(state.currentTrack, entries[1]);
      const nextSource = manager.currentBufferSource;
      finishConversion({ success: true, converted: true, path: '/cache/old.wav', byteLength: 4 });
      assert.equal(await pending, false);
      assert.equal(state.currentTrack, entries[1]);
      assert.equal(state.currentTrackIndex, 1);
      assert.equal(state.isPlaying, true);
      assert.equal(manager.currentBufferSource, nextSource);
      assert.deepEqual(reads, ['/music/new.wav']);
    } finally { manager.disconnect(); }
  });
});

for (const conversionResult of [
  { success: true, converted: true, path: '/cache/old.wav', byteLength: 4 },
  { success: false, code: 'alacRequiresMacDesktop' }
]) {
  test(`catalog Next discards a pending ALAC load after conversion ${conversionResult.success ? 'success' : 'failure'}`, async () => {
    let finishConversion;
    let conversionStarted;
    const started = new Promise(resolve => { conversionStarted = resolve; });
    const messages = [];
    const playedTracks = [];
    await withAudioContextGlobals({
      electronIntegration: { isElectron: true },
      electronAPI: {
        prepareLocalPlaybackSource() {
          return new Promise(resolve => {
            finishConversion = resolve;
            conversionStarted();
          });
        },
        async readFileBytes() { return new Uint8Array(4); }
      },
      uiManager: {
        setError(...args) { messages.push(args); },
        showTransientMessage(...args) { messages.push(args); }
      }
    }, async ({ calls }) => {
      const harness = createHarness({ calls, playlist: [], isStopped: true, noUi: true });
      const { manager, state, audioPlayer } = harness;
      const playbackManager = new PlaybackManager(audioPlayer);
      audioPlayer.contextManager = manager;
      audioPlayer.playbackManager = playbackManager;
      const play = manager.play.bind(manager);
      manager.play = (...args) => {
        playedTracks.push(state.currentTrack?.libraryTrackId);
        return play(...args);
      };
      try {
        const pending = playbackManager.loadCatalogSequence({
          sequenceId: 'alac-selection',
          itemCount: 2,
          async readPage() {
            return { rows: [{ trackUid: 'A', title: 'A' }, { trackUid: 'B', title: 'B' }] };
          },
          async resolveSource({ trackUid }) {
            return { path: trackUid === 'A' ? '/music/old.m4a' : '/music/new.wav', byteLength: 4 };
          }
        }, { currentOrdinal: 0, autoPlay: true });
        await started;
        assert.equal(state.isStopped, true);
        const next = playbackManager.playNext(true);
        finishConversion(conversionResult);
        assert.equal((await pending).accepted, false);
        assert.equal((await next).accepted, true);
        assert.equal(state.currentTrack.libraryTrackId, 'B');
        assert.equal(state.currentTrackIndex, 1);
        assert.equal(state.isPlaying, true);
        assert.deepEqual(playedTracks, ['B']);
        assert.deepEqual(messages, []);
        assert.equal(calls.some(call => call[0] === 'state.updateState' &&
          (call[1].currentTrack?.libraryTrackId === 'A' || call[1].currentTrackName === 'A')), false);
      } finally {
        manager.disconnect();
        playbackManager.dispose();
      }
    });
  });
}

test('catalog and explicit automatic prefetch use WAV snapshots with original presentation identities', async () => {
  const preparedPaths = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async prepareLocalPlaybackSource(path) {
        preparedPaths.push(path);
        return { success: true, converted: true, path: '/cache/next.wav', byteLength: 4 };
      },
      async readFileBytes(path) { assert.equal(path, '/cache/next.wav'); return new Uint8Array(4); }
    }
  }, async ({ calls }) => {
    for (const catalog of [false, true]) {
      const tracks = [
        { name: 'current.wav', path: '/music/current.wav' },
        { name: 'next.m4a', path: '/music/next.m4a', meta: { title: 'Catalog title' } }
      ];
      const harness = createHarness({ calls, playlist: tracks });
      const { playbackManager, entries } = installMaterializedPlaybackManager(harness, tracks);
      if (catalog) {
        const sequence = new CatalogSequence({
          sequenceId: 'alac-catalog', itemCount: 2,
          async readPage() { return { rows: tracks.map((track, index) => ({ ...track, trackUid: `track-${index}` })) }; },
          async resolveSource() { return { kind: 'electron-file', path: '/music/next.m4a', fileName: 'next.m4a' }; }
        });
        playbackManager.sequence = sequence;
        playbackManager.catalogSequence = sequence;
        harness.state.currentTrack = await sequence.getEntry(0);
      } else {
        harness.state.currentTrack = entries[0];
      }
      const plan = await playbackManager.preparePlannedAutomaticMove();
      assert.ok(plan);
      assert.equal(plan.nextTrack.path, '/music/next.m4a');
      assert.equal(plan.nextTrack.meta.title, 'Catalog title');
      assert.equal(plan.preparedRequest.playableTrack.path, '/cache/next.wav');
      assert.equal(plan.preparedRequest.descriptor.byteLength, 4);
      assert.equal(plan.preparedRequest.decisionRecord.sourceSnapshot.format, 'wav');
      await harness.manager.prepareNextTrackBufferForTrack(plan.nextTrack, 1, plan);
      assert.equal(harness.manager.nextBuffer.playableTrack.path, '/cache/next.wav');
      assert.equal(harness.manager.nextBuffer.track.path, '/music/next.m4a');
      harness.manager.disconnect();
    }
    assert.deepEqual(preparedPaths, ['/music/next.m4a', '/music/next.m4a']);
  });
});

test('stale automatic ALAC prefetch discards both conversion success and platform failure', async () => {
  const errors = [];
  let conversionStarted;
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      prepareLocalPlaybackSource() { return new Promise(resolve => conversionStarted.resolve(resolve)); }
    },
    uiManager: { setError(...args) { errors.push(args); } }
  }, async ({ calls }) => {
    for (const result of [
      { success: true, converted: true, path: '/cache/next.wav', byteLength: 4 },
      { success: false, code: 'alacRequiresMacDesktop' }
    ]) {
      const harness = createHarness({ calls });
      const { playbackManager } = installMaterializedPlaybackManager(harness, [
        { path: '/music/current.wav' }, { path: '/music/next.m4a' }
      ]);
      try {
        conversionStarted = Promise.withResolvers();
        const pending = playbackManager.preparePlannedAutomaticMove();
        const finishConversion = await conversionStarted.promise;
        playbackManager.playbackGeneration += 1;
        finishConversion(result);
        assert.equal(await pending, null);
        assert.equal(harness.manager.nextBuffer, null);
      } finally { harness.manager.disconnect(); }
    }
    assert.deepEqual(errors, []);
  });
});

test('other ALAC preparation failures use the existing generic load failure', async () => {
  const errors = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: { async prepareLocalPlaybackSource() { return { success: false, code: 'alacConversionFailed' }; } },
    uiManager: { setError(...args) { errors.push(args); } }
  }, async ({ calls }) => {
    const track = { path: '/music/unavailable.m4a' };
    const { manager } = createHarness({ calls, playlist: [track] });
    assert.equal(await manager.loadTrack(track, 0), false);
    assert.deepEqual(errors, [['error.playbackCommandFailed', true]]);
    assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);
    assert.equal(FakeAudioElement.instances.length, 0);
  });
});

for (const code of [
  'alacConversionFailed', 'playbackSourceUnavailable', 'invalidPlaybackSource', 'alacRequiresMacDesktop'
]) {
  test(`explicit Next reports local playback source failure: ${code}`, async () => {
    const errors = [];
    await withAudioContextGlobals({
      electronIntegration: { isElectron: true },
      electronAPI: { async prepareLocalPlaybackSource() { return { success: false, code }; } },
      uiManager: { setError(...args) { errors.push(args); } }
    }, async ({ calls }) => {
      const tracks = [{ path: '/music/current.wav' }, { path: '/music/next.m4a' }];
      const harness = createHarness({ calls, playlist: tracks, noUi: true });
      const { playbackManager, entries } = installMaterializedPlaybackManager(harness);
      try {
        assert.equal(await playbackManager.playNext(true), false);
        assert.deepEqual(errors, [[code === 'alacRequiresMacDesktop'
          ? 'error.alacRequiresMacDesktop' : 'error.playbackCommandFailed', true]]);
        assert.equal(harness.state.currentTrack, entries[0]);
        assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);
        assert.equal(FakeAudioElement.instances.length, 0);
      } finally { harness.manager.disconnect(); }
    });
  });
}

test('video uses one inline media element through the existing audio pipeline', async () => {
  await withAudioContextGlobals({
    document: {
      createElement(tag) {
        assert.equal(tag, 'video');
        const element = new FakeAudioElement();
        element.tagName = 'VIDEO';
        element.videoWidth = 640;
        return element;
      }
    }
  }, async ({ calls }) => {
    const track = { name: 'clip.mp4', file: new FakeFile('clip.mp4') };
    const harness = createHarness({ calls, playlist: [track], isStopped: true });
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    try {
      assert.equal(await harness.manager.loadTrack(track, 0), true);
      assert.equal(harness.state.playbackMode, 'audioElement');
      const element = harness.audioPlayer.audioElement;
      assert.equal(element.tagName, 'VIDEO');
      assert.equal(element.playsInline, true);
      assert.equal(FakeAudioElement.instances.length, 1);
      assert.equal(harness.manager.currentPlaybackDecision.committedMode, 'media');
      assert.equal(await harness.manager.play(), true);
      assert.equal(element.paused, false);
      harness.manager.seekAudioElement(3);
      assert.equal(element.currentTime, 3);
      await harness.manager.pause();
      assert.equal(element.paused, true);
      assert.equal(harness.audioPlayer.audioElement, element);
    } finally {
      harness.manager.disconnect();
    }
  });
});

for (const move of ['OFF', 'ONE', 'ALL', 'prepared NEXT']) {
  test(`video natural end retains its source and clock through automatic ${move} transport`, async () => {
    await withAudioContextGlobals({
      document: {
        addEventListener() {},
        removeEventListener() {},
        createElement() {
          const element = new FakeAudioElement();
          element.tagName = 'VIDEO';
          element.videoWidth = 640;
          return element;
        }
      }
    }, async ({ calls, objectUrls }) => {
      const file = new FakeFile('clip.mp4');
      const track = { name: 'clip.mp4', file };
      const nextTrack = { name: 'next.mp4', file: new FakeFile('next.mp4') };
      const hasNext = move === 'prepared NEXT';
      const harness = createHarness({
        calls, playlist: hasNext ? [track, nextTrack] : [track], isStopped: true,
        repeatMode: hasNext ? 'OFF' : move,
        state: { playbackSpeed: 2 },
        audioManager: { getAudiblePlaybackPosition: (time, rate) => time - 0.2 * rate }
      });
      const { manager, audioPlayer, audioContext, state } = harness;
      const { playbackManager, entries } = installMaterializedPlaybackManager(harness);
      try {
        assert.equal(await manager.loadTrack(entries[0], 0), true);
        assert.equal(await manager.play(), true);
        manager.clearNextTrackBuffer();
        if (hasNext) {
          const plan = await playbackManager.preparePlannedAutomaticMove();
          await manager.prepareNextTrackBufferForTrack(plan.nextTrack, plan.nextOrdinal, plan);
        }
        const element = audioPlayer.audioElement;
        const before = manager.getVideoPresentation();
        assert.equal(before.source, file);
        audioContext.currentTime = 100;
        element.currentTime = element.duration;
        element.dispatch('ended');
        const ended = manager.getVideoPresentation().naturalEnd;
        assert.deepEqual(ended, {
          generation: before.generation,
          source: file,
          endPosition: 12,
          playbackSpeed: 2,
          targetAtEnd: 11.6,
          contextTimeAtEnd: 100
        });
        if (move === 'ONE') {
          assert.equal(audioPlayer.audioElement, element);
          assert.equal(element.currentTime, 0);
          assert.ok(manager.getVideoPresentation().generation > before.generation);
        }
        for (let index = 0; index < 80; index += 1) await flushMicrotasks();
        const after = manager.getVideoPresentation();
        assert.equal(after.naturalEnd, ended);
        assert.equal(after.resetToken, before.resetToken);
        assert.ok(after.generation > before.generation);
        assert.equal(after.source, hasNext ? nextTrack.file : file);
        assert.equal(state.isStopped, move === 'OFF');
        assert.equal(state.isPlaying, move !== 'OFF');
        assert.ok(objectUrls.some(([action]) => action === 'revoke'));
        audioContext.currentTime = 100.21;
        assert.equal(manager.getVideoPresentation().naturalEnd, null);
      } finally {
        manager.disconnect();
      }
    });
  });
}

for (const command of ['pause', 'stop', 'seek', 'loadTrack', 'transitionToNextTrack']) {
  test(`explicit ${command} cancels a delayed video end`, async () => {
    await withAudioContextGlobals({}, async () => {
      const element = new FakeAudioElement();
      element.tagName = 'VIDEO';
      const { manager, audioContext } = createHarness({
        audioElement: element,
        playbackMode: 'audioElement',
        audioManager: { getAudiblePlaybackPosition: time => time - 0.2 }
      });
      manager.setVideoPresentationSource('/clip.mp4');
      manager.captureVideoNaturalEnd();
      const before = manager.getVideoPresentation();
      assert.ok(before.naturalEnd);
      try {
        if (command === 'loadTrack' || command === 'transitionToNextTrack') {
          await manager[command]({ name: 'next.wav', path: '/next.wav' }, 0);
        } else {
          await manager[command](command === 'seek' ? 3 : undefined);
        }
        const after = manager.getVideoPresentation();
        assert.equal(after.naturalEnd, null);
        assert.ok(after.resetToken > before.resetToken);
        assert.equal(after.contextTime, audioContext.currentTime);
      } finally {
        manager.disconnect();
      }
    });
  });
}

const NATIVE_FRAGMENT_CANDIDATE_MATRIX = Object.freeze([
  PRODUCTION_ROLLING_SELECTION_EVIDENCE_RECORD.cell
]);

class FakeFile {
  constructor(name, buffer = new Uint8Array([1, 2, 3]).buffer) {
    this.name = name;
    this._buffer = buffer;
    this.size = buffer.byteLength;
  }

  async arrayBuffer() {
    return this._buffer;
  }

  slice(start = 0, end = this.size) {
    const bytes = new Uint8Array(this._buffer).slice(start, end);
    return {
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
    };
  }
}

function bytesFromHex(hex) {
  const clean = hex.replace(/\s+/g, '');
  const bytes = [];
  for (let index = 0; index + 1 < clean.length; index += 2) {
    bytes.push(Number.parseInt(clean.slice(index, index + 2), 16));
  }
  return Uint8Array.from(bytes);
}

function asciiBytes(text) {
  return Uint8Array.from([...text].map(char => char.charCodeAt(0) & 0xff));
}

function concatBytes(parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function uint32Le(value) {
  return Uint8Array.from([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff
  ]);
}

function createChunkBytes(id, data) {
  const payload = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const padding = payload.length % 2 ? Uint8Array.from([0]) : Uint8Array.from([]);
  return concatBytes([asciiBytes(id), uint32Le(payload.length), payload, padding]);
}

function createRiffInfoWaveBytes(tags) {
  const fmt = new Uint8Array(16);
  fmt[0] = 1;
  fmt[2] = 1;
  fmt.set(uint32Le(44100), 4);
  fmt.set(uint32Le(88200), 8);
  fmt[12] = 2;
  fmt[14] = 16;
  const infoPayload = concatBytes([
    asciiBytes('INFO'),
    ...tags.map(tag => createChunkBytes(tag.id, tag.data))
  ]);
  const chunks = [
    createChunkBytes('fmt ', fmt),
    createChunkBytes('data', new Uint8Array(0)),
    createChunkBytes('LIST', infoPayload)
  ];
  const riffSize = 4 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  return concatBytes([asciiBytes('RIFF'), uint32Le(riffSize), asciiBytes('WAVE'), ...chunks]);
}

function createPcmWaveBytes({
  sampleRate = 48000,
  channelCount = 2,
  bitsPerSample = 16,
  frameCount = sampleRate,
  formatTag = 1,
  blockAlign = channelCount * (bitsPerSample / 8)
} = {}) {
  const fmt = new Uint8Array(16);
  const view = new DataView(fmt.buffer);
  view.setUint16(0, formatTag, true);
  view.setUint16(2, channelCount, true);
  view.setUint32(4, sampleRate, true);
  view.setUint32(8, sampleRate * blockAlign, true);
  view.setUint16(12, blockAlign, true);
  view.setUint16(14, bitsPerSample, true);
  const chunks = [
    createChunkBytes('fmt ', fmt),
    createChunkBytes('data', new Uint8Array(frameCount * blockAlign))
  ];
  const riffSize = 4 + chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  return concatBytes([asciiBytes('RIFF'), uint32Le(riffSize), asciiBytes('WAVE'), ...chunks]);
}

// Wraps text and an optional cover in an ID3v2.3 tag, with text bytes stored as Latin-1.
function createId3Bytes({ title, artist, album, picture } = {}) {
  const frame = (id, ...parts) => {
    const data = concatBytes(parts);
    return concatBytes([asciiBytes(id), uint32Le(data.length).reverse(), new Uint8Array(2), data]);
  };
  const text = value => typeof value === 'string' ? asciiBytes(value) : new Uint8Array(value);
  const frames = concatBytes([
    ...[['TIT2', title], ['TPE1', artist], ['TALB', album]]
      .filter(([, value]) => value)
      .map(([id, value]) => frame(id, new Uint8Array(1), text(value))),
    ...(picture ? [frame('APIC', new Uint8Array(1), asciiBytes(`${picture.format}\0`),
      new Uint8Array([3, 0]), picture.data)] : [])
  ]);
  const size = [21, 14, 7, 0].map(shift => (frames.length >> shift) & 0x7f);
  return concatBytes([asciiBytes('ID3'), new Uint8Array([3, 0, 0, ...size]), frames]);
}

function createId3File(name, tags) {
  return new FakeBlobFile(name, createId3Bytes(tags));
}

function createOggPageBytes(flags, sequence, packet) {
  const segments = [...new Array(Math.floor(packet.length / 255)).fill(255), packet.length % 255];
  return concatBytes([
    asciiBytes('OggS'), new Uint8Array([0, flags]), new Uint8Array(8), uint32Le(1),
    uint32Le(sequence), new Uint8Array(4), new Uint8Array([segments.length, ...segments]), packet
  ]);
}

function createOpusBytes(comments) {
  const head = concatBytes([
    asciiBytes('OpusHead'), new Uint8Array([1, 2, 0, 0]), uint32Le(48000), new Uint8Array(3)
  ]);
  const tags = concatBytes([
    asciiBytes('OpusTags'), uint32Le(4), asciiBytes('test'), uint32Le(comments.length),
    ...comments.flatMap(comment => [uint32Le(comment.length), asciiBytes(comment)])
  ]);
  return concatBytes([createOggPageBytes(2, 0, head), createOggPageBytes(4, 1, tags)]);
}

function createFlacPictureBase64(format, data) {
  const uint32Be = value => uint32Le(value).reverse();
  return Buffer.from(concatBytes([
    uint32Be(3), uint32Be(format.length), asciiBytes(format), new Uint8Array(20),
    uint32Be(data.length), data
  ])).toString('base64');
}

// Holds every read until release() so a test can order the results of two files.
function createHeldId3File(name, tags) {
  const file = createId3File(name, tags);
  const gate = Promise.withResolvers();
  const slice = file.slice.bind(file);
  file.slice = (...range) => ({
    arrayBuffer: () => gate.promise.then(() => slice(...range).arrayBuffer())
  });
  file.release = gate.resolve;
  return file;
}

// Lets the lazily imported parser and its range reads finish.
async function settleFileTags() {
  for (let turn = 0; turn < 50; turn += 1) await new Promise(resolve => setImmediate(resolve));
}

class FakeBlobFile extends FakeFile {
  constructor(name, bytes) {
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    super(name, buffer);
    this.size = bytes.byteLength;
  }
}

class FakeAudioElement {
  static calls = [];
  static nextOptions = [];
  static instances = [];

  constructor() {
    const options = FakeAudioElement.nextOptions.shift() ?? {};
    this.listeners = new Map();
    this.src = options.src ?? '';
    this._currentTime = options.currentTime ?? 0;
    this.throwOnCurrentTimeSet = options.throwOnCurrentTimeSet ?? false;
    this.duration = options.duration ?? 12;
    this.readyState = options.readyState ?? 1;
    this.paused = options.paused ?? true;
    this.title = options.title ?? '';
    this.error = options.error ?? null;
    this.playReject = options.playReject ?? null;
    this.playPromise = options.playPromise ?? null;
    this.pauseThrows = options.pauseThrows ?? false;
    FakeAudioElement.instances.push(this);
  }

  get currentTime() {
    return this._currentTime;
  }

  set currentTime(value) {
    if (this.throwOnCurrentTimeSet) throw new Error('currentTime set failed');
    this._currentTime = value;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
    FakeAudioElement.calls.push(['audio.addEventListener', type]);
  }

  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) || []).filter(candidate => candidate !== listener));
    FakeAudioElement.calls.push(['audio.removeEventListener', type]);
  }

  dispatch(type, event = { target: this }) {
    for (const listener of this.listeners.get(type) || []) {
      listener(event);
    }
  }

  load() {
    FakeAudioElement.calls.push(['audio.load', this.src]);
  }

  async play() {
    FakeAudioElement.calls.push(['audio.play', this.src]);
    if (this.playReject) throw this.playReject;
    if (this.playPromise) await this.playPromise;
    this.paused = false;
  }

  pause() {
    FakeAudioElement.calls.push(['audio.pause', this.src]);
    if (this.pauseThrows) throw new Error('pause failed');
    this.paused = true;
  }
}

async function waitForPendingMediaStartCandidate({ started = true } = {}) {
  for (let index = 0; index < 20; index += 1) {
    const candidate = FakeAudioElement.instances.at(-1);
    if ((candidate?.listeners.get('ended') || []).length > 0 &&
        (!started || FakeAudioElement.calls.some(call => call[0] === 'audio.play' && call[1] === candidate.src))) {
      return candidate;
    }
    await flushMicrotasks();
  }
  return FakeAudioElement.instances.at(-1);
}

function createNode(calls, name, options = {}) {
  const gain = { value: 1 };
  if (options.gainAutomation) {
    gain.cancelScheduledValues = time => calls.push(['gain.cancel', name, time]);
    gain.cancelAndHoldAtTime = time => calls.push(['gain.hold', name, time]);
    gain.setValueAtTime = (value, time) => {
      gain.value = value;
      calls.push(['gain.set', name, value, time]);
    };
    gain.linearRampToValueAtTime = (value, time) => calls.push(['gain.ramp', name, value, time]);
  }
  return {
    name,
    buffer: null,
    onended: null,
    gain,
    connect(target) {
      calls.push(['node.connect', name, target?.name]);
      if (options.connectThrows) throw new Error(`${name} connect failed`);
    },
    disconnect() {
      calls.push(['node.disconnect', name]);
      if (options.disconnectThrows) throw new Error(`${name} disconnect failed`);
    },
    start(...args) {
      calls.push(['node.start', name, ...args]);
      if (options.startThrows) throw new Error(`${name} start failed`);
    },
    stop() {
      calls.push(['node.stop', name]);
      if (options.stopThrows) throw new Error(`${name} stop failed`);
    }
  };
}

function createAudioContext(calls, options = {}) {
  return {
    currentTime: options.currentTime ?? 10,
    sampleRate: 48000,
    state: options.state ?? 'running',
    createGain() {
      calls.push(['audioContext.createGain']);
      if (options.createGainThrows) throw new Error('createGain failed');
      return createNode(calls, 'gain', options.gainOptions);
    },
    createBufferSource() {
      calls.push(['audioContext.createBufferSource']);
      return createNode(calls, `bufferSource${calls.length}`, options.bufferSourceOptions);
    },
    createMediaElementSource(element) {
      calls.push(['audioContext.createMediaElementSource', element.src]);
      const error = options.mediaElementSourceErrors?.shift();
      if (error) throw error;
      return createNode(calls, 'mediaSource', options.mediaSourceOptions);
    },
    decodeAudioData(arrayBuffer, resolve, reject) {
      calls.push(['audioContext.decodeAudioData', arrayBuffer.byteLength]);
      if (options.decodeReject) reject(new Error('decode failed'));
      else resolve(options.decodedBuffer ?? { duration: options.duration ?? 20 });
    }
  };
}

function createMediaSession(calls) {
  const handlers = new Map();
  return {
    handlers,
    metadata: null,
    playbackState: 'none',
    setActionHandler(action, handler) {
      calls.push(['mediaSession.setActionHandler', action, handler === null ? null : 'handler']);
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
    }
  };
}

async function withAudioContextGlobals(options = {}, callback) {
  const calls = [];
  const timers = [];
  const intervals = new Map();
  const objectUrls = [];
  const mediaSession = createMediaSession(calls);

  FakeAudioElement.calls = calls;
  FakeAudioElement.nextOptions = [...(options.audioElements ?? [])];
  FakeAudioElement.instances = [];

  const globals = {
    Audio: FakeAudioElement,
    File: FakeFile,
    OfflineAudioContext: options.OfflineAudioContext,
    webkitOfflineAudioContext: options.webkitOfflineAudioContext,
    document: options.document ?? {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {}
    },
    MediaError: { MEDIA_ERR_SRC_NOT_SUPPORTED: 4 },
    Worker: options.Worker,
    AudioDecoder: options.AudioDecoder,
    MediaMetadata: class {
      constructor(metadata) {
        this.metadata = metadata;
        calls.push(['MediaMetadata', metadata]);
      }
    },
    navigator: options.navigator ?? { mediaSession },
    window: {
      electronIntegration: options.electronIntegration ?? {},
      electronAPI: options.electronAPI ?? null,
      uiManager: options.uiManager
    },
    URL: Object.assign(URL, {
      createObjectURL(file) {
        const url = `blob:${file.name}`;
        objectUrls.push(['create', url]);
        return url;
      },
      revokeObjectURL(url) {
        objectUrls.push(['revoke', url]);
      }
    }),
    fetch: async url => {
      calls.push(['fetch', url]);
      if (options.fetchReject) throw new Error('fetch failed');
      const response = options.fetchResponse ?? { ok: true, statusText: 'OK', buffer: new Uint8Array([4, 5]).buffer };
      return {
        ok: response.ok,
        statusText: response.statusText,
        async arrayBuffer() {
          calls.push(['fetch.arrayBuffer']);
          return response.buffer;
        }
      };
    },
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    setTimeout(fn, delay) {
      timers.push({ fn, delay });
      return timers.length;
    },
    clearTimeout(id) {
      calls.push(['clearTimeout', id]);
    },
    setInterval(fn, delay) {
      const id = intervals.size + 1;
      intervals.set(id, fn);
      calls.push(['setInterval', delay, id]);
      return id;
    },
    clearInterval(id) {
      calls.push(['clearInterval', id]);
      intervals.delete(id);
    },
    console: {
      ...console,
      warn(...args) { calls.push(['console.warn', ...args]); },
      error(...args) { calls.push(['console.error', ...args]); }
    }
  };

  return withGlobals(globals, async () => callback({
    calls,
    intervals,
    mediaSession,
    objectUrls,
    timers
  }));
}

function createHarness(options = {}) {
  const calls = options.calls ?? [];
  const state = {
    currentTrack: options.currentTrack ?? null,
    currentTrackIndex: options.currentTrackIndex ?? 0,
    currentTrackName: options.currentTrackName ?? '',
    currentTrackDuration: options.currentTrackDuration ?? 20,
    currentTrackPosition: options.currentTrackPosition ?? 0,
    isPlaying: options.isPlaying ?? false,
    isPaused: options.isPaused ?? false,
    isStopped: options.isStopped ?? false,
    isTransitioning: options.isTransitioning ?? false,
    playbackMode: options.playbackMode ?? 'bufferSource',
    repeatMode: options.repeatMode ?? 'OFF',
    shuffleMode: false,
    ...options.state
  };
  const playlist = options.playlist ?? [
    { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
    { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
  ];
  const audioContext = options.audioContext ?? createAudioContext(calls, options.audioContextOptions);
  const originalSource = options.noOriginalSource ? null : createNode(calls, 'originalSource', options.originalSourceOptions);
  const workletNode = options.noWorklet ? null : createNode(calls, 'worklet');
  const ioManager = options.noIoManager ? null : {
    sourceNode: originalSource
  };
  const audioManager = {
    audioContext,
    sourceNode: originalSource,
    ioManager,
    workletNode,
    _getPrimaryWorkletNode: AudioManager.prototype._getPrimaryWorkletNode,
    _getActivePowerWorklets: AudioManager.prototype._getActivePowerWorklets,
    broadcastToActiveWorklets: AudioManager.prototype.broadcastToActiveWorklets,
    connectSourceToPipeline(source) {
      calls.push(['connectSourceToPipeline', source?.name]);
      if (options.connectSourceThrows) throw new Error('connect pipeline failed');
      if (options.connectSourceThrowsOnce) {
        options.connectSourceThrowsOnce = false;
        throw new Error('connect once failed');
      }
      if (options.connectSourceReturnsFalse) return false;
      return true;
    },
    disconnectSourceFromPipeline(source) {
      calls.push(['disconnectSourceFromPipeline', source?.name]);
    },
    ...options.audioManager
  };
  const stateManager = options.noStateManager ? null : {
    getStateSnapshot() {
      calls.push(['state.getSnapshot']);
      return { ...state };
    },
    getCurrentTrackIndex() {
      calls.push(['state.getCurrentTrackIndex']);
      return state.currentTrackIndex;
    },
    getNextTrack() {
      calls.push(['state.getNextTrack']);
      const nextIndex = state.currentTrackIndex + 1;
      return playlist[nextIndex] ?? (state.repeatMode === 'ALL' ? playlist[0] : null);
    },
    updateState(updates, message) {
      calls.push(['state.updateState', { ...updates }, message]);
      Object.assign(state, updates);
    },
    updatePlaylist(nextPlaylist, currentTrackIndex) {
      calls.push(['state.updatePlaylist', nextPlaylist.map(track => track?.name), currentTrackIndex]);
      Object.assign(state, {
        playlist: nextPlaylist,
        playlistLength: nextPlaylist.length,
        currentTrackIndex,
        currentTrack: nextPlaylist[currentTrackIndex] ?? null
      });
    }
  };
  const playbackManager = options.noPlaybackManager ? null : {
    playlist,
    currentTrackIndex: options.playbackCurrentIndex ?? state.currentTrackIndex,
    getTrack(index) {
      calls.push(['playback.getTrack', index]);
      return playlist[index] ?? null;
    },
    async playNext(userInitiated, playNextOptions) {
      calls.push(['playback.playNext', userInitiated, playNextOptions ? { ...playNextOptions } : playNextOptions]);
    },
    onTrackEnded() {
      calls.push(['playback.onTrackEnded']);
    }
  };
  const audioPlayer = {
    audioContext,
    audioElement: options.audioElement ?? null,
    gaplessPlayback: true,
    stateManager,
    playbackManager,
    ui: options.noUi ? null : { trackNameDisplay: { textContent: '' } },
    playNext() {
      calls.push(['audioPlayer.playNext']);
    },
    playPrevious() {
      calls.push(['audioPlayer.playPrevious']);
    }
  };
  const manager = new AudioContextManager(audioPlayer, audioManager);
  manager.rollingPolicyMode = RollingPolicyMode.LEGACY_BASELINE;
  return { audioContext, audioManager, audioPlayer, calls, manager, playlist, state };
}

test('successful Buffer and media seeks notify harmony without a track boundary', async () => {
  await withAudioContextGlobals({}, async () => {
    const harness = createHarness();
    const { manager, audioManager, audioContext, audioPlayer } = harness;
    const messages = [];
    audioManager.workletNode.port = { postMessage: message => messages.push(message) };
    try {
      await manager.seekBufferSource(2);
      assert.equal(messages.length, 0, 'A missing buffer does not notify');
      manager.currentBuffer = { duration: 20 };
      manager.stopCurrentPlayback = async () => {};
      await manager.seekBufferSource(2);
      const expected = { type: 'streamBoundary', harmonyFrame: Math.round(audioContext.currentTime * audioContext.sampleRate) };
      assert.deepEqual(messages.splice(0), [expected]);

      const element = audioPlayer.audioElement = Object.assign(new EventTarget(), {
        duration: 20, currentTime: 0, seeking: true, pause() {}
      });
      await manager.seekAudioElement(4);
      await manager.seekAudioElement(6);
      element.dispatchEvent(new Event('seeked'));
      assert.equal(messages.length, 0, 'An older seeked event while seeking does not notify');
      element.seeking = false;
      element.dispatchEvent(new Event('seeked'));
      assert.deepEqual(messages.splice(0), [expected]);
      element.dispatchEvent(new Event('seeked'));
      assert.equal(messages.length, 0, 'The completed seek cannot fire a second time');

      element.seeking = true;
      await manager.seekAudioElement(7);
      Object.defineProperty(element, 'currentTime', {
        configurable: true, set() { throw new Error('seek failed'); }
      });
      await assert.rejects(manager.seekAudioElement(8), /seek failed/);
      element.seeking = false;
      element.dispatchEvent(new Event('seeked'));
      assert.equal(messages.length, 0, 'Failed replacement and discarded seek do not notify');
    } finally {
      manager.disconnect();
    }
  });
});

test('media harmony seek survives pause and is cancelled by stop, source replacement or disconnect', async () => {
  await withAudioContextGlobals({}, async () => {
    const element = Object.assign(new EventTarget(), {
      duration: 20, currentTime: 0, seeking: true, paused: false,
      pause() { this.paused = true; }
    });
    const harness = createHarness({ playbackMode: 'audioElement', audioElement: element, isPlaying: true });
    const { manager, audioManager, audioPlayer, audioContext } = harness;
    const messages = [];
    audioManager.workletNode.port = { postMessage: message => messages.push(message) };
    const expected = { type: 'streamBoundary', harmonyFrame: Math.round(audioContext.currentTime * audioContext.sampleRate) };
    const finishSeek = () => {
      element.seeking = false;
      element.dispatchEvent(new Event('seeked'));
    };
    try {
      await manager.seekAudioElement(3);
      const tokenBeforePause = manager.stopRequestToken;
      await manager.pause();
      assert.notEqual(manager.stopRequestToken, tokenBeforePause);
      finishSeek();
      assert.deepEqual(messages.splice(0), [expected]);

      element.seeking = true;
      await manager.seekAudioElement(5);
      await manager.stop();
      finishSeek();
      assert.equal(messages.length, 0, 'Stop cancels the pending seek');

      element.seeking = true;
      await manager.seekAudioElement(7);
      manager.setAudioElementSource(element, 'replacement.wav');
      finishSeek();
      assert.equal(messages.length, 0, 'Replacing the same element source cancels the pending seek');

      element.seeking = true;
      await manager.seekAudioElement(8);
      manager.activeSourceGeneration++;
      finishSeek();
      assert.equal(messages.length, 0, 'A changed source generation rejects its queued completion');

      element.seeking = true;
      await manager.seekAudioElement(9);
      audioPlayer.audioElement = Object.assign(new EventTarget(), { pause() {} });
      finishSeek();
      assert.equal(messages.length, 0, 'Replacing the element rejects its queued completion');

      audioPlayer.audioElement = element;
      element.seeking = true;
      await manager.seekAudioElement(11);
      manager.disconnect();
      finishSeek();
      assert.equal(messages.length, 0, 'Disconnect cancels the pending seek');
    } finally {
      manager.disconnect();
    }
  });
});

function captureStreamBoundaries(harness) {
  const frames = [];
  harness.audioManager.workletNode.port = {
    postMessage(message) {
      if (message.type === 'streamBoundary' && Object.hasOwn(message, 'frame')) frames.push(message.frame);
    }
  };
  return frames;
}

test('finite buffer EOF is announced exactly before a delayed final-track callback', async () => {
  await withAudioContextGlobals({}, async () => {
    const { audioContext, audioManager, audioPlayer, manager, state } = createHarness();
    const calls = [];
    state.isStopped = false;
    state.isTransitioning = false;
    state.isPlaying = true;
    state.isPaused = false;
    state.playbackMode = 'bufferSource';
    manager.nextBuffer = null;
    manager.activeRegion = null;
    audioManager.workletNode.port = { postMessage: message => calls.push(message) };
    audioPlayer.playbackManager.onTrackEnded = () => calls.push('stopped');
    manager.currentBufferSource = {};
    manager.bufferStartTime = audioContext.currentTime;
    manager.bufferDuration = 11026 / audioContext.sampleRate;
    const endFrame = Math.round(manager.bufferStartTime * audioContext.sampleRate) + 11026;
    manager.setupBufferMonitoring();
    manager.notifyStreamBoundary(null);
    audioContext.currentTime += manager.bufferDuration + 0.1;
    manager.handleTrackEnded();
    manager.cancelFiniteStreamEnd();
    manager.clearBufferMonitoring();
    assert.deepEqual(calls, [
      { type: 'streamBoundary', endFrame },
      { type: 'streamBoundary', frame: null },
      'stopped'
    ]);
  });
});

test('a stale prepared automatic move still advances at track end', async () => {
  await withAudioContextGlobals({}, async () => {
    const { audioPlayer, manager, state } = createHarness();
    Object.assign(state, { isStopped: false, isTransitioning: false, isPlaying: true, playbackMode: 'midi' });
    manager.activeRegion = null;
    manager.nextBuffer = { buffer: null, automaticMovePlan: {} };
    const calls = [];
    audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent = () => false;
    audioPlayer.playbackManager.onTrackEnded = () => calls.push('advanced');
    manager.transitionPreparedAutomaticMove = () => calls.push('unexpectedTransition');
    manager.handleTrackEnded();
    assert.deepEqual(calls, ['advanced']);
    assert.equal(manager.nextBuffer, null);
  });
});

test('an automatic move that goes stale mid-transition hands the track end back unless superseded', async () => {
  for (const superseded of [false, true]) {
    await withAudioContextGlobals({}, async () => {
      const { audioPlayer, manager, playlist, state } = createHarness();
      Object.assign(state, { isStopped: false, isPlaying: true, playbackMode: 'midi' });
      const calls = [];
      let stale = false;
      const plan = {};
      audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent = () => !stale;
      audioPlayer.playbackManager.getAutomaticMoveStaleReason = () => (stale ? 'current-track' : null);
      audioPlayer.playbackManager.onTrackEnded = () => calls.push('advanced');
      manager.prepareTrackTransitionRequest = async () => {
        stale = true;
        if (superseded) manager.invalidatePendingTransitionRequests();
        return null;
      };
      assert.equal(await manager.transitionToNextTrack(playlist[1], 1, false, { buffer: null }, plan), false);
      assert.deepEqual(calls, superseded ? [] : ['advanced'], `superseded=${superseded}`);
      if (!superseded) assert.equal(state.isTransitioning, false);
    });
  }
});

test('rolling EOF uses the source anchor and finite-end cancellation preserves start reservations', async () => {
  await withAudioContextGlobals({}, async () => {
    const { audioContext, audioManager, manager, state } = createHarness();
    Object.assign(state, { isPlaying: true, isPaused: false, isStopped: false, playbackMode: 'rollingPcm' });
    const messages = [];
    audioManager.workletNode.port = { postMessage: message => messages.push(message) };
    manager.rollingTransport = {
      playing: true, anchorContextTime: audioContext.currentTime, anchorFrame: 100,
      metadata: { totalFrames: 11126, sampleRate: audioContext.sampleRate }
    };
    manager.announceFiniteStreamEnd();
    manager.notifyStreamBoundary(audioContext.currentTime + 1);
    manager.cancelFiniteStreamEnd();
    assert.deepEqual(messages, [
      { type: 'streamBoundary', endFrame: Math.round(audioContext.currentTime * audioContext.sampleRate) + 11026 },
      { type: 'streamBoundary', frame: Math.round((audioContext.currentTime + 1) * audioContext.sampleRate) },
      { type: 'streamBoundary', endFrame: null }
    ]);
  });
});

test('ordinary media EOF uses its playback-rate anchor before the ended callback', async () => {
  await withAudioContextGlobals({ audioElements: [{ paused: false, currentTime: 1, duration: 3 }] }, async () => {
    const audioElement = new Audio();
    audioElement.playbackRate = 2;
    const h = createHarness({ isPlaying: true, isStopped: false, playbackMode: 'audioElement', audioElement });
    const messages = [];
    h.audioManager.workletNode.port = { postMessage: message => messages.push(message) };
    h.manager.armRegionBoundaryTimer();
    assert.deepEqual(messages, [{ type: 'streamBoundary',
      endFrame: Math.round((h.audioContext.currentTime + 1) * h.audioContext.sampleRate) }]);
    h.audioContext.currentTime += 1.2;
    audioElement.currentTime = 3;
    h.manager.handleTrackEnded();
    assert.equal(messages.length, 1);
  });
});

for (const regionPlayback of [false, true]) {
  test(`${regionPlayback ? 'region' : 'ordinary'} media waiting cancels EOF until actual playing reanchors it`, async () => {
    await withAudioContextGlobals({ audioElements: [{ paused: false, currentTime: 5, duration: 10 }] }, async () => {
      const audioElement = new Audio();
      audioElement.playbackRate = 1;
      const track = { name: 'Waiting source', path: 'https://example.test/waiting.flac',
        ...(regionPlayback ? { startFrame: 0, endFrame: 750, durationSec: 10, physicalSourceKey: 'waiting' } : {}) };
      const h = createHarness({ currentTrack: track, playlist: [track], currentTrackIndex: 0,
        isPlaying: true, isStopped: false, playbackMode: 'audioElement', audioElement });
      h.audioContext.currentTime = 100;
      h.manager.activeSourceGeneration = 1;
      if (regionPlayback) h.manager.setValidatedActiveRegion(track, 1);
      const messages = [];
      h.audioManager.workletNode.port = { postMessage: message => messages.push(message) };
      h.manager.setupEventHandlers();
      h.manager.armRegionBoundaryTimer();
      h.manager.notifyStreamBoundary(110);
      const rate = h.audioContext.sampleRate;
      assert.deepEqual(messages, [
        { type: 'streamBoundary', endFrame: 105 * rate },
        { type: 'streamBoundary', frame: 110 * rate }
      ]);

      h.audioContext.currentTime = 103;
      audioElement.currentTime = 8;
      audioElement.dispatch('waiting');
      assert.deepEqual(messages.at(-1), { type: 'streamBoundary', endFrame: null });
      assert.equal(h.manager.regionBoundaryTimer, null);

      h.audioContext.currentTime = 105;
      audioElement.dispatch('timeupdate');
      audioElement.dispatch('ratechange');
      h.manager.armRegionBoundaryTimer();
      h.manager.announceFiniteStreamEnd();
      assert.equal(messages.length, 3, 'timer and other rearm callers cannot restore EOF while media is waiting');
      assert.equal(h.manager.regionBoundaryTimer, null);

      audioElement.dispatch('playing');
      assert.deepEqual(messages.at(-1), { type: 'streamBoundary', endFrame: 107 * rate });
      assert.equal(messages.filter(message => Object.hasOwn(message, 'frame')).length, 1,
        'waiting and playing must preserve the independent start reservation');
      if (regionPlayback) assert.notEqual(h.manager.regionBoundaryTimer, null);

      audioElement.dispatch('waiting');
      h.manager.removeAudioElementEventHandlers(audioElement);
      assert.equal(h.manager.waitingAudioElement, null);
      assert.equal(audioElement.listeners.get('waiting').length, 0);
      assert.equal(audioElement.listeners.get('playing').length, 0);
      h.manager.clearRegionBoundaryTimer();
    });
  });
}

for (const nextKind of ['final', 'noncontiguous', 'contiguous']) {
  test(`${nextKind} region retains its preannounced EOF without a late duplicate`, async () => {
    await withAudioContextGlobals({ audioElements: [{ paused: false, currentTime: 0.5, duration: 3 }] }, async () => {
      const track = { name: 'Region', path: 'https://example.test/album.flac', startFrame: 0,
        endFrame: 75, durationSec: 1, physicalSourceKey: 'album' };
      const nextTrack = { ...track, name: 'Next', startFrame: nextKind === 'contiguous' ? 75 : 150,
        endFrame: nextKind === 'contiguous' ? 150 : 225 };
      const audioElement = new Audio();
      audioElement.playbackRate = 1;
      const h = createHarness({ currentTrack: track, playlist: [track], currentTrackIndex: 0,
        isPlaying: true, isStopped: false, playbackMode: 'audioElement', audioElement });
      h.manager.activeSourceGeneration = 1;
      h.manager.sourceGenerationSequence = 1;
      const active = h.manager.setValidatedActiveRegion(track, 1);
      const messages = [];
      h.audioManager.workletNode.port = { postMessage: message => messages.push(message) };
      const plan = nextKind === 'final' ? null : { nextTrack, nextOrdinal: 1, preparedRequest: {} };
      active.transportPlan = plan;
      h.audioPlayer.playbackManager.isPlannedRegionMoveCurrent = value => value === plan && plan !== null;
      h.audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent = value => value === plan && plan !== null;
      h.audioPlayer.playbackManager.commitPlannedRegionMove = () => true;
      h.manager.prepareRegionTransportPlan = () => {};
      h.manager.transitionPreparedAutomaticMove = () => true;
      h.manager.armRegionBoundaryTimer();
      const expectedEnd = Math.round((h.audioContext.currentTime + 0.5) * h.audioContext.sampleRate);
      assert.deepEqual(messages, [{ type: 'streamBoundary', endFrame: expectedEnd }]);
      audioElement.currentTime = 1.1;
      h.audioContext.currentTime += 0.6;
      assert.equal(h.manager.commitRegionBoundary(1), true);
      assert.equal(messages.some(message => Object.hasOwn(message, 'frame')), false);
      assert.equal(messages.filter(message => message.endFrame === expectedEnd).length, 1);
      if (nextKind === 'contiguous') assert.equal(messages.length, 2, 'the next region gets its own finite end');
      else assert.equal(messages.length, 1);
      h.manager.clearRegionBoundaryTimer();
    });
  });
}

test('track starts and cancelled reservations reach both active A/B pipelines', async () => {
  await withAudioContextGlobals({}, async () => {
    const { audioContext, audioManager, manager } = createHarness();
    const primary = [];
    const parallel = [];
    audioManager.workletNode.port = { postMessage: message => primary.push(message) };
    audioManager._parallelWorkletB = { port: { postMessage: message => parallel.push(message) } };
    audioManager._parallelActive = true;

    manager.notifyStreamBoundary();
    manager.notifyStreamBoundary(12.5);
    manager.notifyStreamBoundary(null);
    const expected = [
      { type: 'streamBoundary', frame: Math.round(audioContext.currentTime * audioContext.sampleRate) },
      { type: 'streamBoundary', frame: Math.round(12.5 * audioContext.sampleRate) },
      { type: 'streamBoundary', frame: null }
    ];
    assert.deepEqual(primary, expected);
    assert.deepEqual(parallel, expected, 'the parallel pipeline must reset on the same track boundary');

    audioManager._parallelActive = false;
    manager.notifyStreamBoundary(13);
    assert.deepEqual(primary.at(-1), { type: 'streamBoundary', frame: Math.round(13 * audioContext.sampleRate) });
    assert.equal(primary.length, 4);
    assert.equal(parallel.length, 3, 'an inactive parallel pipeline must receive no further boundaries');
  });
});

function installMaterializedPlaybackManager(harness, tracks = harness.playlist) {
  const playbackManager = new PlaybackManager(harness.audioPlayer);
  const entries = tracks.map(track => playbackManager.createTrackEntry(track));
  playbackManager.playlist = entries;
  playbackManager.originalPlaylist = entries.map(track => playbackManager.createOriginalTrackEntry(track));
  playbackManager.syncMaterializedSequence();
  harness.audioPlayer.contextManager = harness.manager;
  harness.audioPlayer.playbackManager = playbackManager;
  harness.state.currentTrack = entries[harness.state.currentTrackIndex] ?? null;
  return { playbackManager, entries };
}

for (const backend of ['buffer', 'media']) {
  for (const action of ['cancel', 'undo']) {
    for (const paused of [false, true]) {
      test(`Library Play ${action} restores ${paused ? 'paused' : 'playing'} ${backend} playback at its saved position`, async () => {
        await withAudioContextGlobals({}, async ({ calls, intervals }) => {
          const before = { name: 'Before', file: new FakeFile('before.wav') };
          const next = { name: 'New', file: new FakeFile('new.wav') };
          const harness = createHarness({ calls, playlist: [before], isStopped: true });
          harness.audioPlayer.gaplessPlayback = backend === 'buffer';
          const { playbackManager, entries } = installMaterializedPlaybackManager(harness, [before]);
          try {
            await harness.manager.loadTrack(entries[0], 0);
            await harness.manager.play();
            if (backend === 'buffer') harness.audioContext.currentTime += 7;
            else harness.audioPlayer.audioElement.currentTime = 7;
            for (const callback of intervals.values()) callback();
            if (backend === 'media') harness.audioPlayer.audioElement.dispatch('timeupdate');
            if (paused) await harness.manager.pause();
            assert.equal(harness.state.currentTrackPosition, 7);

            const service = {
              async start() {
                return { operationId: 'new-queue', provisionalEntry: {
                  entryInstanceId: 'new-entry', libraryTrackId: 'new-track', ...next
                } };
              }
            };
            const receipt = await playbackManager.startBulkPlay({
              selectionDescriptor: { mode: 'all', contextToken: 'test', exclusions: [] },
              service
            });
            assert.equal(receipt.accepted, true);
            assert.equal(harness.state.currentTrack.name, 'New');

            if (action === 'cancel') {
              assert.deepEqual(await playbackManager.cancelBulkPlay('new-queue'), {
                accepted: true, phase: 'cancelled'
              });
            } else {
              const firstEntry = {
                entryInstanceId: playbackManager.activeBulkPlay.provisionalEntryInstanceId,
                trackUid: 'new-track', title: 'New'
              };
              const sequence = new CatalogSequence({
                sequenceId: 'published', itemCount: 1,
                async readPage() { return { rows: [firstEntry] }; },
                async resolveSource() { return { file: next.file }; }
              });
              await playbackManager.commitCatalogDestination({
                operationId: 'new-queue', operationKind: 'play', sequence,
                currentOrdinal: 0, firstEntry
              });
              assert.equal(playbackManager.canUndoSessionTransport(), true);
              assert.deepEqual(await playbackManager.undoSessionTransport(), { kind: 'published' });
            }

            assert.equal(harness.state.currentTrack.entryInstanceId, entries[0].entryInstanceId);
            assert.equal(harness.state.currentTrackPosition, 7);
            assert.equal(harness.state.isPlaying, !paused);
            assert.equal(harness.state.isPaused, paused);
            assert.equal(harness.state.isStopped, false);
            if (paused) assert.equal(await harness.manager.play(), true);
            if (backend === 'buffer') {
              const start = calls.filter(call => call[0] === 'node.start' &&
                call[1].startsWith('bufferSource')).at(-1);
              assert.equal(start[3], 7);
            } else {
              assert.equal(harness.audioPlayer.audioElement.currentTime, 7);
              assert.equal(harness.audioPlayer.audioElement.paused, false);
            }
          } finally {
            harness.manager.disconnect();
            playbackManager.dispose();
          }
        });
      });
    }
  }
}

test('Library Play cancel prepares paused rolling playback at the saved frame before resuming', async () => {
  await withAudioContextGlobals({ Worker: class {}, AudioDecoder: class {} }, async ({ calls }) => {
    const before = {
      name: 'Before.wav', file: new Blob([new Uint8Array([1])], { type: 'audio/wav' }),
      durationSec: 200, sampleRate: 48000, channelCount: 2
    };
    const harness = createHarness({ calls, playlist: [before], isStopped: true });
    const { playbackManager, entries } = installMaterializedPlaybackManager(harness, [before]);
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    harness.manager.rollingEnabledMatrix = [{
      host: 'unknown', format: 'wav', sampleRate: 48000, channelCount: 2,
      lifecycle: 'foreground', containerMimeType: 'audio/wav', codec: 'pcm-s16',
      decoderConfigCodec: 'pcm-s16', profileId: DEFAULT_ROLLING_PCM_PROFILE_ID, enabled: true
    }];
    const preparations = [];
    const activations = [];
    harness.manager.createRollingPcmTransport = () => ({
      sourceNode: createNode(calls, 'restored-rolling-bus'),
      prepared: true, failed: false, disposed: false, positionFrame: 0, metadata: null,
      get currentTime() { return this.positionFrame / 48000; },
      async prepare(_source, { startTimeSec }) {
        preparations.push(startTimeSec);
        this.positionFrame = Math.round((startTimeSec ?? 0) * 48000);
        this.metadata = {
          durationSec: 200, sourceSampleRate: 48000, outputSampleRate: 48000,
          sampleRate: 48000, channelCount: 2, totalFrames: 9_600_000,
          containerMimeType: 'audio/wav', codec: 'pcm-s16', decoderConfigCodec: 'pcm-s16',
          decoderConfigVerified: true
        };
        return this.metadata;
      },
      canPromoteReservation() { return true; },
      promoteReservation() { return true; },
      activate({ frame }) { activations.push(frame); return true; },
      async pause() {},
      async dispose() { this.disposed = true; }
    });
    try {
      assert.equal(await harness.manager.loadTrack(entries[0], 0), true);
      assert.equal(harness.state.playbackMode, 'rollingPcm');
      assert.equal(await harness.manager.play(), true);
      harness.manager.rollingTransport.positionFrame = 7 * 48000;
      await harness.manager.pause();
      assert.equal(harness.state.currentTrackPosition, 7);

      const receipt = await playbackManager.startBulkPlay({
        selectionDescriptor: { mode: 'all', contextToken: 'test', exclusions: [] },
        service: { async start() { return {
          operationId: 'rolling-replacement', provisionalEntry: {
            entryInstanceId: 'new-entry', libraryTrackId: 'new-track',
            name: 'New', file: new FakeFile('new.wav')
          }
        }; } }
      });
      assert.equal(receipt.accepted, true);
      const activationCount = activations.length;
      await playbackManager.cancelBulkPlay('rolling-replacement');

      assert.equal(preparations.at(-1), 7);
      assert.equal(harness.state.currentTrack.entryInstanceId, entries[0].entryInstanceId);
      assert.equal(harness.state.playbackMode, 'rollingPcm');
      assert.equal(harness.state.currentTrackPosition, 7);
      assert.equal(harness.state.isPaused, true);
      assert.equal(harness.state.isPlaying, false);
      assert.equal(harness.state.isStopped, false);
      assert.equal(activations.length, activationCount);
      assert.equal(harness.manager.rollingTransport.positionFrame, 7 * 48000);
      assert.equal(await harness.manager.play(), true);
      assert.equal(activations.at(-1), 7 * 48000);
    } finally {
      harness.manager.disconnect();
      playbackManager.dispose();
    }
  });
});

test('playback speed selects media and applies rates and pitch preference before play and adoption', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'Speed', path: '/speed.wav' };
    const harness = createHarness({ calls, currentTrack: track, state: { playbackSpeed: 1.5, preservePitch: false } });
    const descriptor = harness.manager.createPlaybackSourceDescriptor(track);
    const record = harness.manager.createPlaybackDecisionRecord(track, descriptor);
    assert.equal(record.committedMode, 'media');
    assert.equal(record.decision.reason, 'gapless-disabled-media');
    let releasePlay;
    const candidate = new Audio();
    candidate.play = () => {
      assert.equal(candidate.playbackRate, 1.5);
      assert.equal(candidate.defaultPlaybackRate, 1.5);
      assert.equal(candidate.preservesPitch, false);
      assert.equal(candidate.webkitPreservesPitch, false);
      return new Promise(resolve => { releasePlay = resolve; });
    };
    const starting = harness.manager.startMediaElementPlayback(candidate);
    releasePlay();
    await starting.finished;
    starting.dispose();

    let releaseCandidatePlay;
    FakeAudioElement.nextOptions.push({
      playPromise: new Promise(resolve => { releaseCandidatePlay = resolve; })
    });
    const transitioning = harness.manager.transitionToNextTrack(track, 0);
    const adopting = await waitForPendingMediaStartCandidate();
    assert.equal(adopting.playbackRate, 1.5);
    assert.equal(adopting.preservesPitch, false);
    harness.state.playbackSpeed = 3;
    harness.state.preservePitch = true;
    harness.manager.applyPlaybackSpeed();
    releaseCandidatePlay();
    assert.equal(await transitioning, true);
    assert.equal(harness.audioPlayer.audioElement, adopting);
    assert.equal(adopting.playbackRate, 3);
    assert.equal(adopting.defaultPlaybackRate, 3);
    assert.equal(adopting.preservesPitch, true);
    assert.equal(adopting.webkitPreservesPitch, true);
  });
});

test('speed changes stop the old buffer before media readiness and preserve position and latest pause', async () => {
  for (const pauseDuringSwitch of [false, true]) {
    await withAudioContextGlobals({ audioElements: [{ readyState: 0 }] }, async ({ calls }) => {
      const track = { name: 'Speed', path: '/speed.wav' };
      const harness = createHarness({ calls, currentTrack: track, isPlaying: true });
      harness.manager.currentBuffer = { duration: 20 };
      harness.manager.currentBufferSource = createNode(calls, 'old-speed-buffer');
      harness.manager.bufferStartTime = 6;
      harness.manager.bufferDuration = 20;
      const operations = observePlaybackRebinds(harness.manager);
      harness.state.playbackSpeed = 2;
      harness.manager.applyPlaybackSpeed();
      assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === 'old-speed-buffer'), true);
      assert.equal(harness.manager.currentBufferSource, null);
      assert.equal(operations.length, 1);
      await flushMicrotasks();
      const candidate = FakeAudioElement.instances.at(-1);
      assert.ok(candidate);
      if (pauseDuringSwitch) await harness.manager.pause();
      candidate.readyState = 1;
      candidate.dispatch('loadedmetadata');
      await operations[0];
      assert.equal(harness.state.playbackMode, 'audioElement');
      assert.equal(harness.state.currentTrackPosition, 4);
      assert.equal(candidate.currentTime, 4);
      assert.equal(candidate.paused, pauseDuringSwitch);
      assert.equal(harness.state.isPlaying, !pauseDuringSwitch);
      assert.equal(candidate.playbackRate, 2);
      assert.equal(operations.length, 1);
      harness.state.playbackSpeed = 1;
      harness.manager.applyPlaybackSpeed();
      assert.equal(candidate.playbackRate, 1);
      assert.equal(harness.state.playbackMode, 'audioElement');
      assert.equal(operations.length, 1);
    });
  }
});

test('iOS Files playback switches from native PCM to a processing media source once when speed changes', async () => {
  await withAudioContextGlobals({ Worker: class {} }, async ({ calls }) => {
    const mediaUrl = 'http://127.0.0.1:18765/media?uri=content%3A%2F%2Feffetune-ios%2Ftree%2Fmusic%2Fsong.wav';
    const file = new FakeFile('song.wav');
    file.mediaSource = mediaUrl;
    const track = { name: file.name, file };
    const { manager, audioPlayer, state } = createHarness({
      calls, playlist: [track], currentTrack: track, isPlaying: true, playbackMode: 'rollingPcm',
      audioManager: { isIOSCoreAudio: true, filePlayback: { available: true } }
    });
    audioPlayer.gaplessPlayback = false;
    let preparations = 0;
    manager.createRollingPcmTransport = () => ({
      currentTime: 4,
      async prepare() {
        preparations++;
        return { decoderConfigVerified: true, codec: 'pcm-s16', sampleRate: 48000, channelCount: 2, durationSec: 20 };
      },
      async dispose() {}
    });
    const descriptor = manager.createPlaybackSourceDescriptor(track);
    const record = await manager.preparePlaybackDecisionRecord(track, descriptor);
    assert.equal(record.committedMode, 'rolling');
    manager.currentPlaybackDecision = record;
    manager.rollingTransport = record.rollingTransport;
    const operations = observePlaybackRebinds(manager);
    Object.assign(state, { playbackSpeed: 1.5, preservePitch: false });
    manager.applyPlaybackSpeed();
    await operations[0];
    assert.equal(preparations, 1);
    assert.equal(state.playbackMode, 'audioElement');
    assert.equal(audioPlayer.audioElement.src, mediaUrl);
    assert.equal(audioPlayer.audioElement.playbackRate, 1.5);
    assert.equal(audioPlayer.audioElement.preservesPitch, false);
    assert.equal(audioPlayer.audioElement.currentTime, 4);
    assert.equal(state.isPlaying, true);
    assert.ok(manager.mediaSource);
    manager.convergePlaybackSpeedBackend();
    assert.equal(operations.length, 1);
    manager.disconnect();
  });
});

test('iOS remote PCM keeps its required native transport and displays its supported speed', async () => {
  await withAudioContextGlobals({ Worker: class {} }, async ({ calls }) => {
    const track = { name: 'Remote song', mediaSource: 'http://127.0.0.1:18765/upnp-media?id=track' };
    const harness = createHarness({
      calls, playlist: [track], noUi: true, isPlaying: true, playbackMode: 'rollingPcm',
      state: { playbackSpeed: 1 },
      audioManager: { isIOSCoreAudio: true, filePlayback: { available: true } }
    });
    const { manager, audioPlayer, state } = harness;
    const { playbackManager } = installMaterializedPlaybackManager(harness);
    audioPlayer.applyPlaybackSpeed = AudioPlayer.prototype.applyPlaybackSpeed;
    manager.currentPlaybackDecision = manager.createPlaybackDecisionRecord(state.currentTrack,
      manager.createPlaybackSourceDescriptor(state.currentTrack));
    assert.equal(manager.currentPlaybackDecision.iosRemoteFile, true);
    manager.rebindCurrentPlayback = () => assert.fail('remote PCM must keep its native transport');
    assert.equal(playbackManager.setPlaybackSpeed(1.5), false);
    assert.equal(state.playbackSpeed, 1);
    assert.equal(state.playbackMode, 'rollingPcm');
    assert.equal(state.isPlaying, true);
    manager.disconnect();
    playbackManager.dispose();
  });
});

test('a speed change invalidates a buffer Play awaiting its activation stage', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'Staged speed', path: '/staged-speed.wav' };
    let releaseStage;
    const harness = createHarness({ calls, currentTrack: track, isPaused: true, currentTrackPosition: 3 });
    harness.manager.currentBuffer = { duration: 20 };
    harness.manager.stagePlaybackActivation = () => new Promise(resolve => { releaseStage = resolve; });
    const playing = harness.manager.playBufferSource();
    const operations = observePlaybackRebinds(harness.manager);
    harness.state.playbackSpeed = 2;
    harness.manager.applyPlaybackSpeed();
    await operations[0];
    releaseStage(null);
    assert.equal(await playing, false);
    assert.equal(calls.some(call => call[0] === 'audioContext.createBufferSource'), false);
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.state.isPaused, true);
    assert.equal(harness.audioPlayer.audioElement.paused, true);
    assert.equal(harness.audioPlayer.audioElement.currentTime, 3);
  });
});

test('speed changes discard partial-decode reuse and do not retry a failed media rebind', async () => {
  for (const failMedia of [false, true]) {
    await withAudioContextGlobals({}, async ({ calls }) => {
      const track = { name: 'Partial speed', path: '/partial-speed.flac' };
      const harness = createHarness({ calls, currentTrack: track, isPaused: true, currentTrackPosition: 3 });
      harness.manager.currentBuffer = { duration: 20 };
      harness.manager.currentPlaybackDecision = {
        playableTrack: track,
        partialDecodeFallbackAdmission: {},
        committedMode: 'buffer'
      };
      harness.manager.prepareTrackBuffer = () => { throw new Error('speed must not decode'); };
      if (failMedia) harness.manager.prepareMediaTransitionCandidate = async () => null;
      const operations = observePlaybackRebinds(harness.manager);
      harness.state.playbackSpeed = 2;
      harness.manager.applyPlaybackSpeed();
      await operations[0];
      await flushMicrotasks();
      assert.equal(operations.length, 1);
      assert.equal(harness.manager.activeGraphRebuildRequest, null);
      assert.equal(harness.state.isPaused, true);
      assert.equal(harness.state.isTransitioning, false);
      assert.equal(harness.state.currentTrackPosition, 3);
      if (!failMedia) assert.equal(harness.state.playbackMode, 'audioElement');
    });
  }
});

test('speed changes wait for a stale 1x load or transition decision to settle before switching', async () => {
  for (const operation of ['loadTrack', 'transitionToNextTrack']) {
    await withAudioContextGlobals({}, async ({ calls }) => {
      const track = { name: 'Loaded speed', file: new FakeFile('loaded-speed.wav') };
      const harness = createHarness({ calls, currentTrack: track, isPaused: true });
      const prepare = harness.manager.prepareTrackTransitionRequest.bind(harness.manager);
      let releasePreparation;
      harness.manager.prepareTrackTransitionRequest = async (...args) => {
        const prepared = await prepare(...args);
        await new Promise(resolve => { releasePreparation = resolve; });
        return prepared;
      };
      const operations = observePlaybackRebinds(harness.manager);
      const loading = harness.manager[operation](track, 0);
      for (let attempt = 0; attempt < 20; attempt++) {
        if (releasePreparation) break;
        await flushMicrotasks();
      }
      assert.ok(releasePreparation);
      const owner = operation === 'loadTrack'
        ? harness.manager.activeLoadRequest : harness.manager.activeTransitionRequest;
      harness.state.playbackSpeed = 2;
      harness.manager.applyPlaybackSpeed();
      assert.equal(operations.length, 0);
      assert.equal(operation === 'loadTrack'
        ? harness.manager.activeLoadRequest : harness.manager.activeTransitionRequest, owner);
      releasePreparation();
      assert.equal(await loading, true);
      assert.equal(operations.length, 1);
      await operations[0];
      assert.equal(harness.state.playbackMode, 'audioElement');
      assert.equal(harness.audioPlayer.audioElement.playbackRate, 2);
    });
  }
});

test('Pause and Stop take over pending speed convergence when cancelling a load or transition', async () => {
  for (const operation of ['loadTrack', 'transitionToNextTrack']) {
    for (const command of ['pause', 'stop']) {
      await withAudioContextGlobals({}, async ({ calls }) => {
        const track = { name: 'Retained', file: new FakeFile('retained.wav') };
        const harness = createHarness({ calls, currentTrack: track, isPlaying: true });
        harness.manager.currentBuffer = { duration: 20 };
        harness.manager.currentBufferSource = createNode(calls, 'retained-buffer');
        harness.manager.bufferStartTime = 6;
        harness.manager.bufferDuration = 20;
        let releasePreparation;
        harness.manager.prepareTrackTransitionRequest = () => new Promise(resolve => {
          releasePreparation = resolve;
        });
        const operations = observePlaybackRebinds(harness.manager);
        const loading = harness.manager[operation]({ name: 'Next', path: '/next.wav' }, 1);
        assert.ok(releasePreparation);
        harness.state.playbackSpeed = 2;
        harness.manager.applyPlaybackSpeed();
        assert.equal(operations.length, 0);
        await harness.manager[command]();
        releasePreparation(null);
        assert.equal(await loading, false);
        assert.equal(operations.length, 1, `${operation} cancelled by ${command}`);
        await operations[0];
        assert.equal(harness.state.currentTrack, track);
        assert.equal(harness.state.playbackMode, 'audioElement');
        assert.equal(harness.state.currentTrackPosition, command === 'stop' ? 0 : 4);
        assert.equal(harness.state.isPaused, command === 'pause');
        assert.equal(harness.state.isStopped, command === 'stop');
        assert.equal(harness.audioPlayer.audioElement.paused, true);
        assert.equal(await harness.manager.play(), true);
        assert.equal(harness.audioPlayer.audioElement.playbackRate, 2);
        assert.equal(harness.state.isPlaying, true);
      });
    }
  }
});

test('Pause and Stop take over pending speed convergence when cancelling a rolling seek', async () => {
  for (const command of ['pause', 'stop']) {
    await withAudioContextGlobals({}, async ({ calls }) => {
      const track = { name: 'Rolling', file: new FakeFile('rolling.wav') };
      const harness = createHarness({ calls, currentTrack: track, playbackMode: 'rollingPcm', isPlaying: true });
      let releaseSeek;
      const transport = {
        metadata: { durationSec: 20, sampleRate: 48000 },
        currentTime: 4,
        playing: true,
        async pause() { this.playing = false; },
        async dispose() { this.disposed = true; },
        seek() { return new Promise(resolve => { releaseSeek = resolve; }); }
      };
      harness.manager.rollingTransport = transport;
      const operations = observePlaybackRebinds(harness.manager);
      const seeking = harness.manager.seekRollingPcm(6);
      await flushMicrotasks();
      harness.state.playbackSpeed = 2;
      harness.manager.applyPlaybackSpeed();
      assert.equal(operations.length, 0);
      await harness.manager[command]();
      releaseSeek(false);
      await seeking;
      assert.equal(operations.length, 1, command);
      await operations[0];
      assert.equal(transport.disposed, true);
      assert.equal(harness.state.playbackMode, 'audioElement');
      assert.equal(harness.state.currentTrackPosition, command === 'stop' ? 0 : 4);
      assert.equal(harness.state.isPaused, command === 'pause');
      assert.equal(harness.state.isStopped, command === 'stop');
      assert.equal(await harness.manager.play(), true);
      assert.equal(harness.audioPlayer.audioElement.playbackRate, 2);
      assert.equal(harness.state.isPlaying, true);
    });
  }
});

test('speed convergence after rolling seek captures the adopted position', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'Rolling speed', path: '/rolling-speed.wav' };
    const harness = createHarness({ calls, currentTrack: track, playbackMode: 'rollingPcm', isPaused: true });
    let releaseSeek;
    const transport = {
      metadata: { durationSec: 20, sampleRate: 48000 },
      currentTime: 2,
      playing: false,
      async dispose() { this.disposed = true; },
      seek() { return new Promise(resolve => { releaseSeek = resolve; }); }
    };
    harness.manager.rollingTransport = transport;
    const operations = observePlaybackRebinds(harness.manager);
    const seeking = harness.manager.seekRollingPcm(6);
    await flushMicrotasks();
    harness.state.playbackSpeed = 2;
    harness.manager.applyPlaybackSpeed();
    assert.equal(operations.length, 0);
    transport.currentTime = 6;
    releaseSeek({ adoptedFrame: 6 * 48000 });
    await seeking;
    assert.equal(operations.length, 1);
    await operations[0];
    assert.equal(transport.disposed, true);
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.audioPlayer.audioElement.currentTime, 6);
    assert.equal(harness.state.isPaused, true);
  });
});

test('a speed change during graph buffer preparation converges only after the graph commits', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'Rebuilt speed', file: new FakeFile('rebuilt-speed.wav') };
    const harness = createHarness({ calls, currentTrack: track, isPaused: true, currentTrackPosition: 3 });
    let releaseBuffer;
    harness.manager.prepareTrackBuffer = () => new Promise(resolve => { releaseBuffer = resolve; });
    const operations = observePlaybackRebinds(harness.manager);
    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    assert.ok(releaseBuffer);
    harness.state.playbackSpeed = 2;
    harness.manager.applyPlaybackSpeed();
    assert.equal(operations.length, 1);
    releaseBuffer({ duration: 20 });
    await rebuilding;
    assert.equal(operations.length, 2);
    await operations[1];
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.audioPlayer.audioElement.currentTime, 3);
    assert.equal(harness.audioPlayer.audioElement.playbackRate, 2);
    assert.equal(harness.state.isPaused, true);
  });
});

test('a failed load still converges the retained buffer after a speed change', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'Retained speed', file: new FakeFile('retained-speed.wav') };
    const harness = createHarness({ calls, currentTrack: track, isPaused: true, currentTrackPosition: 3 });
    harness.manager.currentBuffer = { duration: 20 };
    let rejectPreparation;
    harness.manager.prepareTrackTransitionRequest = () => new Promise((resolve, reject) => {
      rejectPreparation = reject;
    });
    const operations = observePlaybackRebinds(harness.manager);
    const loading = harness.manager.loadTrack({ name: 'Other', path: '/other.wav' }, 1);
    harness.state.playbackSpeed = 2;
    harness.manager.applyPlaybackSpeed();
    assert.equal(operations.length, 0);
    rejectPreparation(new Error('track unavailable'));
    assert.equal(await loading, false);
    assert.equal(operations.length, 1);
    await operations[0];
    assert.equal(harness.state.currentTrack, track);
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.audioPlayer.audioElement.currentTime, 3);
  });
});

function observePlaybackRebinds(manager) {
  const rebind = manager.rebindCurrentPlayback.bind(manager);
  const operations = [];
  manager.rebindCurrentPlayback = options => {
    const operation = rebind(options);
    operations.push(operation);
    return operation;
  };
  return operations;
}

function runTimers(timers) {
  timers.splice(0).forEach(timer => timer.fn());
}

function setPreparedNextBuffer(manager, track, buffer, targetIndex = null) {
  const request = manager.beginNextBufferRequest(track, targetIndex);
  manager.nextBuffer = {
    buffer,
    track,
    targetIndex: request.targetIndex,
    requestToken: request.token
  };
}

function setConnectedMediaSource(harness, name = 'mediaSource') {
  const source = createNode(harness.calls, name);
  harness.manager.mediaSource = source;
  harness.manager.mediaSourceGeneration++;
  return source;
}

test('playback resume kind follows the mixed-input preference', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const harness = createHarness({
      calls,
      audioManager: {
        powerPolicyController: {
          enabled: true,
          async ensureActive(kind) {
            calls.push(['ensureActive', kind]);
          }
        }
      }
    });

    await harness.manager.resumePlaybackAudioContext();
    assert.deepEqual(calls.filter(call => call[0] === 'ensureActive'), [
      ['ensureActive', 'mixed-play']
    ]);

    window.electronIntegration.audioPreferences.useInputWithPlayer = false;
    await harness.manager.resumePlaybackAudioContext();
    assert.deepEqual(calls.filter(call => call[0] === 'ensureActive'), [
      ['ensureActive', 'mixed-play'],
      ['ensureActive', 'player-only-play']
    ]);
  });
});

test('automatic playback checks context continuity without entering the gesture resume path', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const harness = createHarness({
      calls,
      audioManager: {
        powerPolicyController: {
          enabled: true,
          async ensureActive() {
            calls.push(['unexpectedGestureResume']);
            return true;
          },
          async ensureActiveForAutomaticPlayback() {
            calls.push(['ensureActiveForAutomaticPlayback']);
            return false;
          }
        }
      }
    });

    assert.equal(await harness.manager.resumePlaybackAudioContext(false), false);
    assert.deepEqual(
      calls.filter(call => ['ensureActiveForAutomaticPlayback', 'unexpectedGestureResume'].includes(call[0])),
      [['ensureActiveForAutomaticPlayback']]
    );
  });
});

test('staged player activation waits for a pending automatic-monitoring command to reconcile the force-active lease', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    let finishReconcile;
    const reconcileBarrier = new Promise(resolve => { finishReconcile = resolve; });
    let released = false;
    let stageCallCount = 0;
    const powerPolicyController = {
      acquireLease(reason, options) {
        calls.push(['acquireLease', reason, options]);
        void this.requestReconcile(`lease-acquired:${reason}`);
        return () => {
          released = true;
          calls.push(['releaseLease']);
        };
      },
      requestReconcile(reason) {
        calls.push(['requestReconcile', reason]);
        return reconcileBarrier;
      }
    };
    const harness = createHarness({
      calls,
      audioManager: {
        powerPolicyController,
        isStagedAudioActivationEnabled: () => true,
        async stageAudioActivation(intent) {
          stageCallCount += 1;
          return { generation: 1, intent };
        }
      }
    });

    const staging = harness.manager.stagePlaybackActivation('buffer-source', 4, 2);
    await flushMicrotasks();

    assert.equal(stageCallCount, 0);
    assert.deepEqual(calls.filter(call => call[0] === 'requestReconcile'), [
      ['requestReconcile', 'lease-acquired:player-activation'],
      ['requestReconcile', 'player-activation-lease-barrier']
    ]);

    finishReconcile({ effectiveState: 'ACTIVE', processingDirective: 'full-process' });
    const stage = await staging;

    assert.equal(stageCallCount, 1);
    assert.equal(released, false);
    harness.manager.releasePlaybackActivationStage(stage);
    assert.equal(released, true);
  });
});

test('power source status reflects the current connected player source', () => {
  const connectedSources = new Set();
  const harness = createHarness({
    isPlaying: true,
    playbackMode: 'bufferSource',
    audioManager: {
      isSourceConnectedToPipeline(source) { return connectedSources.has(source); }
    }
  });
  const source = createNode(harness.calls, 'current-player-source');
  harness.manager.currentBufferSource = source;

  assert.deepEqual(harness.manager.getPowerSourceStatus(), {
    state: 'disconnected',
    sourcePresent: true
  });
  connectedSources.add(source);
  assert.deepEqual(harness.manager.getPowerSourceStatus(), {
    state: 'connected',
    sourcePresent: true
  });
  harness.state.isPlaying = false;
  harness.state.isPaused = true;
  assert.deepEqual(harness.manager.getPowerSourceStatus(), {
    state: 'not-required',
    sourcePresent: false
  });
});

test('core graph connections and source management preserve playback wiring', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const harness = createHarness({ calls });
    const { audioManager, manager } = harness;

    const silentGain = manager.createSilentGain();
    assert.equal(silentGain.gain.value, 0);
    manager.setManagedSourceNode(silentGain);
    assert.equal(audioManager.sourceNode, silentGain);
    assert.equal(audioManager.ioManager.sourceNode, silentGain);

    calls.length = 0;
    const centralSilent = createHarness({ calls });
    const runningSilentSource = createNode(calls, 'runningSilentSource');
    centralSilent.audioManager.ioManager.ensureSilentSourceFallback = () => {
      calls.push(['io.ensureSilentSourceFallback']);
      centralSilent.audioManager.ioManager.sourceNode = runningSilentSource;
      return runningSilentSource;
    };
    const maintainedSource = centralSilent.manager.createSilentGain();
    assert.equal(maintainedSource, runningSilentSource);
    assert.equal(calls.some(call => call[0] === 'io.ensureSilentSourceFallback'), true);
    assert.equal(calls.some(call => call[0] === 'connectSourceToPipeline' &&
      call[1] === 'runningSilentSource'), true);
    assert.equal(calls.some(call => call[0] === 'audioContext.createGain'), false);

    calls.length = 0;
    const centralBuffer = createNode(calls, 'centralBuffer');
    assert.equal(centralSilent.manager.connectBufferSource(centralBuffer), true);
    const silentConnectIndex = calls.findIndex(call =>
      call[0] === 'connectSourceToPipeline' && call[1] === 'runningSilentSource');
    const oldInputDisconnectIndex = calls.findIndex(call =>
      call[0] === 'disconnectSourceFromPipeline' && call[1] === 'originalSource');
    const playerConnectIndex = calls.findIndex(call =>
      call[0] === 'connectSourceToPipeline' &&
      call[1] === centralSilent.manager.getPipelineSourceNode(centralBuffer).name);
    assert.ok(silentConnectIndex >= 0 && silentConnectIndex < oldInputDisconnectIndex);
    assert.ok(oldInputDisconnectIndex < playerConnectIndex);

    const rejectedSilent = createHarness({ calls, connectSourceReturnsFalse: true });
    const rejectedSilentSource = createNode(calls, 'rejectedSilentSource');
    rejectedSilent.audioManager.ioManager.ensureSilentSourceFallback = () => rejectedSilentSource;
    assert.equal(rejectedSilent.manager.createSilentGain(), null);
    calls.length = 0;
    assert.equal(
      rejectedSilent.manager.connectBufferSource(createNode(calls, 'rejectedBuffer')),
      false
    );
    assert.equal(calls.some(call => call[0] === 'disconnectSourceFromPipeline' &&
      call[1] === 'originalSource'), false);
    assert.notEqual(rejectedSilent.audioManager.sourceNode?.name, 'rejectedBuffer');

    calls.length = 0;
    const alreadyConnected = createNode(calls, 'alreadyConnected');
    window.electronIntegration.audioPreferences = { useInputWithPlayer: true };
    const canonicalHarness = createHarness({
      calls,
      audioManager: {
        isSourceConnectedToPipeline: source => source === alreadyConnected,
        connectSourceToPipeline() {
          calls.push(['unexpectedCanonicalReconnect']);
          return false;
        }
      }
    });
    assert.equal(canonicalHarness.manager.replaceCanonicalInputSource(alreadyConnected), true);
    assert.equal(calls.some(call => call[0] === 'unexpectedCanonicalReconnect'), false);
    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };

    const bufferA = createNode(calls, 'bufferA');
    assert.equal(manager.connectBufferSource(bufferA), true);
    assert.equal(calls.some(call => call[0] === 'connectSourceToPipeline' &&
      call[1] === manager.getPipelineSourceNode(bufferA).name), true);
    assert.equal(calls.some(call => call[0] === 'disconnectSourceFromPipeline' &&
      call[1] === 'originalSource'), true);

    window.electronIntegration.audioPreferences = { useInputWithPlayer: true };
    const bufferB = createNode(calls, 'bufferB');
    assert.equal(manager.connectBufferSource(bufferB), true);
    assert.equal(calls.some(call => call[0] === 'connectSourceToPipeline' &&
      call[1] === manager.getPipelineSourceNode(bufferB).name), true);

    const noWorklet = createHarness({ calls, noWorklet: true });
    assert.equal(noWorklet.manager.connectBufferSource(createNode(calls, 'bufferC')), false);
    assert.equal(calls.some(call => call[0] === 'console.warn'), true);

    const mediaSource = createNode(calls, 'mediaA');
    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };
    const retryHarness = createHarness({ calls, connectSourceThrowsOnce: true });
    const mediaConnectStart = calls.length;
    assert.equal(retryHarness.manager.connectMediaSource(mediaSource), false);
    assert.equal(calls.slice(mediaConnectStart).filter(call => call[0] === 'connectSourceToPipeline' &&
      call[1] === retryHarness.manager.getPipelineSourceNode(mediaSource).name).length, 1);

    const innerFail = createHarness({ calls, connectSourceThrows: true });
    assert.equal(
      innerFail.manager.connectMediaSource(
        createNode(calls, 'mediaB', { disconnectThrows: true })
      ),
      false
    );

    const rejectedBuffer = createHarness({ calls, connectSourceReturnsFalse: true });
    assert.throws(
      () => rejectedBuffer.manager.createBufferSource({ duration: 1 }, 1),
      /pipeline-source-connect-failed/
    );

    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };
    const maintained = createHarness({ calls });
    maintained.manager.maintainSilentSource();
    assert.equal(calls.some(call => call[0] === 'audioContext.createGain'), true);

    window.electronIntegration.audioPreferences = { useInputWithPlayer: true };
    maintained.manager.maintainSilentSource();

    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };
    window.audioPreferences = { useInputWithPlayer: true };
    calls.length = 0;
    const webPreferenceMaintained = createHarness({ calls });
    webPreferenceMaintained.manager.maintainSilentSource();
    assert.equal(calls.some(call => call[0] === 'audioContext.createGain'), false);
    delete window.audioPreferences;

    window.electronIntegration = { audioPreferences: { useInputWithPlayer: true } };
    window.audioPreferences = { useInputWithPlayer: false };
    calls.length = 0;
    const staleElectronPreference = createHarness({ calls });
    staleElectronPreference.manager.maintainSilentSource();
    assert.equal(calls.some(call => call[0] === 'audioContext.createGain'), true);
    delete window.audioPreferences;

    const failingGain = createHarness({ calls, audioContextOptions: { createGainThrows: true } });
    assert.equal(failingGain.manager.createSilentGain(), null);
  });
});

test('rolling backend is selected only through the shared matrix and adapter inventory', async () => {
  const uiErrors = [];
  await withAudioContextGlobals({
    Worker: class {},
    AudioDecoder: class {},
    uiManager: {
      setError(...args) { uiErrors.push(args); }
    }
  }, async ({ calls }) => {
    const track = {
      name: 'Long.wav',
      file: new Blob([new Uint8Array([1])], { type: 'audio/wav' }),
      durationSec: 600,
      sampleRate: 48000,
      channelCount: 2
    };
    const harness = createHarness({ calls, playlist: [track] });
    const { manager, state } = harness;
    const sourceNode = createNode(calls, 'rollingBus');
    const operations = [];
    const transport = {
      sourceNode,
      prepared: false,
      failed: false,
      disposed: false,
      playing: false,
      positionFrame: 0,
      currentTime: 0,
      metadata: null,
      async prepare() {
        this.prepared = true;
        this.metadata = {
          durationSec: 600,
          sampleRate: 48000,
          channelCount: 2,
          totalFrames: 28800000,
          containerMimeType: 'audio/wav',
          codec: 'pcm-s16',
          decoderConfigCodec: 'pcm-s16',
          decoderConfigVerified: true
        };
        operations.push('prepare');
        return this.metadata;
      },
      promoteReservation() { return true; },
      activate({ when = 0, frame = this.positionFrame } = {}) {
        this.playing = true;
        this.anchorContextTime = when;
        this.anchorFrame = frame;
        operations.push('play');
        return true;
      },
      async pause() {
        this.playing = false;
        this.currentTime = 1;
        operations.push('pause');
      },
      async seek(frame, { resume = this.playing } = {}) {
        this.playing = resume;
        this.positionFrame = frame;
        this.currentTime = frame / 48000;
        operations.push(['seek', frame]);
        return true;
      },
      async stop() {
        this.playing = false;
        this.positionFrame = 0;
        this.currentTime = 0;
        operations.push('stop');
      },
      async dispose() {
        this.playing = false;
        this.prepared = false;
        this.disposed = true;
        operations.push('dispose');
      }
    };
    manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    manager.rollingEnabledMatrix = [{
      host: 'unknown',
      format: 'wav',
      sampleRate: 48000,
      channelCount: 2,
      lifecycle: 'foreground',
      containerMimeType: 'audio/wav',
      codec: 'pcm-s16',
      decoderConfigCodec: 'pcm-s16',
      profileId: DEFAULT_ROLLING_PCM_PROFILE_ID,
      enabled: true
    }];
    manager.createRollingPcmTransport = () => transport;
    manager.loadMetadata = () => {};
    manager.prepareNextTrackBufferWithRepeatMode = () => {};

    assert.equal(await manager.loadTrack(track, 0), true);
    assert.equal(state.playbackMode, 'rollingPcm');
    assert.equal(manager.currentBuffer, null);
    assert.equal(manager.rollingTransport, transport);
    assert.deepEqual(operations, ['prepare']);
    assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);
    assert.equal(manager.getPlaybackBackendAdapter('rollingPcm').play, 'playRollingPcm');

    assert.equal(await manager.play(), true);
    const failedNextTransport = {
      sourceNode: createNode(calls, 'failedNextRollingBus'),
      async dispose() { operations.push('failed-next-dispose'); }
    };
    const failedNext = { rollingTransport: failedNextTransport };
    manager.nextBuffer = failedNext;
    manager.nextRollingTransport = failedNext;
    manager.handleRollingTransportFailure(failedNextTransport, { reason: 'next-decoder-failed' });
    await flushMicrotasks();
    assert.equal(manager.rollingTransport, transport);
    assert.equal(manager.nextRollingTransport, null);
    assert.equal(state.isPlaying, true);
    assert.equal(operations.includes('failed-next-dispose'), true);

    const automaticMovePlan = {};
    const nextTransport = {
      prepared: true,
      failed: false,
      disposed: false,
      playing: true,
      sourceNode: createNode(calls, 'nextRollingBus'),
      metadata: transport.metadata,
      async seek(frame, { resume }) {
        this.playing = resume;
        operations.push(['next-seek', frame]);
        return true;
      },
      activate({ when }) {
        this.playing = true;
        operations.push(['next-activate', when]);
        return true;
      },
      canPromoteReservation() { return true; },
      promoteReservation() { return true; },
      async dispose() { operations.push('next-dispose'); }
    };
    const preparedNext = {
      rollingTransport: nextTransport,
      transport: nextTransport,
      automaticMovePlan
    };
    manager.audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent =
      plan => plan === automaticMovePlan;
    manager.nextBuffer = preparedNext;
    manager.nextRollingTransport = preparedNext;
    manager.scheduledRollingTransition = {
      current: transport,
      transport: nextTransport,
      prepared: preparedNext,
      plan: automaticMovePlan,
      boundaryTime: 610
    };
    await manager.pause();
    assert.equal(manager.scheduledRollingTransition, null);
    assert.equal(manager.nextRollingTransport, null);
    assert.deepEqual(operations.slice(-2), ['next-dispose', 'pause']);
    assert.equal(await manager.play(), true);
    await manager.seek(2);
    await manager.stop();
    assert.equal(operations.filter(operation => Array.isArray(operation) &&
      operation[0] === 'next-seek').length, 0);
    assert.equal(operations.filter(operation => Array.isArray(operation) &&
      operation[0] === 'next-activate').length, 0);
    assert.equal(operations.some(operation => Array.isArray(operation) &&
      operation[0] === 'seek' && operation[1] === 96000), true);
    assert.equal(operations.includes('dispose'), true);
    assert.equal(operations.includes('next-dispose'), true);
    assert.equal(manager.hasCurrentRollingPlayback(), false);
    assert.equal(manager.rollingTransport, null);

    let explicitReloads = 0;
    manager.loadTrack = async () => {
      explicitReloads++;
      state.playbackMode = 'audioElement';
      return true;
    };
    manager.playAudioElement = async () => true;
    assert.equal(await manager.play(), true);
    assert.equal(explicitReloads, 1);

    const failureTransport = {
      ...transport,
      sourceNode: createNode(calls, 'failedCurrentRollingBus'),
      prepared: true,
      failed: false,
      disposed: false,
      async dispose() {
        this.prepared = false;
        this.disposed = true;
        operations.push('failure-dispose');
      }
    };
    manager.rollingTransport = failureTransport;
    state.playbackMode = 'rollingPcm';
    state.isPlaying = true;
    state.isStopped = false;
    manager.handleRollingTransportFailure(failureTransport, new Error('decoder stalled'));
    await flushMicrotasks();
    assert.equal(manager.rollingLegacyFallbackLock, true);
    assert.equal(manager.rollingFallbackLockTrack, track);
    assert.equal(manager.rollingTransport, null);
    assert.equal(state.isStopped, true);
    assert.deepEqual(uiErrors, [['error.playbackCommandFailed', true]]);
    assert.equal(operations.filter(operation => operation === 'failure-dispose').length, 1);
    assert.equal(
      manager.createPlaybackDecisionRecord(
        track,
        manager.createPlaybackSourceDescriptor(track)
      ).decision.mode,
      'media'
    );
  });
});

test('repeat and shuffle refresh waits for old rolling-next cleanup before readmission', async () => {
  const harness = createHarness({
    isPlaying: true,
    isStopped: false,
    playbackMode: 'rollingPcm'
  });
  const { manager } = harness;
  let finishCleanup;
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const oldNext = {
    sourceNode: createNode(harness.calls, 'old-next-rolling-bus'),
    dispose: () => cleanup
  };
  const prepared = { rollingTransport: oldNext, transport: oldNext };
  manager.nextBuffer = prepared;
  manager.nextRollingTransport = prepared;
  let preparationCount = 0;
  manager.prepareNextTrackBufferWithRepeatMode = () => { preparationCount++; };

  assert.equal(manager.refreshActiveRegionTransportPlan(), true);
  assert.equal(manager.nextRollingTransport, null);
  assert.equal(preparationCount, 0);
  finishCleanup();
  await manager.waitForRollingCleanupBarrier();
  await flushMicrotasks();
  assert.equal(preparationCount, 1);
});

test('Gapless OFF preserves rolling CUE ownership and retires only the prepared next transport',
  async () => {
    let workerConstructions = 0;
    await withAudioContextGlobals({
      Worker: class {
        constructor() { workerConstructions++; }
      },
      navigator: {
        userAgent: 'Mozilla/5.0 Chrome/152.0.0.0 Electron/44.0.0'
      },
      electronIntegration: {
        isElectron: true,
        audioPreferences: { useInputWithPlayer: false }
      },
      electronAPI: {
        async readFileBytes() {
          throw new Error('Gapless OFF must not create a rolling candidate');
        }
      }
    }, async ({ calls }) => {
      const currentTrack = {
        name: 'Extensionless CUE display',
        fileName: 'album.wav',
        sourceFileName: 'album.wav',
        path: 'C:\\SyntheticCatalog\\album.wav',
        sourceKind: 'electron-file',
        byteLength: 352844,
        startFrame: 750,
        endFrame: 1500,
        durationSec: 10,
        physicalSourceKey: 'synthetic-album'
      };
      const nextTrack = {
        name: 'Extensionless next display',
        fileName: 'next.wav',
        sourceFileName: 'next.wav',
        path: 'C:\\SyntheticCatalog\\next.wav',
        sourceKind: 'electron-file',
        byteLength: 352844
      };
      const connectedSources = new Set();
      const harness = createHarness({
        calls,
        playlist: [currentTrack, nextTrack],
        currentTrack,
        currentTrackIndex: 0,
        isPlaying: true,
        isPaused: false,
        isStopped: false,
        playbackMode: 'rollingPcm',
        audioManager: {
          isSourceConnectedToPipeline(source) {
            return connectedSources.has(source);
          },
          connectSourceToPipeline(source) {
            connectedSources.add(source);
            calls.push(['connectSourceToPipeline', source?.name]);
            return true;
          },
          disconnectSourceFromPipeline(source) {
            connectedSources.delete(source);
            calls.push(['disconnectSourceFromPipeline', source?.name]);
          }
        }
      });
      const { audioContext, audioManager, audioPlayer, manager, state } = harness;
      audioContext.sampleRate = 96000;
      manager.rollingPolicyMode = PRODUCTION_ROLLING_POLICY_MODE;
      manager.rollingEnabledMatrix = PRODUCTION_ROLLING_ENABLED_MATRIX;
      const canonicalInput = manager.originalSourceNode;
      audioManager.ioManager.inputSourceNode = canonicalInput;
      const currentBus = createNode(calls, 'gapless-off-current');
      const nextBus = createNode(calls, 'gapless-off-next');
      const currentTransport = {
        sourceNode: currentBus,
        prepared: true,
        failed: false,
        disposed: false,
        playing: true,
        positionFrame: 96000,
        currentTime: 1,
        metadata: { sampleRate: 96000, totalFrames: 192000 },
        async dispose() { this.disposed = true; }
      };
      let nextDisposeCount = 0;
      const nextTransport = {
        sourceNode: nextBus,
        prepared: true,
        failed: false,
        disposed: false,
        async dispose() {
          nextDisposeCount++;
          this.prepared = false;
          this.disposed = true;
        }
      };
      manager.rollingTransport = currentTransport;
      manager.rollingTransports.add(currentTransport);
      manager.rollingTransports.add(nextTransport);
      manager.setManagedSourceNode(currentBus);
      connectedSources.add(currentBus);
      manager.activeSourceGeneration = 11;
      manager.sourceGenerationSequence = 11;
      const activeRegion = manager.setValidatedActiveRegion(currentTrack, 11);
      const currentDecision = Object.freeze({ committedMode: 'rolling' });
      manager.currentPlaybackDecision = currentDecision;
      const preparedNext = {
        rollingTransport: nextTransport,
        transport: nextTransport,
        track: nextTrack
      };
      manager.nextBuffer = preparedNext;
      manager.nextRollingTransport = preparedNext;
      let transportCreations = 0;
      manager.createRollingPcmTransport = () => {
        transportCreations++;
        throw new Error('Gapless OFF must not create a rolling transport');
      };
      let nextPreparations = 0;
      manager.prepareNextTrackBufferWithRepeatMode = () => { nextPreparations++; };
      const before = {
        track: state.currentTrack,
        index: state.currentTrackIndex,
        isPlaying: state.isPlaying,
        playbackMode: state.playbackMode,
        frame: currentTransport.positionFrame,
        context: audioPlayer.audioContext,
        worklet: audioManager.workletNode,
        managedSource: audioManager.sourceNode,
        ioSource: audioManager.ioManager.sourceNode,
        canonicalInput: audioManager.ioManager.inputSourceNode,
        originalSource: manager.originalSourceNode,
        activeRegion: manager.activeRegion,
        currentDecision: manager.currentPlaybackDecision,
        power: manager.getPowerSourceStatus()
      };

      await manager.applyGaplessPlaybackPreference(false);

      const fallbackRecord = manager.createPlaybackDecisionRecord(
        nextTrack,
        manager.createPlaybackSourceDescriptor(nextTrack)
      );
      assert.equal(audioPlayer.gaplessPlayback, false);
      assert.equal(manager.rollingTransport, currentTransport);
      assert.equal(currentTransport.disposed, false);
      assert.equal(currentTransport.playing, true);
      assert.equal(currentTransport.positionFrame, before.frame);
      assert.equal(state.currentTrack, before.track);
      assert.equal(state.currentTrackIndex, before.index);
      assert.equal(state.isPlaying, before.isPlaying);
      assert.equal(state.playbackMode, before.playbackMode);
      assert.equal(audioPlayer.audioContext, before.context);
      assert.equal(audioManager.workletNode, before.worklet);
      assert.equal(audioManager.sourceNode, before.managedSource);
      assert.equal(audioManager.ioManager.sourceNode, before.ioSource);
      assert.equal(audioManager.ioManager.inputSourceNode, before.canonicalInput);
      assert.equal(manager.originalSourceNode, before.originalSource);
      assert.equal(manager.activeRegion, before.activeRegion);
      assert.equal(manager.activeRegion, activeRegion);
      assert.deepEqual(manager.activeRegion.region, {
        startFrame: 750,
        endFrame: 1500,
        durationSec: 10
      });
      assert.equal(manager.currentPlaybackDecision, before.currentDecision);
      assert.deepEqual(manager.getPowerSourceStatus(), before.power);
      assert.equal(manager.nextBuffer, null);
      assert.equal(manager.nextRollingTransport, null);
      assert.equal(nextDisposeCount, 1);
      assert.equal(nextTransport.disposed, true);
      assert.equal(manager.rollingTransports.has(nextTransport), false);
      assert.equal(manager.rollingTransports.has(currentTransport), true);
      assert.equal(transportCreations, 0);
      assert.equal(workerConstructions, 0);
      assert.equal(nextPreparations, 0);
      assert.equal(fallbackRecord.decision.mode, 'media');
      assert.equal(fallbackRecord.decision.reason, 'gapless-disabled-media');
    });
  });

test('playback decisions reuse one canonical snapshot only for the same physical source', () => {
  const harness = createHarness();
  const bytes = new Uint8Array([1, 2, 3]);
  const track = { name: 'same.wav', data: bytes, durationSec: 1, sampleRate: 48000, channelCount: 2 };
  const first = harness.manager.createPlaybackDecisionRecord(
    track,
    harness.manager.createPlaybackSourceDescriptor(track)
  );
  const rebuiltTrack = { ...track, data: new Uint8Array(bytes.buffer) };
  const rebuilt = harness.manager.createPlaybackDecisionRecord(
    rebuiltTrack,
    harness.manager.createPlaybackSourceDescriptor(rebuiltTrack)
  );
  const distinctTrack = { ...track, data: new Uint8Array([1, 2, 3]) };
  const distinct = harness.manager.createPlaybackDecisionRecord(
    distinctTrack,
    harness.manager.createPlaybackSourceDescriptor(distinctTrack)
  );
  assert.equal(rebuilt.sourceSnapshot, first.sourceSnapshot);
  assert.notEqual(distinct.sourceSnapshot, first.sourceSnapshot);
  assert.notEqual(distinct.sourceSnapshot.canonicalIdentity,
    first.sourceSnapshot.canonicalIdentity);
});

test('rolling boundary scheduling requires promotion headroom before activating next', () => {
  const harness = createHarness({
    isPlaying: true,
    isStopped: false,
    playbackMode: 'rollingPcm'
  });
  const plan = {};
  const current = {
    playing: true,
    failed: false,
    disposed: false,
    anchorContextTime: 0,
    anchorFrame: 0,
    metadata: { totalFrames: 480000, sampleRate: 48000 }
  };
  let activations = 0;
  const next = {
    prepared: true,
    failed: false,
    disposed: false,
    sourceNode: createNode(harness.calls, 'no-promotion-headroom-next'),
    metadata: { channelCount: 2 },
    canPromoteReservation: () => false,
    activate() { activations++; return true; }
  };
  harness.manager.rollingTransport = current;
  harness.manager.audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent = value => value === plan;
  assert.equal(harness.manager.schedulePreparedRollingTransition({
    rollingTransport: next,
    automaticMovePlan: plan
  }), false);
  assert.equal(activations, 0);
  assert.equal(harness.manager.scheduledRollingTransition, null);
});

test('structured rolling next fallback reads and decodes once after current cleanup',
  { timeout: 2000 }, async () => {
  await withAudioContextGlobals({ Worker: class {}, AudioDecoder: class {} }, async ({ calls }) => {
    const currentTrack = { name: 'Current.wav', path: '/current.wav' };
    const nextFile = new FakeFile('Next.flac');
    let fallbackSourceReads = 0;
    nextFile.arrayBuffer = async () => {
      fallbackSourceReads++;
      return nextFile._buffer;
    };
    const nextTrack = {
      name: 'Next.flac',
      file: nextFile,
      durationSec: 1,
      sampleRate: 48000,
      channelCount: 2
    };
    const harness = createHarness({
      calls,
      playlist: [currentTrack, nextTrack],
      currentTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'rollingPcm',
      audioContextOptions: {
        decodedBuffer: {
          duration: 1,
          length: 48000,
          numberOfChannels: 2,
          sampleRate: 48000
        }
      }
    });
    const { manager } = harness;
    const plan = { nextTrack, nextOrdinal: 1 };
    manager.audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent = value => value === plan;
    manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    manager.rollingEnabledMatrix = [{
      host: 'unknown',
      format: 'flac',
      sampleRate: 48000,
      channelCount: 2,
      lifecycle: 'foreground',
      containerMimeType: 'audio/flac',
      codec: 'flac',
      decoderConfigCodec: 'flac',
      profileId: DEFAULT_ROLLING_PCM_PROFILE_ID,
      enabled: true
    }];
    let nextDisposeCount = 0;
    const nextTransport = {
      failed: false,
      disposed: false,
      async prepare() {
        const error = new Error('partial-decode-unsupported');
        error.code = 'partial-decode-unsupported';
        error.partialDecodeFailure = Object.freeze({
          reason: 'partial-decode-unsupported',
          format: 'flac',
          sourceByteLength: nextFile.size,
          decodedPcmBytes: 48000 * 2 * Float32Array.BYTES_PER_ELEMENT,
          verified: true
        });
        throw error;
      },
      async dispose() {
        this.disposed = true;
        nextDisposeCount++;
      }
    };
    manager.createRollingPcmTransport = (role, preparationOwner) => {
      assert.equal(role, 'next');
      nextTransport.preparationOwner = preparationOwner;
      manager.rollingTransports.add(nextTransport);
      return nextTransport;
    };

    await manager.prepareNextTrackBufferForTrack(nextTrack, 1, plan);
    assert.equal(nextDisposeCount, 1);
    assert.equal(manager.nextBuffer?.decisionRecord.committedMode, 'buffer');
    assert.equal(
      manager.nextBuffer?.decisionRecord.deferRollingFallbackUntilBoundary,
      true
    );
    assert.equal(fallbackSourceReads, 0);
    assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);

    let finishCurrentCleanup;
    let currentReservationHeld = true;
    const currentCleanup = new Promise(resolve => { finishCurrentCleanup = resolve; });
    const currentTransport = {
      dispose: () => currentCleanup.then(() => { currentReservationHeld = false; })
    };
    manager.rollingTransport = currentTransport;
    manager.rollingTransports.add(currentTransport);
    let fallbackTransitions = 0;
    let finishFallbackTransition;
    const fallbackTransition = new Promise(resolve => { finishFallbackTransition = resolve; });
    manager.transitionPreparedAutomaticMove = async prepared => {
      assert.equal(currentReservationHeld, false);
      const fallback = await manager.prepareTrackTransitionRequest(
        prepared.track,
        prepared.targetIndex,
        () => false,
        prepared,
        prepared.automaticMovePlan
      );
      assert.equal(fallback.decisionRecord.committedMode, 'buffer');
      assert.ok(fallback.buffer);
      fallbackTransitions++;
      finishFallbackTransition();
      return true;
    };

    manager.handleRollingTrackEnded(currentTransport);
    await flushMicrotasks();
    assert.equal(manager.rollingTransport, null);
    assert.equal(currentReservationHeld, true);
    assert.equal(fallbackTransitions, 0);
    assert.equal(fallbackSourceReads, 0);
    assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);

    finishCurrentCleanup();
    await manager.waitForRollingCleanupBarrier();
    await fallbackTransition;
    assert.equal(currentReservationHeld, false);
    assert.equal(fallbackTransitions, 1);
    assert.equal(fallbackSourceReads, 1);
    assert.equal(
      calls.filter(call => call[0] === 'audioContext.decodeAudioData').length,
      1
    );
    manager.handleRollingTrackEnded(currentTransport);
    assert.equal(fallbackTransitions, 1);
  });
});

test('rolling seek invalidates next immediately and waits for its manager cleanup barrier', async () => {
  const harness = createHarness({
    isPlaying: true,
    isStopped: false,
    playbackMode: 'rollingPcm'
  });
  let finishCleanup;
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  let seekCalls = 0;
  const current = {
    metadata: { durationSec: 10, sampleRate: 48000, channelCount: 2 },
    failed: false,
    disposed: false,
    activate() { return true; },
    async seek() { seekCalls++; return true; }
  };
  const oldNext = {
    sourceNode: createNode(harness.calls, 'seek-old-next'),
    dispose: () => cleanup
  };
  const prepared = { rollingTransport: oldNext, transport: oldNext };
  harness.manager.rollingTransport = current;
  harness.manager.nextBuffer = prepared;
  harness.manager.nextRollingTransport = prepared;
  harness.manager.prepareNextTrackBufferWithRepeatMode = () => {};

  const seeking = harness.manager.seek(2);
  await flushMicrotasks();
  assert.equal(harness.manager.nextRollingTransport, null);
  assert.equal(seekCalls, 0);
  finishCleanup();
  await seeking;
  assert.equal(seekCalls, 1);
  assert.equal(harness.state.currentTrackPosition, 2);
});

test('only the latest rolling seek token may publish its position', async () => {
  const harness = createHarness({
    isPlaying: true,
    isStopped: false,
    playbackMode: 'rollingPcm'
  });
  const completions = [];
  const transport = {
    metadata: { durationSec: 10, sampleRate: 48000, channelCount: 2 },
    failed: false,
    disposed: false,
    activate() { return true; },
    seek() {
      return new Promise(resolve => completions.push(resolve));
    }
  };
  harness.manager.rollingTransport = transport;
  harness.manager.prepareNextTrackBufferWithRepeatMode = () => {};

  const first = harness.manager.seek(1);
  await flushMicrotasks();
  const second = harness.manager.seek(2);
  await flushMicrotasks();
  assert.equal(completions.length, 2);
  completions[1](true);
  await second;
  assert.equal(harness.state.currentTrackPosition, 2);
  completions[0](true);
  await first;
  assert.equal(harness.state.currentTrackPosition, 2);
});

test('rolling seeks share the playback fade and only its current owner unmutes at the new anchor', async () => {
  const harness = createHarness({ isPlaying: true, isStopped: false, playbackMode: 'rollingPcm' });
  const { manager } = harness;
  const fades = [];
  const unmutes = [];
  manager.fadeOutPlaybackSource = () => new Promise(resolve => fades.push(resolve));
  manager.setPrivatePipelineSourceMuted = (...args) => { unmutes.push(args); return true; };
  manager.prepareNextTrackBufferWithRepeatMode = () => {};
  const transport = { sourceNode: {}, metadata: { durationSec: 10, sampleRate: 48000 },
    failed: false, disposed: false, playing: true,
    async seek(frame, options) {
      await options.beforeAdoption();
      this.anchorContextTime = frame / 48000 + 100;
      this.playing = options.shouldResume();
      return { adoptedFrame: frame };
    } };
  manager.rollingTransport = transport;
  const first = manager.seekRollingPcm(1);
  await flushMicrotasks();
  const second = manager.seekRollingPcm(2);
  await flushMicrotasks();
  fades[0]();
  await first;
  assert.equal(unmutes.length, 0, 'the first seek cannot clear the second seek fade');
  fades[1]();
  await second;
  assert.deepEqual(unmutes, [[transport.sourceNode, false, true, 102]]);
  assert.equal(manager.rollingSeekFadeOwner, null);
});

test('Pause owns the playback gate when it interrupts a rolling seek fade', async () => {
  const harness = createHarness({ isPlaying: true, isStopped: false, playbackMode: 'rollingPcm' });
  const { manager, state } = harness;
  let release;
  let unmutes = 0;
  manager.fadeOutPlaybackSource = () => new Promise(resolve => { release = resolve; });
  manager.setPrivatePipelineSourceMuted = () => { unmutes++; return true; };
  manager.prepareNextTrackBufferWithRepeatMode = () => {};
  manager.rollingTransport = { sourceNode: {}, metadata: { durationSec: 10, sampleRate: 48000 },
    failed: false, disposed: false, playing: true,
    async seek(frame, options) {
      await options.beforeAdoption();
      this.playing = options.shouldResume();
      return { adoptedFrame: frame };
    } };
  const seeking = manager.seekRollingPcm(2);
  await flushMicrotasks();
  manager.pauseRequestToken++;
  Object.assign(state, { isPlaying: false, isPaused: true });
  release();
  await seeking;
  assert.equal(unmutes, 0);
  assert.equal(manager.rollingSeekFadeOwner, null);
});

test('a cancelled rolling seek restores its own fade while the committed source keeps playing', async () => {
  const harness = createHarness({ isPlaying: true, isStopped: false, playbackMode: 'rollingPcm' });
  const { manager } = harness;
  const unmutes = [];
  manager.fadeOutPlaybackSource = () => Promise.resolve();
  manager.setPrivatePipelineSourceMuted = (...args) => { unmutes.push(args); return true; };
  const transport = { sourceNode: {}, anchorContextTime: 12,
    metadata: { durationSec: 10, sampleRate: 48000 }, failed: false, disposed: false,
    async seek(frame, options) {
      await options.beforeAdoption();
      manager.rollingSeekRequestToken++;
      return false;
    } };
  manager.rollingTransport = transport;
  await manager.seekRollingPcm(2);
  assert.deepEqual(unmutes, [[transport.sourceNode, false, true, 12]]);
  assert.equal(manager.rollingSeekFadeOwner, null);
});

test('playback fade-in starts at a future rolling source anchor', () => {
  const harness = createHarness();
  const source = {};
  const gate = createNode(harness.calls, 'seek-gate', { gainAutomation: true });
  harness.manager.privatePipelineSourceGates.set(source, gate);
  const when = harness.audioContext.currentTime + 0.02;
  assert.equal(harness.manager.setPrivatePipelineSourceMuted(source, false, true, when), true);
  assert.ok(harness.calls.some(call => call[0] === 'gain.set' && call[2] === 0 &&
    call[3] === harness.audioContext.currentTime));
  assert.ok(harness.calls.some(call => call[0] === 'gain.set' && call[2] === 0 && call[3] === when));
  assert.ok(harness.calls.some(call => call[0] === 'gain.ramp' && call[2] === 1 && call[3] === when + 0.02));
});

function createStagedSeekFixture(options = {}) {
  const calls = [];
  let releaseActivation;
  const activationGate = new Promise(resolve => { releaseActivation = resolve; });
  const activations = [];
  const seeks = [];
  const freshness = [];
  const harness = createHarness({
    calls,
    currentTrack: { name: 'Rolling', path: '/rolling.wav' },
    currentTrackPosition: 1,
    currentTrackDuration: 10,
    isPlaying: options.isPlaying ?? false,
    isPaused: options.isPlaying !== true,
    isStopped: false,
    playbackMode: 'rollingPcm',
    audioManager: {
      isStagedAudioActivationEnabled: () => true,
      stageAudioActivation: async () => ({ generation: 1 }),
      isSourceConnectedToPipeline: () => true,
      async activateStagedAudioCandidate(stage, callbacks) {
        const candidate = callbacks.acquire(stage);
        await activationGate;
        const current = callbacks.isCandidateCurrent(candidate, stage);
        freshness.push(current);
        if (!current) return { activated: false };
        callbacks.commit(candidate, stage);
        return { activated: true };
      }
    }
  });
  const transport = {
    sourceNode: createNode(calls, 'staged-seek-source'),
    metadata: { durationSec: 10, sampleRate: 48000, channelCount: 2, totalFrames: 480000 },
    prepared: true,
    failed: false,
    disposed: false,
    playing: options.isPlaying === true,
    positionFrame: 48000,
    anchorFrame: 48000,
    anchorContextTime: 10,
    pendingSeek: null,
    get currentTime() { return this.positionFrame / 48000; },
    activate({ when = harness.audioContext.currentTime, frame = this.positionFrame } = {}) {
      activations.push(frame);
      if (this.playing) return true;
      this.positionFrame = frame;
      this.anchorFrame = frame;
      this.anchorContextTime = when;
      this.playing = true;
      return true;
    },
    seek(frame, { resume, shouldResume }) {
      assert.equal(resume, false);
      assert.equal(typeof shouldResume, 'function');
      this.pendingSeek = { candidate: {} };
      return new Promise(resolve => seeks.push(() => {
        const resumeAfterAdoption = shouldResume() === true;
        this.pendingSeek = null;
        this.playing = false;
        this.positionFrame = frame;
        if (resumeAfterAdoption) this.activate({ frame });
        resolve({ adoptedFrame: frame });
      }));
    }
  };
  const nextActivations = [];
  const next = {
    sourceNode: createNode(calls, 'staged-seek-next'),
    metadata: { durationSec: 10, sampleRate: 48000, channelCount: 2, totalFrames: 480000 },
    prepared: true,
    failed: false,
    disposed: false,
    canPromoteReservation: () => true,
    activate({ when, frame }) {
      nextActivations.push({ when, frame });
      return true;
    }
  };
  const plan = { id: 'staged-seek-next-plan' };
  const prepared = { rollingTransport: next, automaticMovePlan: plan };
  const preparations = [];
  harness.audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent = value => value === plan;
  harness.manager.rollingTransport = transport;
  harness.manager.prepareNextTrackBufferWithRepeatMode = () => { preparations.push(prepared); };
  // Mirrors the tail of the production preparation: a healthy prepared next is
  // held whenever scheduling declines, only a failed next is discarded.
  const completePreparation = () => {
    harness.manager.nextBuffer = prepared;
    harness.manager.nextRollingTransport = prepared;
    const scheduled = harness.manager.schedulePreparedRollingTransition(prepared);
    if (!scheduled && next.failed) harness.manager.clearNextTrackBuffer();
    return scheduled;
  };
  return {
    activations, completePreparation, freshness, harness, next, nextActivations,
    preparations, releaseActivation, seeks, transport
  };
}

test('a forward seek adopted during staged rolling Play commits at the adopted frame', async () => {
  await withAudioContextGlobals({}, async () => {
    const fixture = createStagedSeekFixture();
    const { harness, transport } = fixture;

    const playing = harness.manager.play();
    await flushMicrotasks();
    const seeking = harness.manager.seek(5);
    await flushMicrotasks();
    assert.equal(fixture.seeks.length, 1);
    fixture.seeks[0]();
    await seeking;
    // Adopted while still paused: the pending Play owns the resume.
    assert.deepEqual(fixture.activations, []);
    assert.equal(harness.state.currentTrackPosition, 5);
    assert.equal(harness.state.isPlaying, false);

    fixture.releaseActivation();
    assert.equal(await playing, true);
    assert.deepEqual(fixture.freshness, [true]);
    assert.deepEqual(fixture.activations, [240000]);
    assert.equal(transport.playing, true);
    assert.equal(transport.positionFrame, 240000);
    assert.equal(harness.state.currentTrackPosition, 5);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(harness.state.isPaused, false);
  });
});

test('a backward seek adopted during staged rolling Play keeps both intents at the adopted frame', async () => {
  await withAudioContextGlobals({}, async () => {
    const fixture = createStagedSeekFixture({ isPlaying: true });
    const { harness, transport } = fixture;
    transport.positionFrame = 96000;

    const playing = harness.manager.play();
    await flushMicrotasks();
    const seeking = harness.manager.seek(0.5);
    await flushMicrotasks();
    assert.equal(fixture.seeks.length, 1);
    fixture.seeks[0]();
    await seeking;
    // The owner state was playing, so the seek resumes at the adopted frame itself.
    assert.deepEqual(fixture.activations, [24000]);
    assert.equal(transport.playing, true);
    assert.equal(harness.state.currentTrackPosition, 0.5);
    assert.equal(harness.state.isPlaying, true);

    fixture.releaseActivation();
    assert.equal(await playing, true);
    assert.deepEqual(fixture.freshness, [true]);
    // The staged Play commits at the adopted frame, never at its pre-seek anchor.
    assert.deepEqual(fixture.activations, [24000, 24000]);
    assert.equal(transport.positionFrame, 24000);
    assert.equal(harness.state.currentTrackPosition, 0.5);
    assert.equal(harness.state.isPlaying, true);
  });
});

test('a seek that completes after a later Play committed keeps playback at the adopted frame', async () => {
  await withAudioContextGlobals({}, async () => {
    const fixture = createStagedSeekFixture();
    const { harness, transport } = fixture;

    const seeking = harness.manager.seek(5);
    await flushMicrotasks();
    assert.equal(fixture.seeks.length, 1);
    const playing = harness.manager.play();
    await flushMicrotasks();
    fixture.releaseActivation();
    assert.equal(await playing, true);
    assert.deepEqual(fixture.freshness, [true]);
    assert.deepEqual(fixture.activations, [48000]);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(harness.state.currentTrackPosition, 1);

    fixture.seeks[0]();
    await seeking;
    assert.deepEqual(fixture.activations, [48000, 240000]);
    assert.equal(transport.playing, true);
    assert.equal(transport.positionFrame, 240000);
    assert.equal(harness.state.currentTrackPosition, 5);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(harness.state.isPaused, false);
  });
});

test('next-track preparation completing during an in-flight seek is reserved once from the adopted anchor', async () => {
  await withAudioContextGlobals({}, async () => {
    const fixture = createStagedSeekFixture();
    const { harness, transport } = fixture;

    const seeking = harness.manager.seek(5);
    await flushMicrotasks();
    assert.equal(fixture.seeks.length, 1);
    const playing = harness.manager.play();
    await flushMicrotasks();
    fixture.releaseActivation();
    assert.equal(await playing, true);
    assert.deepEqual(fixture.activations, [48000]);
    assert.equal(fixture.preparations.length, 1);

    // The preparation lands while the seek candidate is still private: the
    // pre-seek anchor must not reserve the boundary, and the next stays held.
    assert.equal(fixture.completePreparation(), false);
    assert.deepEqual(fixture.nextActivations, []);
    assert.equal(harness.manager.scheduledRollingTransition, null);
    assert.equal(harness.manager.nextBuffer?.rollingTransport, fixture.next);

    fixture.seeks[0]();
    await seeking;
    assert.deepEqual(fixture.activations, [48000, 240000]);
    assert.equal(transport.anchorContextTime, 10);
    assert.equal(transport.anchorFrame, 240000);
    const expectedBoundary = 10 + (480000 - 240000) / 48000;
    assert.deepEqual(fixture.nextActivations, [{ when: expectedBoundary, frame: 0 }]);
    assert.equal(harness.manager.scheduledRollingTransition?.transport, fixture.next);
    assert.equal(harness.manager.scheduledRollingTransition?.boundaryTime, expectedBoundary);

    // Re-arming with the reservation already in place keeps it as it is and
    // does not take player source ownership again.
    const ownershipGains = () => harness.calls.filter(call => call[0] === 'audioContext.createGain').length;
    const gainsBefore = ownershipGains();
    assert.equal(harness.manager.rearmPreparedAutomaticMove(), true);
    assert.deepEqual(fixture.nextActivations, [{ when: expectedBoundary, frame: 0 }]);
    assert.equal(ownershipGains(), gainsBefore);
  });
});

test('next-track preparation completing before the transport raises pendingSeek is still held until adoption', async () => {
  await withAudioContextGlobals({}, async () => {
    const fixture = createStagedSeekFixture();
    const { harness, transport } = fixture;
    // Mirrors the transport cleanup barrier: the seek call is accepted but
    // waits before it raises pendingSeek, so the transport looks idle.
    let releaseBarrier;
    const barrier = new Promise(resolve => { releaseBarrier = resolve; });
    const originalSeek = transport.seek;
    transport.seek = async function (frame, options) {
      await barrier;
      return originalSeek.call(this, frame, options);
    };

    const seeking = harness.manager.seek(5);
    await flushMicrotasks();
    assert.equal(fixture.seeks.length, 0);
    assert.equal(transport.pendingSeek, null);
    const playing = harness.manager.play();
    await flushMicrotasks();
    fixture.releaseActivation();
    assert.equal(await playing, true);
    assert.deepEqual(fixture.activations, [48000]);
    assert.equal(fixture.preparations.length, 1);

    // The preparation lands while the manager's seek is still waiting for the
    // transport: the pre-seek anchor must not reserve the boundary.
    assert.equal(fixture.completePreparation(), false);
    assert.deepEqual(fixture.nextActivations, []);
    assert.equal(harness.manager.scheduledRollingTransition, null);
    assert.equal(harness.manager.nextBuffer?.rollingTransport, fixture.next);

    releaseBarrier();
    await flushMicrotasks();
    assert.equal(fixture.seeks.length, 1);
    fixture.seeks[0]();
    await seeking;
    assert.deepEqual(fixture.activations, [48000, 240000]);
    assert.equal(transport.anchorFrame, 240000);
    const expectedBoundary = 10 + (480000 - 240000) / 48000;
    assert.deepEqual(fixture.nextActivations, [{ when: expectedBoundary, frame: 0 }]);
    assert.equal(harness.manager.scheduledRollingTransition?.transport, fixture.next);
    assert.equal(harness.manager.rollingSeekInFlight, null);
  });
});

test('a failed seek re-arms the held next from the anchor the transport keeps playing from', async () => {
  await withAudioContextGlobals({}, async () => {
    const fixture = createStagedSeekFixture();
    const { harness, transport } = fixture;
    let failSeek;
    transport.seek = (frame, { resume, shouldResume }) => {
      assert.equal(resume, false);
      assert.equal(typeof shouldResume, 'function');
      transport.pendingSeek = { candidate: {} };
      return new Promise(resolve => {
        failSeek = () => {
          transport.pendingSeek = null;
          resolve(false);
        };
      });
    };

    const seeking = harness.manager.seek(5);
    await flushMicrotasks();
    assert.equal(typeof failSeek, 'function');
    const playing = harness.manager.play();
    await flushMicrotasks();
    fixture.releaseActivation();
    assert.equal(await playing, true);
    assert.deepEqual(fixture.activations, [48000]);
    assert.equal(fixture.completePreparation(), false);
    assert.deepEqual(fixture.nextActivations, []);

    failSeek();
    await seeking;
    // No re-anchoring happened: the current transport still plays from the
    // pre-seek anchor, and the held next is reserved once from that anchor.
    assert.deepEqual(fixture.activations, [48000]);
    assert.equal(transport.anchorFrame, 48000);
    const expectedBoundary = 10 + (480000 - 48000) / 48000;
    assert.deepEqual(fixture.nextActivations, [{ when: expectedBoundary, frame: 0 }]);
    assert.equal(harness.manager.scheduledRollingTransition?.transport, fixture.next);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(harness.state.currentTrackPosition, 1);
    assert.equal(harness.manager.rollingSeekInFlight, null);
  });
});

test('manual load cancels a delayed seek candidate and waits for reservation release', async () => {
  await withAudioContextGlobals({}, async () => {
    const oldTrack = { name: 'Old', path: '/old.wav' };
    const nextTrack = { name: 'Next', path: '/next.wav' };
    const harness = createHarness({
      playlist: [oldTrack, nextTrack],
      currentTrack: oldTrack,
      currentTrackIndex: 0,
      currentTrackPosition: 3,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'rollingPcm'
    });
    let finishCleanup;
    const cleanup = new Promise(resolve => { finishCleanup = resolve; });
    const seekCandidate = {
      reservationHeld: true,
      disposed: false,
      dispose() {
        this.disposed = true;
        return cleanup.then(() => { this.reservationHeld = false; });
      }
    };
    const current = {
      currentTime: 3,
      pendingSeek: { candidate: seekCandidate },
      supersedePendingSeek() {
        const candidate = this.pendingSeek?.candidate;
        this.pendingSeek = null;
        return candidate?.dispose() ?? Promise.resolve();
      }
    };
    harness.manager.rollingTransport = current;
    let prepareCount = 0;
    harness.manager.prepareTrackTransitionRequest = async () => {
      prepareCount++;
      return { playableTrack: nextTrack };
    };
    harness.manager.activatePreparedTrackLoad = async () => false;

    const loading = harness.manager.loadTrack(nextTrack, 1);
    await flushMicrotasks();
    assert.equal(current.pendingSeek, null);
    assert.equal(seekCandidate.disposed, true);
    assert.equal(seekCandidate.reservationHeld, true);
    assert.equal(prepareCount, 0);
    assert.equal(harness.manager.rollingTransport, current);
    assert.equal(harness.state.currentTrack, oldTrack);

    finishCleanup();
    assert.equal(await loading, false);
    assert.equal(seekCandidate.reservationHeld, false);
    assert.equal(prepareCount, 1);
    assert.equal(harness.manager.rollingTransport, current);
  });
});

test('manual transition cancels a delayed seek before replacement admission', async () => {
  await withAudioContextGlobals({}, async () => {
    const oldTrack = { name: 'Old', path: '/old.wav' };
    const nextTrack = { name: 'Next', path: '/next.wav' };
    const harness = createHarness({
      playlist: [oldTrack, nextTrack],
      currentTrack: oldTrack,
      currentTrackIndex: 0,
      currentTrackPosition: 3,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'rollingPcm'
    });
    let finishCleanup;
    const cleanup = new Promise(resolve => { finishCleanup = resolve; });
    const seekCandidate = {
      reservationHeld: true,
      dispose: () => cleanup.then(() => { seekCandidate.reservationHeld = false; })
    };
    const current = {
      currentTime: 3,
      pendingSeek: { candidate: seekCandidate },
      supersedePendingSeek() {
        const candidate = this.pendingSeek?.candidate;
        this.pendingSeek = null;
        return candidate?.dispose() ?? Promise.resolve();
      }
    };
    harness.manager.rollingTransport = current;
    let prepareCount = 0;
    harness.manager.prepareTrackTransitionRequest = async () => {
      prepareCount++;
      return { playableTrack: nextTrack };
    };
    harness.manager.activatePreparedTrackTransition = async () => false;

    const transitioning = harness.manager.transitionToNextTrack(nextTrack, 1, true);
    await flushMicrotasks();
    assert.equal(current.pendingSeek, null);
    assert.equal(prepareCount, 0);
    assert.equal(harness.manager.rollingTransport, current);
    assert.equal(harness.state.currentTrack, oldTrack);

    finishCleanup();
    assert.equal(await transitioning, false);
    assert.equal(seekCandidate.reservationHeld, false);
    assert.equal(prepareCount, 1);
    assert.equal(harness.manager.rollingTransport, current);
  });
});

test('audio graph replacement waits for delayed seek cleanup before readmission', async () => {
  await withAudioContextGlobals({}, async () => {
    const track = { name: 'Current', path: '/current.wav' };
    const harness = createHarness({
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 3,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'rollingPcm'
    });
    let finishCleanup;
    const cleanup = new Promise(resolve => { finishCleanup = resolve; });
    const seekCandidate = {
      reservationHeld: true,
      dispose: () => cleanup.then(() => { seekCandidate.reservationHeld = false; })
    };
    const current = {
      currentTime: 3,
      pendingSeek: { candidate: seekCandidate },
      supersedePendingSeek() {
        const candidate = this.pendingSeek?.candidate;
        this.pendingSeek = null;
        return candidate?.dispose() ?? Promise.resolve();
      }
    };
    harness.manager.rollingTransport = current;
    let admissionCount = 0;
    harness.manager.preparePlaybackDecisionRecord = () => {
      admissionCount++;
      return null;
    };

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    await flushMicrotasks();
    assert.equal(current.pendingSeek, null);
    assert.equal(admissionCount, 0);
    assert.equal(harness.manager.rollingTransport, current);

    finishCleanup();
    await rebuilding;
    assert.equal(seekCandidate.reservationHeld, false);
    assert.equal(admissionCount, 1);
  });
});

test('next invalidation owns and disposes a rolling transport before prepare publishes aliases', async () => {
  await withAudioContextGlobals({ Worker: class {}, AudioDecoder: class {} }, async () => {
    const track = {
      name: 'pending.wav',
      file: new Blob([new Uint8Array([1])], { type: 'audio/wav' }),
      durationSec: 600,
      sampleRate: 48000,
      channelCount: 2
    };
    const harness = createHarness({ playlist: [track] });
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    harness.manager.rollingEnabledMatrix = [{
      host: 'unknown',
      format: 'wav',
      sampleRate: 48000,
      channelCount: 2,
      lifecycle: 'foreground',
      containerMimeType: 'audio/wav',
      codec: 'pcm-s16',
      decoderConfigCodec: 'pcm-s16',
      profileId: DEFAULT_ROLLING_PCM_PROFILE_ID,
      enabled: true
    }];
    let resolvePrepare;
    let disposeCount = 0;
    let pendingTransport = null;
    harness.manager.createRollingPcmTransport = (role, preparationOwner) => {
      pendingTransport = {
        reservationRole: role,
        preparationOwner,
        failed: false,
        disposed: false,
        prepare: () => new Promise(resolve => { resolvePrepare = resolve; }),
        async dispose() { this.disposed = true; disposeCount++; }
      };
      harness.manager.rollingTransports.add(pendingTransport);
      return pendingTransport;
    };

    const preparing = harness.manager.prepareNextTrackBufferForTrack(track, 0);
    await flushMicrotasks();
    assert.ok(pendingTransport?.preparationOwner);
    const cleanup = harness.manager.clearNextTrackBuffer();
    await cleanup;
    assert.equal(disposeCount, 1);
    resolvePrepare({
      durationSec: 600,
      sampleRate: 48000,
      channelCount: 2,
      totalFrames: 28800000,
      containerMimeType: 'audio/wav',
      codec: 'pcm-s16',
      decoderConfigCodec: 'pcm-s16',
      decoderConfigVerified: true
    });
    await preparing;
    assert.equal(harness.manager.nextBuffer, null);
    assert.equal(harness.manager.nextRollingTransport, null);
    assert.equal(disposeCount, 1);
  });
});

test('Stop waits for prepared rolling-next cleanup after stopping a non-rolling backend', async () => {
  await withAudioContextGlobals({}, async () => {
  const harness = createHarness({
    isPlaying: true,
    isStopped: false,
    playbackMode: 'bufferSource'
  });
  harness.manager.currentBufferSource = createNode(harness.calls, 'stop-current-buffer');
  let finishCleanup;
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const rollingNext = {
    sourceNode: createNode(harness.calls, 'stop-rolling-next'),
    dispose: () => cleanup
  };
  const prepared = { rollingTransport: rollingNext, transport: rollingNext };
  harness.manager.nextBuffer = prepared;
  harness.manager.nextRollingTransport = prepared;

  let settled = false;
  const stopping = harness.manager.stop().then(() => { settled = true; });
  await flushMicrotasks();
  assert.equal(harness.state.isStopped, true);
  assert.equal(harness.manager.nextRollingTransport, null);
  assert.equal(settled, false);

  finishCleanup();
  await stopping;
  assert.equal(settled, true);
  });
});

test('Stop terminally disposes an unaliased registered rolling preparation on a buffer backend', async () => {
  await withAudioContextGlobals({}, async () => {
    const harness = createHarness({
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    harness.manager.currentBufferSource = createNode(harness.calls, 'stop-buffer-source');
    let finishCleanup;
    const cleanup = new Promise(resolve => { finishCleanup = resolve; });
    let disposeCount = 0;
    const pending = {
      preparationOwner: { token: 1 },
      sourceNode: createNode(harness.calls, 'unaliased-rolling-prepare'),
      dispose() { disposeCount++; return cleanup; }
    };
    harness.manager.rollingTransports.add(pending);

    let settled = false;
    const stopping = harness.manager.stop().then(() => { settled = true; });
    await flushMicrotasks();
    assert.equal(disposeCount, 1);
    assert.equal(settled, false);
    finishCleanup();
    await stopping;
    assert.equal(settled, true);
    assert.equal(harness.manager.rollingTransports.size, 0);
  });
});

test('Gapless OFF to ON coalesces cleanup and admits only the latest request', async () => {
  const harness = createHarness({
    isPlaying: true,
    isStopped: false,
    playbackMode: 'rollingPcm'
  });
  let finishCleanup;
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const oldNext = {
    sourceNode: createNode(harness.calls, 'gapless-old-next'),
    dispose: () => cleanup
  };
  const prepared = { rollingTransport: oldNext, transport: oldNext };
  harness.manager.nextBuffer = prepared;
  harness.manager.nextRollingTransport = prepared;
  let preparationCount = 0;
  harness.manager.prepareNextTrackBufferWithRepeatMode = () => { preparationCount++; };

  const disabled = harness.manager.applyGaplessPlaybackPreference(false);
  const enabled = harness.manager.applyGaplessPlaybackPreference(true);
  await flushMicrotasks();
  assert.equal(preparationCount, 0);
  finishCleanup();
  await Promise.all([disabled, enabled]);
  assert.equal(preparationCount, 1);
});

test('manual load awaits rolling cleanup and latest false activation settles loading state', async () => {
  await withAudioContextGlobals({}, async () => {
  const oldTrack = { name: 'Old', path: '/old.wav' };
  const nextTrack = { name: 'Next', path: '/next.wav' };
  const harness = createHarness({
    playlist: [oldTrack, nextTrack],
    currentTrack: oldTrack,
    currentTrackIndex: 0,
    currentTrackPosition: 3,
    isPlaying: true,
    isStopped: false
  });
  let finishCleanup;
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const oldNext = {
    sourceNode: createNode(harness.calls, 'manual-load-old-next'),
    dispose: () => cleanup
  };
  const prepared = { rollingTransport: oldNext, transport: oldNext };
  harness.manager.nextBuffer = prepared;
  harness.manager.nextRollingTransport = prepared;
  let prepareCount = 0;
  harness.manager.prepareTrackTransitionRequest = async () => {
    prepareCount++;
    return { playableTrack: nextTrack };
  };
  harness.manager.activatePreparedTrackLoad = async () => false;

  const loading = harness.manager.loadTrack(nextTrack, 1);
  await flushMicrotasks();
  assert.equal(prepareCount, 0);
  finishCleanup();
  assert.equal(await loading, false);
  assert.equal(prepareCount, 1);
  assert.equal(harness.state.currentTrack, oldTrack);
  assert.equal(harness.state.currentTrackPosition, 3);
  assert.equal(harness.state.isPlaying, true);
  assert.equal(harness.state.isTransitioning, false);
  assert.equal(harness.state.transitionType, null);
  });
});

test('staged activation cannot turn a rejected commit into success', async () => {
  await withAudioContextGlobals({}, async () => {
  const oldTrack = { name: 'Old', path: '/old.wav' };
  const nextTrack = { name: 'Next', path: '/next.wav' };
  const harness = createHarness({
    playlist: [oldTrack, nextTrack],
    currentTrack: oldTrack,
    currentTrackIndex: 0,
    isPlaying: true,
    isStopped: false,
    audioManager: {
      isStagedAudioActivationEnabled: () => true,
      stageAudioActivation: async () => ({ generation: 1 }),
      isSourceConnectedToPipeline: () => true,
      async activateStagedAudioCandidate(stage, callbacks) {
        const candidate = callbacks.acquire(stage);
        assert.equal(callbacks.isCandidateCurrent(candidate, stage), true);
        try { callbacks.commit(candidate, stage); } catch (_) { /* coordinator reports stale success */ }
        return { activated: true };
      }
    }
  });
  harness.manager.prepareTrackTransitionRequest = async () => ({
    track: nextTrack,
    playableTrack: nextTrack,
    descriptor: {},
    decisionRecord: { committedMode: 'buffer' },
    buffer: { duration: 5, numberOfChannels: 2 },
    targetIndex: 1
  });
  harness.manager.commitPreparedTrackCandidate = () => false;

  assert.equal(await harness.manager.transitionToNextTrack(nextTrack, 1), false);
  assert.equal(harness.state.currentTrack, oldTrack);
  assert.equal(harness.state.isTransitioning, false);
  });
});

test('staged rolling freshness rejects a transport that became unprepared', async () => {
  await withAudioContextGlobals({}, async () => {
  const oldTrack = { name: 'Old', path: '/old.wav' };
  const nextTrack = { name: 'Rolling', path: '/rolling.wav' };
  let freshness = null;
  const harness = createHarness({
    playlist: [oldTrack, nextTrack],
    currentTrack: oldTrack,
    currentTrackIndex: 0,
    isPlaying: true,
    isStopped: false,
    audioManager: {
      isStagedAudioActivationEnabled: () => true,
      stageAudioActivation: async () => ({ generation: 1 }),
      isSourceConnectedToPipeline: () => true,
      async activateStagedAudioCandidate(stage, callbacks) {
        const candidate = callbacks.acquire(stage);
        candidate.transport.prepared = false;
        freshness = callbacks.isCandidateCurrent(candidate, stage);
        await callbacks.cleanup(candidate, stage);
        return { activated: false };
      }
    }
  });
  const transport = {
    sourceNode: createNode(harness.calls, 'staged-rolling-source'),
    metadata: { durationSec: 5, sampleRate: 48000, channelCount: 2 },
    prepared: true,
    failed: false,
    disposed: false,
    async dispose() { this.disposed = true; }
  };
  harness.manager.prepareTrackTransitionRequest = async () => ({
    track: nextTrack,
    playableTrack: nextTrack,
    descriptor: {},
    decisionRecord: { committedMode: 'rolling', rollingTransport: transport },
    rollingTransport: transport,
    targetIndex: 1
  });

  assert.equal(await harness.manager.transitionToNextTrack(nextTrack, 1), false);
  assert.equal(freshness, false);
  assert.equal(harness.state.currentTrack, oldTrack);
  assert.equal(harness.state.isTransitioning, false);
  });
});

test('every player source retains volume and mute through seek, scheduling, and private publication', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const harness = createHarness({ calls, isPlaying: true });
    const { manager, audioContext, audioManager } = harness;
    audioManager.ioManager.browserInput = { selected: true };
    let gainSequence = 0;
    audioContext.createGain = () => createNode(calls, `player-gain-${++gainSequence}`);
    manager.setPlayerVolume(12);
    manager.setPlayerMute(true);
    manager.currentBuffer = { duration: 20, numberOfChannels: 2 };
    const first = manager.createBufferSource(manager.currentBuffer, manager.currentInstanceId);
    manager.currentBufferSource = first;
    const firstVolume = manager.playerVolumeGains.get(first);
    assert.equal(firstVolume.gain.value, 0);
    assert.strictEqual(manager.getPipelineSourceNode(first), firstVolume);

    await manager.seekBufferSource(3);
    const seek = manager.currentBufferSource;
    const seekVolume = manager.playerVolumeGains.get(seek);
    assert.notStrictEqual(seek, first);
    assert.equal(manager.playerVolumeGains.has(first), false);
    assert.equal(manager.playerVolumeNodes.has(firstVolume), false);
    assert.equal(seekVolume.gain.value, 0);
    assert.strictEqual(manager.getPipelineSourceNode(seek), seekVolume);

    const scheduled = createNode(calls, 'scheduled-player-source');
    scheduled.buffer = manager.currentBuffer;
    assert.equal(manager.connectScheduledBufferSource(scheduled), true);
    const media = createNode(calls, 'media-player-source');
    assert.equal(manager.connectMediaSource(media), true);
    const privateSource = manager.createBufferSource(manager.currentBuffer, manager.currentInstanceId,
      { privateUntilCommit: true });
    const gate = manager.privatePipelineSourceGates.get(privateSource);
    const privateVolume = manager.playerVolumeGains.get(privateSource);
    assert.strictEqual(manager.getPipelineSourceNode(privateSource), gate);
    assert.equal(gate.gain.value, 0);
    assert.equal(manager.setPrivatePipelineSourceMuted(privateSource, false), true);
    assert.equal(privateVolume.gain.value, 0, 'publication must preserve player mute');
    assert.equal(calls.some(call => call[0] === 'node.connect' &&
      call[1] === privateVolume.name && call[2] === gate.name), true);

    for (const playerSource of [seek, scheduled, media, privateSource]) {
      const volume = manager.playerVolumeGains.get(playerSource);
      assert.equal(volume.gain.value, 0);
      assert.equal(calls.some(call => call[0] === 'node.connect' &&
        call[1] === playerSource.name && call[2] === volume.name), true);
    }
    manager.setPlayerMute(false);
    assert.ok([...manager.playerVolumeNodes].every(node => node.gain.value === .12));
    manager.setPlayerVolume(35);
    assert.ok([...manager.playerVolumeNodes].every(node => node.gain.value === .35));
    const microphone = manager.originalSourceNode;
    assert.equal(manager.ensurePipelineSourceConnected(microphone), true);
    assert.strictEqual(manager.getPipelineSourceNode(microphone), microphone);
    assert.equal(manager.playerVolumeGains.has(microphone), false);
    assert.equal(microphone.gain.value, 1);
    for (const playerSource of [seek, scheduled, media, privateSource]) manager.releasePipelineSource(playerSource);
    assert.equal(manager.playerVolumeNodes.size, 0);
    manager.disconnect();
  });
});

test('ReplayGain scales each player source by its own track and follows volume, mute, and setting changes', async () => {
  const gains = {
    'C:\\Music\\current.flac': { trackGainDb: -6, trackPeak: 0.5, albumGainDb: -12, albumPeak: 0.5 },
    'C:\\Music\\next.flac': { trackGainDb: 6, trackPeak: 0.25, albumGainDb: 0, albumPeak: 0.25 }
  };
  const reads = [];
  const electronAPI = { async readReplayGain(path) { reads.push(path); return gains[path]; } };
  await withAudioContextGlobals({ electronAPI, electronIntegration: { isElectron: true } }, async ({ calls }) => {
    const harness = createHarness({ calls, isPlaying: true });
    const { manager, audioContext } = harness;
    let gainSequence = 0;
    audioContext.createGain = () => createNode(calls, `player-gain-${++gainSequence}`);
    const current = { path: 'C:\\Music\\current.flac' };
    const next = { path: 'C:\\Music\\next.flac' };
    // A converted playable copy shares the ReplayGain of its original track.
    const nextPlayable = { path: 'C:\\Temp\\next.wav', presentationTrack: next };
    harness.state.currentTrack = current;
    manager.audioPlayer.replayGain = { mode: 'off', preampDb: 0, preventClipping: false };
    manager.setPlayerVolume(50);
    const currentSource = createNode(calls, 'current-source');
    const nextSource = createNode(calls, 'next-source');
    manager.preparePlaybackSource(currentSource);
    manager.preparePlaybackSource(nextSource, nextPlayable);
    manager.nextBuffer = { track: next, playableTrack: nextPlayable };
    const currentVolume = manager.playerVolumeGains.get(currentSource);
    const nextVolume = manager.playerVolumeGains.get(nextSource);
    const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} != ${expected}`);
    close(currentVolume.gain.value, .5);
    close(nextVolume.gain.value, .5);

    await manager.applyReplayGainPreference();
    assert.deepEqual(reads, [], 'Off must not read tags');

    manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: false };
    await manager.applyReplayGainPreference();
    assert.deepEqual(reads.sort(), ['C:\\Music\\current.flac', 'C:\\Music\\next.flac']);
    close(currentVolume.gain.value, .5 * 10 ** (-6 / 20));
    close(nextVolume.gain.value, .5 * 10 ** (6 / 20));

    manager.audioPlayer.replayGain = { mode: 'album', preampDb: 0, preventClipping: true };
    await manager.applyReplayGainPreference();
    close(currentVolume.gain.value, .5 * 10 ** (-12 / 20));
    close(nextVolume.gain.value, .5);

    manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: true };
    await manager.applyReplayGainPreference();
    // A 0.25 peak allows +6 dB without clipping.
    close(nextVolume.gain.value, .5 * 10 ** (6 / 20));
    manager.setPlayerMute(true);
    assert.equal(currentVolume.gain.value, 0);
    assert.equal(nextVolume.gain.value, 0);
    manager.setPlayerMute(false);
    manager.setPlayerVolume(20);
    close(currentVolume.gain.value, .2 * 10 ** (-6 / 20));
    // A source recreated later for the current track keeps its factor.
    const recreated = createNode(calls, 'recreated-source');
    manager.preparePlaybackSource(recreated);
    close(manager.playerVolumeGains.get(recreated).gain.value, .2 * 10 ** (-6 / 20));
    assert.equal(reads.length, 2, 'values are read once per track');
    for (const source of [currentSource, nextSource, recreated]) manager.releasePipelineSource(source);
    manager.disconnect();
  });
});

test('gapless prefetch uses a refreshed ReplayGain measurement when decoding finishes', async () => {
  let gainDb = -2;
  const electronAPI = { readReplayGain: async () => ({ trackGainDb: gainDb }) };
  await withAudioContextGlobals({ electronAPI, electronIntegration: { isElectron: true } }, async ({ calls }) => {
    const current = { name: 'Current', path: 'https://example.test/current.wav' };
    const track = { name: 'Next', path: 'C:\\Music\\prefetch-invalidation.flac', data: new Uint8Array([1]) };
    const { manager, audioContext } = createHarness({ calls, playlist: [current, track],
      currentTrack: current, currentTrackIndex: 0 });
    audioContext.createGain = () => createNode(calls, 'player-gain');
    manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: false };
    let finishDecode;
    manager.prepareTrackBuffer = () => new Promise(resolve => { finishDecode = resolve; });
    let gain;
    manager.schedulePreparedBufferTransition = prepared => {
      const source = createNode(calls, 'scheduled-source');
      gain = manager.preparePlaybackSource(source, prepared.playableTrack).gain.value;
      manager.releasePipelineSource(source);
    };
    try {
      const pending = manager.prepareNextTrackBufferForTrack(track, 1);
      await flushMicrotasks();
      assert.equal((await readReplayGain(track)).trackGainDb, -2);
      gainDb = -8;
      await invalidateReplayGain(manager);
      finishDecode({ duration: 20 });
      await pending;
      assert.ok(Math.abs(gain - 10 ** (-8 / 20)) < 1e-12);
    } finally { manager.disconnect(); }
  });
});

for (const operation of ['load', 'prefetch']) {
  test(`ReplayGain enabled during ${operation} preparation applies before the track is published`, async () => {
    const reads = [];
    const readStarted = Promise.withResolvers();
    const electronAPI = {
      readReplayGain(path) {
        reads.push(path);
        return new Promise(resolve => readStarted.resolve(resolve));
      }
    };
    await withAudioContextGlobals({ electronAPI, electronIntegration: { isElectron: true } }, async ({ calls }) => {
      const current = { name: 'Current', path: 'https://example.test/current.wav', data: new Uint8Array([1]) };
      const track = { name: 'Tagged', path: `C:\\Music\\ReplayGain-${operation}.flac`, data: new Uint8Array([2]) };
      const harness = createHarness({ calls, playlist: [current, track],
        currentTrack: operation === 'prefetch' ? current : null, currentTrackIndex: 0 });
      const { manager, audioContext } = harness;
      audioContext.createGain = () => createNode(calls, 'player-gain');
      manager.audioPlayer.replayGain = { mode: 'off', preampDb: 0, preventClipping: false };
      manager.loadMetadata = () => {};
      manager.prepareNextTrackBufferWithRepeatMode = () => {};
      let completeBuffer;
      manager.prepareTrackBuffer = () => new Promise(resolve => { completeBuffer = resolve; });
      let scheduledGain = null;
      manager.schedulePreparedBufferTransition = prepared => {
        const source = createNode(calls, 'scheduled-source');
        scheduledGain = manager.preparePlaybackSource(source, prepared.playableTrack).gain.value;
        manager.releasePipelineSource(source);
      };
      try {
        const pending = operation === 'load'
          ? manager.loadTrack(track, 1)
          : manager.prepareNextTrackBufferForTrack(track, 1);
        await flushMicrotasks();
        assert.equal(typeof completeBuffer, 'function');
        assert.deepEqual(reads, [], 'Off does not parse tags during preparation');
        manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: false };
        await manager.applyReplayGainPreference();
        assert.deepEqual(reads, [], 'the in-flight track is not published yet');
        completeBuffer({ duration: 20 });
        const completeRead = await readStarted.promise;
        assert.deepEqual(reads, [track.path]);
        assert.equal(manager.nextBuffer, null);
        assert.notEqual(harness.state.currentTrack, track);
        completeRead({ trackGainDb: -6 });
        await pending;
        if (operation === 'load') {
          assert.equal(harness.state.currentTrack, track);
          const source = createNode(calls, 'loaded-source');
          scheduledGain = manager.preparePlaybackSource(source).gain.value;
          manager.releasePipelineSource(source);
        } else {
          assert.equal(manager.nextBuffer.track, track);
        }
        assert.ok(Math.abs(scheduledGain - 10 ** (-6 / 20)) < 1e-12, `${scheduledGain}`);
      } finally { manager.disconnect(); }
    });
  });
}

for (const operation of ['load', 'transition']) {
  test(`ReplayGain enabled during ${operation} media readiness is settled before publication`, async () => {
    const reads = [];
    const readStarted = Promise.withResolvers();
    await withAudioContextGlobals({
      audioElements: [{ readyState: 0, duration: Number.NaN }],
      electronIntegration: { isElectron: true },
      electronAPI: { readReplayGain(path) {
        reads.push(path);
        return new Promise(resolve => readStarted.resolve(resolve));
      } }
    }, async ({ calls }) => {
      const track = { name: 'Media tags', path: `C:\\Music\\media-readiness-${operation}.flac`,
        byteLength: 300 * 1024 * 1024 };
      const { manager, state, audioContext } = createHarness({ calls, playlist: [track] });
      audioContext.createGain = () => createNode(calls, 'media-tag-gain');
      manager.audioPlayer.replayGain = { mode: 'off', preampDb: 0, preventClipping: false };
      manager.loadMetadata = () => {};
      manager.prepareNextTrackBufferWithRepeatMode = () => {};
      try {
        const pending = operation === 'load' ? manager.loadTrack(track, 0) : manager.transitionToNextTrack(track, 0);
        await flushMicrotasks();
        const element = FakeAudioElement.instances[0];
        assert.equal(element.readyState, 0);
        manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: false };
        await manager.applyReplayGainPreference();
        assert.deepEqual(reads, [], 'the waiting media document is not published yet');
        element.readyState = 1;
        element.duration = 12;
        element.dispatch('loadedmetadata');
        const completeRead = await readStarted.promise;
        assert.deepEqual(reads, [track.path]);
        assert.notEqual(state.currentTrack, track);
        completeRead({ trackGainDb: -9 });
        assert.equal(await pending, true);
        assert.equal(state.currentTrack, track);
        const gain = manager.playerVolumeGains.get(manager.mediaSource).gain.value;
        assert.ok(Math.abs(gain - 10 ** (-9 / 20)) < 1e-12, `${gain}`);
      } finally { manager.disconnect(); }
    });
  });
}

test('ReplayGain survives a graph rebuild that re-resolves the current catalog track', async () => {
  const reads = [];
  const electronAPI = {
    async readReplayGain(path) {
      reads.push(path);
      return { trackGainDb: -8, trackPeak: null, albumGainDb: null, albumPeak: null };
    }
  };
  await withAudioContextGlobals({ electronAPI, electronIntegration: { isElectron: true } }, async ({ calls }) => {
    const track = {
      name: 'ReplayGain catalog track',
      path: 'D:\\Music\\ReplayGainRebuild.flac',
      libraryTrackId: 'replay-gain-catalog-track',
      sourceKind: 'electron-file'
    };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 4,
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const { manager, audioContext } = harness;
    audioContext.createGain = () => createNode(calls, 'player-gain');
    manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: false };
    manager.setPlayerVolume(100);
    await manager.applyReplayGainPreference();
    // Catalog revalidation hands back a new object for the same entry.
    const revalidated = { ...track };
    harness.audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async () => ({
      handled: false, track: revalidated, ordinal: 0
    });
    manager.createPlaybackDecisionRecord = () => ({
      committedMode: 'buffer',
      decision: { allowMediaFallback: false },
      playableTrack: revalidated
    });
    manager.prepareTrackBuffer = async () => ({ duration: 20 });

    await manager.handleAudioGraphRebuilt();

    assert.equal(harness.state.currentTrack, revalidated);
    const source = createNode(calls, 'rebuilt-source');
    manager.preparePlaybackSource(source);
    const gain = manager.playerVolumeGains.get(source).gain.value;
    assert.ok(Math.abs(gain - 10 ** (-8 / 20)) < 1e-12, `${gain}`);
    assert.deepEqual(reads, [track.path], 'the same file is not read again');
    manager.releasePipelineSource(source);
    manager.disconnect();
  });
});

test('ReplayGain enabled during graph buffer decoding follows the revalidated track into resumed playback', async () => {
  const reads = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: { async readReplayGain(path) { reads.push(path); return { trackGainDb: -7 }; } }
  }, async ({ calls }) => {
    const track = { name: 'Rebuilt tags', path: 'C:\\Music\\ReplayGain-late-graph.flac',
      sourceKind: 'electron-file', libraryTrackId: 'replay-gain-late-graph' };
    const revalidated = { ...track };
    const { manager, audioContext, audioPlayer, state } = createHarness({ calls,
      playlist: [track], currentTrack: track, currentTrackIndex: 0, currentTrackPosition: 4,
      isPlaying: true, isPaused: false, isStopped: false, playbackMode: 'bufferSource' });
    audioContext.createGain = () => createNode(calls, 'rebound-tag-gain');
    manager.currentBuffer = { duration: 20 };
    manager.currentBufferSource = createNode(calls, 'old-rebound-tag-source');
    manager.audioPlayer.replayGain = { mode: 'off', preampDb: 0, preventClipping: false };
    audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async () => ({
      handled: false, track: revalidated, ordinal: 0
    });
    manager.createPlaybackDecisionRecord = () => ({ committedMode: 'buffer',
      decision: { allowMediaFallback: false }, playableTrack: revalidated });
    let completeBuffer;
    manager.prepareTrackBuffer = () => new Promise(resolve => { completeBuffer = resolve; });
    manager.loadMetadata = () => {};
    manager.prepareNextTrackBufferWithRepeatMode = () => {};
    try {
      const rebuilding = manager.handleAudioGraphRebuilt();
      await flushMicrotasks();
      assert.equal(typeof completeBuffer, 'function');
      assert.deepEqual(reads, [], 'Off skips tag parsing during decoding');
      manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: false };
      await manager.applyReplayGainPreference();
      assert.equal(state.currentTrack, track, 'preference updates still see the old identity');
      assert.equal(manager.replayGains.has(revalidated), false);
      completeBuffer({ duration: 20 });
      await rebuilding;
      assert.equal(state.currentTrack, revalidated);
      assert.equal(state.isPlaying, true);
      const gain = manager.playerVolumeGains.get(manager.currentBufferSource).gain.value;
      assert.ok(Math.abs(gain - 10 ** (-7 / 20)) < 1e-12, `${gain}`);
      assert.deepEqual(reads, [track.path], 'the revalidated identity reuses the file tag read');
    } finally { manager.disconnect(); }
  });
});

test('every player source gets a silent stereo floor so mono upmixes without channel metadata', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const routing = [];
    let nodeSequence = 0;
    const makeRoutingNode = name => ({
      name,
      buffer: null,
      onended: null,
      gain: { value: 1 },
      connect(target, output = 0, input = 0) {
        routing.push([name, target?.name, output, input]);
      },
      disconnect() {
        routing.push([name, 'disconnect']);
      },
      start() {},
      stop() {}
    });
    const audioContext = {
      currentTime: 0,
      destination: { channelCount: 8 },
      createBufferSource: () => makeRoutingNode(`buffer-source-${++nodeSequence}`),
      createGain: () => makeRoutingNode(`gain-${++nodeSequence}`)
    };
    const harness = createHarness({ calls, audioContext });
    const { manager } = harness;
    // A stale or metadata-free current track must not decide the routing.
    harness.state.currentTrack = { name: 'dropped.ogg', channels: 2 };

    const privateSource = manager.createBufferSource({ duration: 1, numberOfChannels: 1 }, 1,
      { privateUntilCommit: true });
    const scheduled = makeRoutingNode('scheduled-source');
    scheduled.buffer = { numberOfChannels: 1 };
    assert.equal(manager.connectScheduledBufferSource(scheduled), true);
    const media = makeRoutingNode('media-source');
    assert.equal(manager.connectMediaSource(media), true);
    const rollingBus = makeRoutingNode('rolling-bus');
    manager.preparePlaybackSource(rollingBus);

    for (const source of [privateSource, scheduled, media, rollingBus]) {
      const volume = manager.playerVolumeGains.get(source);
      const floor = manager.playbackStereoFloors.get(source);
      assert.ok(volume && floor && floor !== volume, source.name);
      assert.equal(floor.channelCount, 2);
      assert.equal(floor.channelCountMode, 'explicit');
      assert.equal(floor.gain.value, 0);
      assert.equal(volume.channelCountMode ?? 'max', 'max', 'volume must mix to the widest input');
      assert.equal(volume.channelInterpretation ?? 'speakers', 'speakers', 'mono must upmix to L and R');
      for (const [from, to] of [[source, floor], [floor, volume], [source, volume]]) {
        assert.equal(routing.some(([a, b]) => a === from.name && b === to.name), true,
          `${source.name}: ${from.name} -> ${to.name}`);
      }
    }
    assert.equal(manager.preparePlaybackSource(media), manager.playerVolumeGains.get(media));
    assert.equal(routing.filter(([from]) => from === 'media-source').length, 2, 'preparation is idempotent');

    const managedMediaSource = manager.getPipelineSourceNode(media);
    assert.strictEqual(managedMediaSource, manager.playerVolumeGains.get(media));
    assert.strictEqual(harness.audioManager.sourceNode, managedMediaSource);
    assert.strictEqual(harness.audioManager.ioManager.sourceNode, managedMediaSource);
    const pipelineSources = AudioManager.prototype._getPipelineInputSources.call({
      _connectedPipelineSources: new Set([managedMediaSource]),
      ioManager: harness.audioManager.ioManager
    });
    assert.deepEqual([...pipelineSources], [managedMediaSource]);
    assert.equal(pipelineSources.has(media), false);

    for (const source of [privateSource, scheduled, media, rollingBus]) {
      const floor = manager.playbackStereoFloors.get(source);
      manager.releasePipelineSource(source);
      assert.equal(manager.playbackStereoFloors.has(source), false);
      assert.equal(routing.some(([from, to]) => from === floor.name && to === 'disconnect'), true);
    }
    assert.equal(manager.playerVolumeNodes.size, 0);
  });
});

test('buffer source lifecycle and graph rebuilds keep playback recoverable', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const harness = createHarness({ calls, state: { isStopped: false } });
    const { audioPlayer, manager, playlist, state } = harness;

    manager.handleTrackEnded = () => calls.push(['manager.handleTrackEnded']);
    manager.currentInstanceId = 7;
    const bufferSource = manager.createBufferSource({ duration: 8 }, 7);
    const pipelineSource = manager.getPipelineSourceNode(bufferSource);
    bufferSource.onended();
    assert.equal(calls.some(call => call[0] === 'manager.handleTrackEnded'), true);
    assert.equal(calls.some(call => call[0] === 'disconnectSourceFromPipeline' &&
      call[1] === pipelineSource.name), true);

    state.isStopped = true;
    bufferSource.onended();
    state.isStopped = false;
    state.isTransitioning = true;
    bufferSource.onended();

    manager.currentBufferSource = createNode(calls, 'currentBufferSource');
    manager.mediaSource = createNode(calls, 'mediaSource');
    audioPlayer.audioElement = new Audio();
    manager.bufferMonitoringInterval = 9;
    manager.detachCurrentGraphNodesForRebind();
    assert.equal(manager.currentBufferSource, null);
    assert.equal(manager.mediaSource, null);
    assert.equal(manager.currentInstanceId, 8);

    manager.setupEventHandlers();
    manager.detachAudioElementForGraphRebuild();
    assert.equal(audioPlayer.audioElement, null);

    manager.currentBufferSource = createNode(calls, 'rebindingBuffer');
    manager.bufferDuration = 5;
    manager.bufferStartTime = 7;
    assert.equal(manager.getPlaybackPositionForGraphRebind({ playbackMode: 'bufferSource', currentTrackDuration: 5 }), 3);
    audioPlayer.audioElement = new Audio();
    audioPlayer.audioElement.currentTime = 4;
    assert.equal(manager.getPlaybackPositionForGraphRebind({ playbackMode: 'audioElement' }), 4);
    assert.equal(manager.getPlaybackPositionForGraphRebind({ currentTrackPosition: -3 }), 0);

    assert.equal(manager.getTrackForGraphRebind({ currentTrack: playlist[1] }), playlist[1]);
    assert.equal(manager.getTrackForGraphRebind({}), playlist[0]);
    harness.state.currentTrackIndex = -1;
    assert.equal(manager.getTrackForGraphRebind({}), null);

    const noContext = createHarness({ calls, audioManager: { audioContext: null } });
    await noContext.manager.handleAudioGraphRebuilt();

    const noTrack = createHarness({ calls, currentTrackIndex: -1 });
    await noTrack.manager.handleAudioGraphRebuilt();
    assert.equal(noTrack.state.isTransitioning, false);

    const success = createHarness({
      calls,
      currentTrackIndex: 0,
      isPlaying: true,
      state: { currentTrack: playlist[0], playbackMode: 'bufferSource', currentTrackPosition: 2 }
    });
    success.manager.prepareTrackBuffer = async () => ({ duration: 10 });
    success.manager.playBufferSource = async () => calls.push(['playBufferSource']);
    success.manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['prepareNext']);
    await success.manager.handleAudioGraphRebuilt();
    assert.equal(calls.some(call => call[0] === 'playBufferSource'), true);

    const fallback = createHarness({
      calls,
      currentTrackIndex: 0,
      isPaused: true,
      state: { currentTrack: playlist[0], playbackMode: 'bufferSource', currentTrackPosition: 30 },
      audioElements: [{ readyState: 0, duration: 5 }]
    });
    fallback.manager.prepareTrackBuffer = async () => { throw new Error('decode failed'); };
    await fallback.manager.handleAudioGraphRebuilt();
    const reboundElement = fallback.audioPlayer.audioElement;
    reboundElement.dispatch('loadedmetadata');
    assert.equal(reboundElement.currentTime, 12);
  });
});

test('structured fallback decode authority is consumed once and graph rebuild reuses its buffer', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const file = new FakeFile('exception.flac', new Uint8Array(1024).buffer);
    let sourceReads = 0;
    file.arrayBuffer = async () => {
      sourceReads += 1;
      return file._buffer;
    };
    const track = {
      name: 'exception.flac',
      file,
      durationSec: 1,
      sampleRate: 48000,
      channelCount: 2
    };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      isPaused: true,
      isStopped: false,
      playbackMode: 'bufferSource',
      audioContextOptions: {
        decodedBuffer: {
          duration: 1,
          length: 48000,
          numberOfChannels: 2,
          sampleRate: 48000
        }
      }
    });
    const descriptor = harness.manager.createPlaybackSourceDescriptor(track);
    const baseRecord = harness.manager.createPlaybackDecisionRecord(track, descriptor);
    const error = Object.assign(new Error('partial-decode-unsupported'), {
      code: 'partial-decode-unsupported',
      partialDecodeFailure: Object.freeze({
        reason: 'partial-decode-unsupported',
        format: 'flac',
        sourceByteLength: file.size,
        decodedPcmBytes: 48000 * 2 * Float32Array.BYTES_PER_ELEMENT,
        verified: true
      })
    });
    const decisionRecord = harness.manager.createPartialDecodeFallbackRecord(
      baseRecord,
      error,
      'candidate',
      { sourceGeneration: 73 }
    );
    assert.equal(decisionRecord.committedMode, 'buffer');
    const admittedBuffer = await harness.manager.prepareTrackBuffer(
      track,
      null,
      true,
      descriptor,
      decisionRecord
    );
    assert.equal(sourceReads, 1);
    assert.equal(calls.filter(call => call[0] === 'audioContext.decodeAudioData').length, 1);
    assert.equal(harness.manager.rollingReservationLedger.totalReservedBytes(),
      48000 * 2 * Float32Array.BYTES_PER_ELEMENT);

    harness.manager.currentBuffer = admittedBuffer;
    harness.manager.currentPlaybackDecision = decisionRecord;
    harness.manager.currentBufferSource = createNode(calls, 'old-fallback-source');
    harness.state.currentTrack = track;
    harness.state.currentTrackIndex = 0;
    harness.state.playbackMode = 'bufferSource';
    await harness.manager.handleAudioGraphRebuilt();

    assert.equal(harness.manager.currentBuffer, admittedBuffer);
    assert.equal(sourceReads, 1);
    assert.equal(calls.filter(call => call[0] === 'audioContext.decodeAudioData').length, 1);
    assert.equal(calls.some(call => call[0] === 'disconnectSourceFromPipeline' &&
      call[1] === 'old-fallback-source'), true);
    await assert.rejects(
      harness.manager.prepareTrackBuffer(track, null, true, descriptor, decisionRecord),
      candidateError => candidateError?.code === 'partial-decode-authority-consumed'
    );
    assert.equal(sourceReads, 1);
    assert.equal(harness.manager.rollingReservationLedger.totalReservedBytes(),
      48000 * 2 * Float32Array.BYTES_PER_ELEMENT);
  });
});

test('structured fallback reserves aggregate bytes before read and releases admitted PCM on cleanup', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const createAdmission = (manager, track, generation) => {
      const descriptor = manager.createPlaybackSourceDescriptor(track);
      const record = manager.createPlaybackDecisionRecord(track, descriptor);
      return {
        descriptor,
        record: manager.createPartialDecodeFallbackRecord(
          record,
          Object.assign(new Error('partial-decode-unsupported'), {
            code: 'partial-decode-unsupported',
            partialDecodeFailure: Object.freeze({
              reason: 'partial-decode-unsupported',
              format: 'flac',
              sourceByteLength: track.file.size,
              decodedPcmBytes: 48000 * 2 * Float32Array.BYTES_PER_ELEMENT,
              verified: true
            })
          }),
          'candidate',
          { sourceGeneration: generation }
        )
      };
    };
    const rejectedFile = new FakeFile('aggregate-rejected.flac', new Uint8Array(1024).buffer);
    let rejectedReads = 0;
    rejectedFile.arrayBuffer = async () => {
      rejectedReads += 1;
      return rejectedFile._buffer;
    };
    const rejectedTrack = {
      name: rejectedFile.name,
      file: rejectedFile,
      durationSec: 1,
      sampleRate: 48000,
      channelCount: 2
    };
    const audioContextOptions = {
      decodedBuffer: {
        duration: 1,
        length: 48000,
        numberOfChannels: 2,
        sampleRate: 48000
      }
    };
    const rejectedHarness = createHarness({ calls, audioContextOptions });
    const rejectedAdmission = createAdmission(rejectedHarness.manager, rejectedTrack, 81);
    const admittedBytes = rejectedFile.size + (48000 * 2 * Float32Array.BYTES_PER_ELEMENT);
    rejectedHarness.manager.rollingReservationLedger = new RollingPcmAdmissionLedger({
      aggregateByteCap: admittedBytes - 1
    });

    await assert.rejects(
      rejectedHarness.manager.prepareTrackBuffer(
        rejectedTrack,
        null,
        true,
        rejectedAdmission.descriptor,
        rejectedAdmission.record
      ),
      error => error?.code === 'partial-decode-aggregate-budget'
    );
    assert.equal(rejectedReads, 0);
    assert.equal(calls.filter(call => call[0] === 'audioContext.decodeAudioData').length, 0);
    assert.equal(rejectedHarness.manager.rollingReservationLedger.totalReservedBytes(), 0);

    const admittedFile = new FakeFile('aggregate-admitted.flac', new Uint8Array(1024).buffer);
    const admittedTrack = {
      name: admittedFile.name,
      file: admittedFile,
      durationSec: 1,
      sampleRate: 48000,
      channelCount: 2
    };
    const admittedHarness = createHarness({ calls, audioContextOptions });
    const admission = createAdmission(admittedHarness.manager, admittedTrack, 82);
    const buffer = await admittedHarness.manager.prepareTrackBuffer(
      admittedTrack,
      null,
      true,
      admission.descriptor,
      admission.record
    );
    const pcmBytes = 48000 * 2 * Float32Array.BYTES_PER_ELEMENT;
    assert.equal(admittedHarness.manager.rollingReservationLedger.totalReservedBytes(), pcmBytes);
    admittedHarness.manager.cleanupPreparedTransitionCandidate({
      mode: 'bufferSource',
      buffer,
      source: createNode(calls, 'aggregate-admitted-source'),
      committed: false,
      cleaned: false
    });
    assert.equal(admittedHarness.manager.rollingReservationLedger.totalReservedBytes(), 0);
  });
});

for (const operation of ['load', 'prefetch', 'selection']) {
  test(`structured fallback ${operation} releases prepared PCM when superseded during ReplayGain`, async () => {
    const readStarted = Promise.withResolvers();
    await withAudioContextGlobals({
      electronIntegration: { isElectron: true },
      electronAPI: { readReplayGain() { return new Promise(resolve => readStarted.resolve(resolve)); } }
    }, async ({ calls }) => {
      const file = new FakeFile(`stale-tags-${operation}.flac`, new Uint8Array(1024).buffer);
      const track = { name: file.name, file, path: `C:\\Music\\${file.name}`,
        durationSec: 1, sampleRate: 48000, channelCount: 2 };
      const current = { name: 'Current', path: 'https://example.test/current.wav' };
      const { manager } = createHarness({ calls, playlist: [current, track], currentTrack: current,
        audioContextOptions: { decodedBuffer: { duration: 1, length: 48000, numberOfChannels: 2, sampleRate: 48000 } } });
      const descriptor = manager.createPlaybackSourceDescriptor(track);
      const record = manager.createPartialDecodeFallbackRecord(
        manager.createPlaybackDecisionRecord(track, descriptor),
        Object.assign(new Error('partial-decode-unsupported'), { code: 'partial-decode-unsupported',
          partialDecodeFailure: Object.freeze({ reason: 'partial-decode-unsupported', format: 'flac',
            sourceByteLength: file.size, decodedPcmBytes: 48000 * 2 * Float32Array.BYTES_PER_ELEMENT, verified: true }) }),
        'candidate', { sourceGeneration: 93 });
      manager.preparePlaybackDecisionRecord = () => record;
      manager.audioPlayer.replayGain = { mode: 'track', preampDb: 0, preventClipping: false };
      let currentSelection = true;
      try {
        const pending = operation === 'load' ? manager.loadTrack(track, 1)
          : operation === 'prefetch' ? manager.prepareNextTrackBufferForTrack(track, 1)
            : manager.prepareTrackSelection(track, () => currentSelection);
        const completeRead = await readStarted.promise;
        assert.equal(manager.rollingReservationLedger.totalReservedBytes(), 48000 * 2 * Float32Array.BYTES_PER_ELEMENT);
        if (operation === 'prefetch') manager.clearNextTrackBuffer();
        else if (operation === 'selection') currentSelection = false;
        else manager.beginLoadRequest(current, 0);
        completeRead({ trackGainDb: -6 });
        await pending;
        assert.equal(manager.rollingReservationLedger.totalReservedBytes(), 0);
        assert.equal(manager.nextBuffer, null);
      } finally { manager.disconnect(); }
    });
  });
}

test('graph rebuild starts with a synchronous barrier and converges non-playing on rebind failure', async () => {
  await withAudioContextGlobals({
    audioElements: [{ paused: false, currentTime: 0.5, duration: 2 }]
  }, async ({ calls }) => {
    const track = {
      name: 'Region',
      path: 'https://example.test/album.flac',
      startFrame: 0,
      endFrame: 75,
      durationSec: 1,
      physicalSourceKey: 'album'
    };
    const audioElement = new Audio();
    audioElement.playbackRate = 1;
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'audioElement',
      audioElement
    });
    harness.manager.activeSourceGeneration = 1;
    harness.manager.sourceGenerationSequence = 1;
    const activeRegion = harness.manager.setValidatedActiveRegion(track, 1);
    harness.manager.regionBoundaryTimer = setTimeout(() => {}, 10_000);
    harness.manager.activeNextBufferRequest = { token: 1, track };
    harness.manager.nextBuffer = { track };
    const scheduledSource = createNode(calls, 'scheduledBeforeGraphRebuild');
    harness.manager.scheduledBufferTransition = {
      source: scheduledSource,
      cancelled: false
    };
    let resolveRebind;
    harness.manager.rebindAudioElementAfterGraphRebuild = () => new Promise(resolve => {
      resolveRebind = resolve;
    });

    const rebuilding = harness.manager.handleAudioGraphRebuilt();

    assert.equal(harness.state.isTransitioning, true);
    assert.equal(harness.manager.activeNextBufferRequest, null);
    assert.equal(harness.manager.nextBuffer, null);
    assert.equal(harness.manager.scheduledBufferTransition, null);
    assert.equal(harness.manager.regionBoundaryTimer, null);
    assert.equal(calls.some(call => call[0] === 'node.stop' &&
      call[1] === 'scheduledBeforeGraphRebuild'), true);
    assert.equal(harness.manager.commitRegionBoundary(
      activeRegion.sourceGeneration,
      harness.manager.regionBoundaryArmToken
    ), false);
    assert.equal(activeRegion.boundaryCommitted, false);

    resolveRebind(false);
    await rebuilding;

    assert.equal(harness.state.isTransitioning, false);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.state.isPaused, true);
    assert.equal(audioElement.paused, true);
    assert.equal(harness.audioPlayer.audioElement, null);
    assert.equal(harness.manager.activeRegion, null);
    assert.equal(harness.manager.regionBoundaryTimer, null);
  });
});

test('region boundary immediately delegates pending and stale plans without a late commit', async () => {
  await withAudioContextGlobals({
    audioElements: [
      { paused: false, currentTime: 1, duration: 2 },
      { paused: false, currentTime: 1, duration: 2 }
    ]
  }, async ({ calls }) => {
    for (const planState of ['pending', 'stale']) {
      const track = {
        name: `Region ${planState}`,
        path: `https://example.test/${planState}.flac`,
        startFrame: 0,
        endFrame: 75,
        durationSec: 1,
        physicalSourceKey: planState
      };
      const audioElement = new Audio();
      audioElement.playbackRate = 1;
      const harness = createHarness({
        calls,
        playlist: [track],
        currentTrack: track,
        currentTrackIndex: 0,
        isPlaying: true,
        isStopped: false,
        playbackMode: 'audioElement',
        audioElement
      });
      harness.manager.activeSourceGeneration = 1;
      const activeRegion = harness.manager.setValidatedActiveRegion(track, 1);
      const plan = { nextTrack: track, nextOrdinal: 0, preparedRequest: {} };
      let resolvePlan;
      if (planState === 'pending') {
        activeRegion.transportPlanPending = true;
        activeRegion.transportPlanPromise = new Promise(resolve => { resolvePlan = resolve; });
      } else {
        activeRegion.transportPlan = plan;
      }
      harness.audioPlayer.playbackManager.isPlannedRegionMoveCurrent = () => false;
      harness.audioPlayer.playbackManager.isPlannedAutomaticMoveCurrent = () => false;
      harness.manager.transitionPreparedAutomaticMove = () => {
        calls.push(['unexpectedLateRegionTransition', planState]);
      };
      const endedBefore = calls.filter(call => call[0] === 'playback.onTrackEnded').length;

      assert.equal(harness.manager.commitRegionBoundary(1), true);
      assert.equal(calls.filter(call => call[0] === 'playback.onTrackEnded').length, endedBefore + 1);

      resolvePlan?.(plan);
      await activeRegion.transportPlanPromise;
      await flushMicrotasks();
      assert.equal(calls.some(call => call[0] === 'unexpectedLateRegionTransition' &&
        call[1] === planState), false);
    }
  });
});

test('a late buffer graph rebuild cannot overwrite a newer track load', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'Old', path: '/old.wav', data: new Uint8Array([1]) },
      { name: 'New', path: '/new.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist,
      currentTrackIndex: 0,
      state: {
        currentTrack: playlist[0],
        playbackMode: 'bufferSource',
        isPlaying: true,
        isStopped: false
      }
    });
    let releaseBuffer;
    let markPreparationStarted;
    const preparationStarted = new Promise(resolve => {
      markPreparationStarted = resolve;
    });
    harness.manager.prepareTrackBuffer = () => new Promise(resolve => {
      releaseBuffer = resolve;
      markPreparationStarted();
    });
    harness.manager.playBufferSource = async () => calls.push(['staleGraphPlay']);

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    await preparationStarted;
    Object.assign(harness.state, {
      currentTrack: playlist[1],
      currentTrackIndex: 1,
      isTransitioning: true,
      transitionType: 'loading'
    });
    harness.manager.beginLoadRequest(playlist[1], 1);
    releaseBuffer({ duration: 10 });
    await rebuilding;

    assert.equal(harness.state.currentTrack, playlist[1]);
    assert.equal(harness.state.currentTrackIndex, 1);
    assert.equal(harness.manager.currentBuffer, null);
    assert.equal(calls.some(call => call[0] === 'staleGraphPlay'), false);
  });
});

test('delayed media graph rebuild failure detaches the obsolete backend before a later reset succeeds', async () => {
  await withAudioContextGlobals({
    audioElements: [
      { readyState: 1, duration: 20, currentTime: 5, src: 'https://example.test/old.flac', paused: false },
      { readyState: 0, duration: Number.NaN },
      { readyState: 1, duration: 20 }
    ]
  }, async ({ calls, objectUrls }) => {
    const track = { name: 'Remote', path: 'https://example.test/remote.flac' };
    const oldElement = new Audio();
    let oldSource = null;
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 5,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'audioElement',
      audioElement: oldElement,
      audioManager: {
        isSourceConnectedToPipeline(source) {
          return source?.name === 'gain';
        }
      }
    });
    harness.manager.setupEventHandlers();
    oldSource = setConnectedMediaSource(harness, 'oldGraphMediaSource');
    harness.manager.currentObjectURL = 'blob:old-graph-media';
    assert.equal(harness.audioManager.isSourceConnectedToPipeline(oldSource), false);

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    await flushMicrotasks();
    const candidate = FakeAudioElement.instances[1];
    assert.ok(candidate);
    assert.equal(harness.audioPlayer.audioElement, oldElement);
    assert.equal(harness.manager.mediaSource, oldSource);
    assert.equal(harness.manager.currentObjectURL, 'blob:old-graph-media');
    const loadIndex = calls.findIndex(call => call[0] === 'audio.load' &&
      call[1] === 'https://example.test/remote.flac');
    const metadataListenerIndex = calls.findLastIndex(call =>
      call[0] === 'audio.addEventListener' && call[1] === 'loadedmetadata');
    assert.ok(metadataListenerIndex >= 0 && metadataListenerIndex < loadIndex);
    assert.equal((candidate.listeners.get('loadedmetadata') || []).length, 1);

    candidate.error = { code: 3 };
    candidate.dispatch('error');
    await rebuilding;

    assert.equal(harness.audioPlayer.audioElement, null);
    assert.equal(harness.manager.mediaSource, null);
    assert.equal(harness.manager.currentObjectURL, null);
    assert.equal(harness.state.currentTrack, track);
    assert.equal(harness.state.currentTrackPosition, 5);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.state.isPaused, true);
    assert.equal(harness.state.isTransitioning, false);
    assert.equal(harness.manager.getPowerSourceStatus().state, 'not-required');
    assert.equal(calls.some(call => call[0] === 'node.disconnect' && call[1] === 'oldGraphMediaSource'), true);
    assert.equal(candidate.src, '');
    assert.equal((candidate.listeners.get('loadedmetadata') || []).length, 0);
    assert.equal((candidate.listeners.get('error') || []).length, 0);
    assert.equal(objectUrls.some(call => call[0] === 'revoke' && call[1] === 'blob:old-graph-media'), true);

    await harness.manager.handleAudioGraphRebuilt();
    assert.equal(harness.audioPlayer.audioElement, FakeAudioElement.instances[2]);
    assert.equal(harness.state.currentTrack, track);
    assert.equal(harness.state.currentTrackPosition, 5);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.state.isPaused, true);
    assert.equal(harness.state.isTransitioning, false);
    assert.equal(harness.manager.getPowerSourceStatus().state, 'not-required');
    assert.equal(objectUrls.some(call => call[0] === 'revoke' && call[1] === 'blob:old-graph-media'), true);
  });
});

test('region graph rebuild timeout detaches the obsolete source without restarting monitoring', async () => {
  await withAudioContextGlobals({
    audioElements: [{ readyState: 0, duration: Number.NaN }]
  }, async ({ calls, intervals, timers }) => {
    const track = {
      name: 'Remote region',
      path: 'https://example.test/album.flac',
      startFrame: 750,
      endFrame: 1500,
      durationSec: 10
    };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 4,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const oldSource = createNode(calls, 'oldRegionGraphSource');
    harness.manager.currentBuffer = { duration: 10 };
    harness.manager.currentBufferSource = oldSource;
    harness.manager.currentObjectURL = 'blob:old-region-graph';
    harness.manager.setupBufferMonitoring();
    assert.equal(intervals.size, 1);

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    assert.equal(intervals.size, 0);
    await flushMicrotasks();
    const candidate = FakeAudioElement.instances[0];
    const readinessTimeout = timers.find(timer => timer.delay === 15_000);
    assert.ok(candidate);
    assert.ok(readinessTimeout);
    assert.equal(harness.manager.currentBufferSource, oldSource);
    readinessTimeout.fn();
    await rebuilding;

    assert.equal(harness.manager.currentBufferSource, null);
    assert.equal(harness.manager.currentBuffer, null);
    assert.equal(harness.manager.currentObjectURL, null);
    assert.equal(harness.state.currentTrack, track);
    assert.equal(harness.state.currentTrackPosition, 4);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.state.isPaused, true);
    assert.equal(harness.state.isTransitioning, false);
    assert.equal(candidate.src, '');
    assert.equal((candidate.listeners.get('loadedmetadata') || []).length, 0);
    assert.equal((candidate.listeners.get('error') || []).length, 0);
    assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === 'oldRegionGraphSource'), true);
    assert.equal(calls.some(call => call[0] === 'node.disconnect' && call[1] === 'oldRegionGraphSource'), true);
    assert.equal(intervals.size, 0);
  });
});

test('superseded media graph rebuild ignores late readiness after the newer candidate commits', async () => {
  await withAudioContextGlobals({
    audioElements: [
      { readyState: 0, duration: Number.NaN },
      { readyState: 1, duration: 18 }
    ]
  }, async ({ calls }) => {
    const track = { name: 'Remote', path: 'https://example.test/superseded.flac' };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 3,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const oldSource = createNode(calls, 'oldSupersededGraphSource');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    harness.manager.bufferDuration = 8;
    harness.manager.bufferStartTime = 7;

    const firstRebuild = harness.manager.handleAudioGraphRebuilt();
    await flushMicrotasks();
    const lateCandidate = FakeAudioElement.instances[0];
    assert.ok(lateCandidate);

    const secondRebuild = harness.manager.handleAudioGraphRebuilt();
    await Promise.all([firstRebuild, secondRebuild]);
    const committedElement = FakeAudioElement.instances[1];
    const committedSource = harness.manager.mediaSource;
    assert.equal(harness.audioPlayer.audioElement, committedElement);
    assert.ok(committedSource);
    assert.equal(harness.state.currentTrack, track);
    assert.equal(harness.state.currentTrackPosition, 3);
    assert.equal(calls.filter(call => call[0] === 'state.updateState' &&
      call[2] === 'Audio graph rebuilt and audio element rebound').length, 1);

    lateCandidate.readyState = 1;
    lateCandidate.duration = 18;
    lateCandidate.dispatch('loadedmetadata');
    await flushMicrotasks();
    assert.equal(harness.audioPlayer.audioElement, committedElement);
    assert.equal(harness.manager.mediaSource, committedSource);
    assert.equal(harness.state.currentTrack, track);
    assert.equal((lateCandidate.listeners.get('loadedmetadata') || []).length, 0);
    assert.equal((lateCandidate.listeners.get('error') || []).length, 0);
  });
});

test('media graph readiness preserves pause and stop, including a later play intent', async () => {
  for (const { command, playBeforeReady } of [
    { command: 'pause', playBeforeReady: false },
    { command: 'pause', playBeforeReady: true },
    { command: 'stop', playBeforeReady: false },
    { command: 'stop', playBeforeReady: true }
  ]) {
    await withAudioContextGlobals({
      audioElements: [
        { readyState: 1, duration: 20, currentTime: 6, paused: false },
        { readyState: 0, duration: Number.NaN }
      ]
    }, async ({ calls }) => {
      const track = { name: 'Remote', path: `https://example.test/${command}.flac` };
      const oldElement = new Audio();
      const harness = createHarness({
        calls,
        playlist: [track],
        currentTrack: track,
        currentTrackIndex: 0,
        currentTrackPosition: 2,
        isPlaying: true,
        isStopped: false,
        playbackMode: 'audioElement',
        audioElement: oldElement
      });
      const oldSource = setConnectedMediaSource(harness, `oldMediaSource-${command}`);

      const rebuilding = harness.manager.handleAudioGraphRebuilt();
      await flushMicrotasks();
      const candidate = FakeAudioElement.instances[1];
      assert.ok(candidate, `${command} candidate`);

      await harness.manager[command]();
      if (playBeforeReady) assert.equal(await harness.manager.play(), true, `${command} then play`);
      assert.equal(oldElement.paused, false, `${command} old backend`);
      candidate.readyState = 1;
      candidate.duration = 20;
      candidate.dispatch('loadedmetadata');
      await rebuilding;

      const expectedPosition = command === 'stop' ? 0 : 6;
      assert.equal(harness.audioPlayer.audioElement, candidate, command);
      assert.notEqual(harness.manager.mediaSource, oldSource, command);
      assert.equal(harness.audioPlayer.audioContext, harness.audioContext, command);
      assert.equal(candidate.currentTime, expectedPosition, command);
      assert.equal(candidate.paused, !playBeforeReady, command);
      assert.equal(harness.state.currentTrackPosition, expectedPosition, command);
      assert.equal(harness.state.isPlaying, playBeforeReady, command);
      assert.equal(harness.state.isPaused, !playBeforeReady && command === 'pause', command);
      assert.equal(harness.state.isStopped, !playBeforeReady && command === 'stop', command);
      assert.equal(harness.state.isTransitioning, false, command);
      assert.equal(harness.manager.activeGraphRebuildRequest, null, command);

      if (!playBeforeReady) {
        assert.equal(await harness.manager.playAudioElement(), true, `${command} replay`);
        assert.equal(harness.audioPlayer.audioElement, candidate, `${command} replay element`);
        assert.equal(candidate.paused, false, `${command} replay state`);
      }
    });
  }
});

test('buffer graph decode preserves pause and stop, including a later play intent', async () => {
  for (const { command, playBeforeReady } of [
    { command: 'pause', playBeforeReady: false },
    { command: 'pause', playBeforeReady: true },
    { command: 'stop', playBeforeReady: false },
    { command: 'stop', playBeforeReady: true }
  ]) {
    await withAudioContextGlobals({}, async ({ calls }) => {
      const track = { name: 'Local', path: `/${command}.wav`, data: new Uint8Array([1]) };
      const harness = createHarness({
        calls,
        playlist: [track],
        currentTrack: track,
        currentTrackIndex: 0,
        currentTrackPosition: 2,
        currentTrackDuration: 20,
        isPlaying: true,
        isStopped: false,
        playbackMode: 'bufferSource'
      });
      const oldSource = createNode(calls, `oldBufferSource-${command}`);
      harness.manager.currentBuffer = { duration: 20 };
      harness.manager.currentBufferSource = oldSource;
      harness.manager.bufferStartTime = 10;
      harness.manager.bufferDuration = 20;
      harness.audioPlayer.audioContext = { currentTime: 14 };
      const reboundBuffer = { duration: 20 };
      let resolveBuffer;
      harness.manager.prepareTrackBuffer = () => new Promise(resolve => {
        resolveBuffer = resolve;
      });

      const rebuilding = harness.manager.handleAudioGraphRebuilt();
      await flushMicrotasks();
      assert.equal(typeof resolveBuffer, 'function', command);
      await harness.manager[command]();
      if (playBeforeReady) assert.equal(await harness.manager.play(), true, `${command} then play`);
      assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === oldSource.name), false);
      resolveBuffer(reboundBuffer);
      await rebuilding;

      const expectedPosition = command === 'stop' ? 0 : 4;
      assert.equal(harness.manager.currentBuffer, reboundBuffer, command);
      assert.equal(harness.manager.currentBufferSource === null, !playBeforeReady, command);
      assert.equal(harness.audioPlayer.audioContext, harness.audioContext, command);
      assert.equal(harness.state.currentTrackPosition, expectedPosition, command);
      assert.equal(harness.state.isPlaying, playBeforeReady, command);
      assert.equal(harness.state.isPaused, !playBeforeReady && command === 'pause', command);
      assert.equal(harness.state.isStopped, !playBeforeReady && command === 'stop', command);
      assert.equal(harness.state.isTransitioning, false, command);
      assert.equal(harness.manager.activeGraphRebuildRequest, null, command);

      if (!playBeforeReady) {
        assert.equal(await harness.manager.playBufferSource(), true, `${command} replay`);
      }
      assert.notEqual(harness.manager.currentBufferSource, oldSource, `${command} replay source`);
      const starts = calls.filter(call => call[0] === 'node.start');
      assert.equal(starts.at(-1)?.[3], expectedPosition, `${command} replay offset`);
    });
  }
});

test('buffer graph rebuild converges across deferred staged activation intent changes', async () => {
  for (const { command, playDuringActivation, interruptions } of [
    { command: 'pause', playDuringActivation: false, interruptions: 1 },
    { command: 'pause', playDuringActivation: true, interruptions: 1 },
    { command: 'stop', playDuringActivation: false, interruptions: 1 },
    { command: 'stop', playDuringActivation: true, interruptions: 1 },
    { command: 'pause', playDuringActivation: true, interruptions: 2 },
    { command: 'stop', playDuringActivation: true, interruptions: 2 }
  ]) {
    await withAudioContextGlobals({}, async ({ calls }) => {
      const track = { name: 'Staged rebuild', path: '/staged.wav', data: new Uint8Array([1]) };
      const activationGates = Array.from({ length: interruptions }, () => {
        let release;
        const promise = new Promise(resolve => { release = resolve; });
        return { promise, release };
      });
      const activationCandidates = [];
      const committedCandidates = [];
      const harness = createHarness({
        calls,
        playlist: [track],
        currentTrack: track,
        currentTrackIndex: 0,
        currentTrackPosition: 2,
        currentTrackDuration: 20,
        isPlaying: true,
        isStopped: false,
        playbackMode: 'bufferSource',
        audioManager: {
          isStagedAudioActivationEnabled: () => true,
          stageAudioActivation: async () => ({ generation: activationCandidates.length + 1 }),
          isSourceConnectedToPipeline: () => true,
          async activateStagedAudioCandidate(stage, callbacks) {
            const candidate = callbacks.acquire(stage);
            const activationIndex = activationCandidates.length;
            activationCandidates.push(candidate);
            if (activationGates[activationIndex]) await activationGates[activationIndex].promise;
            if (!callbacks.isCandidateCurrent(candidate, stage)) {
              await callbacks.cleanup(candidate, stage);
              return { activated: false };
            }
            callbacks.commit(candidate, stage);
            committedCandidates.push(candidate);
            return { activated: true };
          }
        }
      });
      const oldSource = createNode(calls, `oldStagedSource-${command}`);
      harness.manager.currentBuffer = { duration: 20 };
      harness.manager.currentBufferSource = oldSource;
      harness.manager.bufferStartTime = 10;
      harness.manager.bufferDuration = 20;
      harness.audioPlayer.audioContext = { currentTime: 14 };
      harness.manager.prepareTrackBuffer = async () => ({ duration: 20 });
      let nextPrepareCount = 0;
      harness.manager.prepareNextTrackBufferWithRepeatMode = () => { nextPrepareCount += 1; };

      const rebuilding = harness.manager.handleAudioGraphRebuilt();
      for (let activationIndex = 0; activationIndex < interruptions; activationIndex += 1) {
        for (let turn = 0;
          turn < 10 && activationCandidates.length <= activationIndex;
          turn += 1) {
          await flushMicrotasks();
        }
        assert.equal(activationCandidates.length, activationIndex + 1, command);
        await harness.manager[command]();
        if (playDuringActivation) {
          assert.equal(await harness.manager.play(), true, `${command} then play`);
        }
        activationGates[activationIndex].release();
      }
      await rebuilding;

      const expectedPosition = command === 'stop' ? 0 : 4;
      assert.equal(harness.state.currentTrackPosition, expectedPosition, command);
      assert.equal(harness.state.isPlaying, playDuringActivation, command);
      assert.equal(harness.state.isPaused, !playDuringActivation && command === 'pause', command);
      assert.equal(harness.state.isStopped, !playDuringActivation && command === 'stop', command);
      for (const cancelledCandidate of activationCandidates.slice(0, interruptions)) {
        assert.equal(calls.some(call => call[0] === 'node.stop' &&
          call[1] === cancelledCandidate.name), true, command);
      }

      if (playDuringActivation) {
        assert.equal(activationCandidates.length, interruptions + 1, command);
        const committedCandidate = activationCandidates.at(-1);
        assert.equal(committedCandidates[0], committedCandidate, command);
        assert.equal(harness.manager.currentBufferSource, committedCandidate, command);
        const committedStart = calls.findLast(call => call[0] === 'node.start' &&
          call[1] === committedCandidate.name);
        assert.equal(committedStart?.[3], expectedPosition, command);
      } else {
        assert.equal(activationCandidates.length, interruptions, command);
        assert.equal(committedCandidates.length, 0, command);
        assert.equal(harness.manager.currentBufferSource, null, command);
      }
      if (command === 'stop' && !playDuringActivation) {
        assert.equal(nextPrepareCount, 0);
      }
    });
  }
});

test('redundant Play during staged graph activation keeps the successful captured-position source', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'Redundant Play', path: '/redundant-play.wav', data: new Uint8Array([1]) };
    let releaseActivation;
    const activationGate = new Promise(resolve => { releaseActivation = resolve; });
    const candidates = [];
    const committedCandidates = [];
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 2,
      currentTrackDuration: 20,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource',
      audioManager: {
        isStagedAudioActivationEnabled: () => true,
        stageAudioActivation: async () => ({ generation: 1 }),
        isSourceConnectedToPipeline: () => true,
        async activateStagedAudioCandidate(stage, callbacks) {
          const candidate = callbacks.acquire(stage);
          candidates.push(candidate);
          await activationGate;
          assert.equal(callbacks.isCandidateCurrent(candidate, stage), true);
          callbacks.commit(candidate, stage);
          committedCandidates.push(candidate);
          return { activated: true };
        }
      }
    });
    harness.manager.currentBuffer = { duration: 20 };
    harness.manager.currentBufferSource = createNode(calls, 'redundantPlayOldSource');
    harness.manager.bufferStartTime = 10;
    harness.manager.bufferDuration = 20;
    harness.audioPlayer.audioContext = { currentTime: 14 };
    harness.manager.prepareTrackBuffer = async () => ({ duration: 20 });
    let fallbackCount = 0;
    harness.manager.rebindAudioElementAfterGraphRebuild = async () => {
      fallbackCount += 1;
      return true;
    };

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    for (let turn = 0; turn < 10 && candidates.length === 0; turn += 1) {
      await flushMicrotasks();
    }
    assert.equal(candidates.length, 1);
    assert.equal(await harness.manager.play(), true);
    releaseActivation();
    await rebuilding;

    assert.equal(candidates.length, 1);
    assert.deepEqual(committedCandidates, candidates);
    assert.equal(harness.manager.currentBufferSource, candidates[0]);
    assert.equal(harness.state.currentTrackPosition, 4);
    assert.equal(harness.state.isPlaying, true);
    const committedStart = calls.findLast(call => call[0] === 'node.start' &&
      call[1] === candidates[0].name);
    assert.equal(committedStart?.[3], 4);
    assert.equal(fallbackCount, 0);
  });
});

test('buffer graph rebuild treats activation false with the same intent as a real fallback', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'Stable failure', file: new FakeFile('stable-failure.wav') };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 3,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource',
      audioManager: {
        isStagedAudioActivationEnabled: () => true,
        stageAudioActivation: async () => ({ generation: 1 }),
        isSourceConnectedToPipeline: () => true,
        async activateStagedAudioCandidate(stage, callbacks) {
          const candidate = callbacks.acquire(stage);
          await callbacks.cleanup(candidate, stage);
          return { activated: false };
        }
      }
    });
    harness.manager.currentBuffer = { duration: 20 };
    harness.manager.currentBufferSource = createNode(calls, 'stableFailureOldSource');
    harness.manager.prepareTrackBuffer = async () => ({ duration: 20 });

    await harness.manager.handleAudioGraphRebuilt();

    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.state.isPlaying, true);
    assert.equal(harness.manager.currentBuffer, null);
    assert.ok(harness.audioPlayer.audioElement);
    assert.equal(calls.some(call => call[0] === 'console.warn' &&
      String(call[1]).includes('falling back to audio element')), true);
  });
});

test('catalog Stop during graph revalidation preserves ownership and settles on the new context', async () => {
  await withAudioContextGlobals({
    audioElements: [
      { readyState: 1, duration: 20, currentTime: 5, paused: false },
      { readyState: 1, duration: 20 }
    ]
  }, async ({ calls }) => {
    const track = {
      name: 'Catalog track',
      path: 'D:\\Music\\Catalog.flac',
      libraryTrackId: 'catalog-track',
      sourceKind: 'electron-file'
    };
    const oldElement = new Audio();
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 5,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'audioElement',
      audioElement: oldElement
    });
    const playbackManager = new PlaybackManager(harness.audioPlayer);
    harness.audioPlayer.contextManager = harness.manager;
    harness.audioPlayer.playbackManager = playbackManager;
    let releaseRevalidation;
    let markRevalidationStarted;
    const revalidationStarted = new Promise(resolve => { markRevalidationStarted = resolve; });
    playbackManager.prepareCatalogTrackForGraphRebuild = async () => {
      const generation = playbackManager.trackCommandGeneration;
      markRevalidationStarted();
      await new Promise(resolve => { releaseRevalidation = resolve; });
      return generation === playbackManager.trackCommandGeneration
        ? { handled: false, track }
        : { handled: true, reason: 'stale' };
    };

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    await revalidationStarted;
    const generation = playbackManager.trackCommandGeneration;
    await playbackManager.stop();

    assert.equal(playbackManager.trackCommandGeneration, generation);
    assert.equal(oldElement.paused, false);
    releaseRevalidation();
    await rebuilding;

    assert.notEqual(harness.audioPlayer.audioElement, oldElement);
    assert.equal(harness.audioPlayer.audioContext, harness.audioContext);
    assert.equal(harness.state.currentTrackPosition, 0);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.state.isPaused, false);
    assert.equal(harness.state.isStopped, true);
    assert.equal(harness.state.isTransitioning, false);
    playbackManager.dispose();
  });
});

test('catalog graph recovery without a backend commit settles the current graph failure', async () => {
  await withAudioContextGlobals({
    audioElements: [{ readyState: 1, duration: 20, currentTime: 5, paused: false }]
  }, async ({ calls }) => {
    const track = {
      name: 'Unavailable catalog track',
      path: 'D:\\Music\\Unavailable.flac',
      libraryTrackId: 'unavailable-catalog-track',
      sourceKind: 'electron-file'
    };
    const oldElement = new Audio();
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 5,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'audioElement',
      audioElement: oldElement
    });
    harness.audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async () => ({
      handled: true,
      committed: false,
      reason: 'no-playable-track'
    });

    await harness.manager.handleAudioGraphRebuilt();

    assert.equal(oldElement.paused, true);
    assert.equal(harness.audioPlayer.audioElement, null);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.state.isPaused, true);
    assert.equal(harness.state.isStopped, false);
    assert.equal(harness.state.isTransitioning, false);
  });
});

test('catalog graph maintenance cannot hand transport to a replacement track', async () => {
  await withAudioContextGlobals({
    audioElements: [
      { readyState: 1, duration: 20, currentTime: 5, paused: false },
      { readyState: 1, duration: 20, paused: true }
    ]
  }, async ({ calls }) => {
    const track = {
      name: 'Recovered catalog track',
      path: 'D:\\Music\\Recovered.flac',
      libraryTrackId: 'recovered-catalog-track',
      sourceKind: 'electron-file'
    };
    const oldElement = new Audio();
    const recoveredElement = new Audio();
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 5,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'audioElement',
      audioElement: oldElement
    });
    harness.audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async () => {
      harness.audioPlayer.audioElement = recoveredElement;
      harness.manager.mediaSource = createNode(calls, 'recoveredCatalogSource');
      harness.manager.mediaSourceGeneration += 1;
      return { handled: true, committed: true, track };
    };
    const seekCalls = [];
    harness.manager.seek = async position => {
      seekCalls.push(position);
    };

    await harness.manager.handleAudioGraphRebuilt();

    assert.deepEqual(seekCalls, []);
    assert.equal(recoveredElement.paused, true);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.state.isPaused, true);
    assert.equal(harness.state.isStopped, false);
    assert.equal(harness.manager.activeGraphRebuildRequest, null);
  });
});

test('seek during catalog graph revalidation updates the rebuild owner position', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = {
      name: 'Region catalog track',
      path: 'D:\\Music\\Album.flac',
      libraryTrackId: 'region-catalog-track',
      sourceKind: 'electron-file',
      startFrame: 750,
      endFrame: 1500,
      durationSec: 10
    };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackDuration: 10,
      currentTrackPosition: 1,
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    let releaseRevalidation;
    let markRevalidationStarted;
    const revalidationStarted = new Promise(resolve => { markRevalidationStarted = resolve; });
    harness.audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async () => {
      markRevalidationStarted();
      await new Promise(resolve => { releaseRevalidation = resolve; });
      return { handled: false, track, ordinal: 0 };
    };
    harness.manager.createPlaybackDecisionRecord = () => ({
      committedMode: 'buffer',
      decision: { allowMediaFallback: false },
      playableTrack: track
    });
    harness.manager.prepareTrackBuffer = async () => ({ duration: 20 });

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    await revalidationStarted;
    await harness.manager.seek(12);
    releaseRevalidation();
    await rebuilding;

    assert.equal(harness.state.currentTrackPosition, 10);
    assert.equal(harness.state.isPaused, true);
    assert.equal(harness.state.isStopped, false);
  });
});

test('catalog graph rebuild completes after the same entry is retargeted to a new ordinal', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = {
      name: 'Retargeted catalog track',
      path: 'D:\\Music\\Retargeted.flac',
      libraryTrackId: 'retargeted-catalog-track',
      sourceKind: 'electron-file',
      entryInstanceId: 'catalog-entry-1'
    };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 1,
      currentTrackPosition: 4,
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    let releaseRevalidation;
    let markRevalidationStarted;
    const revalidationStarted = new Promise(resolve => { markRevalidationStarted = resolve; });
    harness.audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async () => {
      markRevalidationStarted();
      await new Promise(resolve => { releaseRevalidation = resolve; });
      return { handled: false, track, ordinal: 2 };
    };
    harness.manager.createPlaybackDecisionRecord = () => ({
      committedMode: 'buffer',
      decision: { allowMediaFallback: false },
      playableTrack: track
    });
    harness.manager.prepareTrackBuffer = async () => ({ duration: 20 });

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    await revalidationStarted;
    harness.state.currentTrackIndex = 2;
    releaseRevalidation();
    await rebuilding;

    assert.equal(harness.state.currentTrack, track);
    assert.equal(harness.state.currentTrackIndex, 2);
    assert.equal(harness.state.currentTrackPosition, 4);
    assert.equal(harness.state.isTransitioning, false);
  });
});

test('a new catalog track command supersedes graph revalidation before source resolution completes', async () => {
  await withAudioContextGlobals({
    audioElements: [
      { readyState: 1, duration: 20, currentTime: 5, paused: false },
      { readyState: 1, duration: 20, paused: true }
    ]
  }, async ({ calls }) => {
    const track = {
      name: 'Old catalog track',
      path: 'D:\\Music\\Old.flac',
      libraryTrackId: 'old-catalog-track',
      sourceKind: 'electron-file'
    };
    const oldElement = new Audio();
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrack: track,
      currentTrackIndex: 0,
      currentTrackPosition: 5,
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      playbackMode: 'audioElement',
      audioElement: oldElement,
      state: { transportCommandGeneration: 4 }
    });
    let releaseRevalidation;
    let markRevalidationStarted;
    const revalidationStarted = new Promise(resolve => { markRevalidationStarted = resolve; });
    harness.audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async () => {
      markRevalidationStarted();
      await new Promise(resolve => { releaseRevalidation = resolve; });
      return { handled: false, track };
    };

    const rebuilding = harness.manager.handleAudioGraphRebuilt();
    await revalidationStarted;
    harness.state.transportCommandGeneration += 1;
    releaseRevalidation();
    await rebuilding;

    assert.equal(harness.audioPlayer.audioElement, oldElement);
    assert.equal(FakeAudioElement.instances.length, 1);
    assert.equal(harness.manager.activeGraphRebuildRequest, null);
  });
});

test('buffer source onended remains active after pause and resume', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const { audioContext, manager, state } = createHarness({
      calls,
      playbackMode: 'bufferSource',
      isPlaying: true,
      isPaused: false,
      state: { isStopped: false }
    });
    manager.currentBuffer = { duration: 12 };
    manager.handleTrackEnded = () => calls.push(['manager.handleTrackEnded.afterResume']);

    audioContext.currentTime = 10;
    await manager.playBufferSource();
    audioContext.currentTime = 14;
    await manager.pauseBufferSource();
    assert.equal(state.currentTrackPosition, 4);
    await manager.pauseBufferSource();
    assert.equal(state.currentTrackPosition, 4);

    audioContext.currentTime = 20;
    await manager.playBufferSource();
    manager.currentBufferSource.onended();

    assert.equal(calls.some(call => call[0] === 'manager.handleTrackEnded.afterResume'), true);
  });
});

test('audio element setup, metadata, media session, and fallback naming stay synchronized', async () => {
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {},
    uiManager: { setError: message => void message }
  }, async ({ calls, mediaSession, objectUrls, timers }) => {
    const harness = createHarness({ calls });
    const { audioPlayer, manager, state } = harness;
    const tags = { title: 'Title', artist: 'Artist', album: 'Album' };
    const fileTrack = { name: 'File Track', file: createId3File('song.mp3', tags) };

    manager.currentObjectURL = 'blob:old';
    manager.setupAudioElement(fileTrack);
    await settleFileTags();
    assert.equal(objectUrls.some(call => call[0] === 'revoke' && call[1] === 'blob:old'), true);
    assert.equal(audioPlayer.audioElement.src, 'blob:song.mp3');
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'Artist - Title');
    assert.equal(mediaSession.metadata.metadata.title, 'Title');

    audioPlayer.audioElement.currentTime = 3;
    state.playbackMode = 'audioElement';
    audioPlayer.audioElement.dispatch('timeupdate');
    assert.equal(state.currentTrackPosition, 3);

    const playbackErrors = [];
    audioPlayer.audioElement.error = { code: 1, message: 'broken' };
    window.uiManager = { setError: (...args) => playbackErrors.push(args) };
    audioPlayer.audioElement.dispatch('error', { target: audioPlayer.audioElement });
    assert.equal(state.playbackErrorTrack, state.currentTrack);
    assert.deepEqual(playbackErrors, [['error.audioPlaybackFailed', true]]);
    assert.equal(playbackErrors.flat().includes('broken'), false);
    audioPlayer.audioElement.error = { code: MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED, message: 'unsupported' };
    audioPlayer.audioElement.dispatch('error', { target: audioPlayer.audioElement });
    assert.equal(playbackErrors.length, 1);

    state.isStopped = false;
    manager.handleTrackEnded = () => calls.push(['element.ended']);
    audioPlayer.audioElement.dispatch('ended');
    assert.equal(calls.some(call => call[0] === 'element.ended'), true);
    audioPlayer.audioElement.duration = 33;
    audioPlayer.audioElement.dispatch('loadedmetadata');
    assert.equal(state.currentTrackDuration, 33);

    manager.setupAudioElement({ name: 'Path Track', path: 'C:\\Music\\song.wav' });
    assert.equal(audioPlayer.audioElement.src, 'file:///C:/Music/song.wav');

    const invalidState = Object.assign(new Error('already connected once'), {
      name: 'InvalidStateError',
      message: 'already connected'
    });
    const staleElementHarness = createHarness({
      calls,
      audioContextOptions: { mediaElementSourceErrors: [invalidState] }
    });
    const firstNewElementIndex = FakeAudioElement.instances.length;
    staleElementHarness.manager.setupAudioElement({ name: 'Reconnect', path: '/reconnect.wav' });
    const oldElement = FakeAudioElement.instances[firstNewElementIndex];
    const replacementElement = FakeAudioElement.instances[firstNewElementIndex + 1];
    assert.equal(oldElement.paused, true);
    assert.equal(oldElement.src, '');
    assert.equal((oldElement.listeners.get('timeupdate') || []).length, 0);

    staleElementHarness.state.playbackMode = 'audioElement';
    staleElementHarness.manager.handleTrackEnded = () => calls.push(['staleElementEnded']);
    oldElement.currentTime = 7;
    oldElement.duration = 77;
    oldElement.dispatch('timeupdate', { target: oldElement });
    oldElement.dispatch('loadedmetadata', { target: oldElement });
    oldElement.dispatch('ended', { target: oldElement });
    assert.notEqual(staleElementHarness.state.currentTrackPosition, 7);
    assert.notEqual(staleElementHarness.state.currentTrackDuration, 77);
    assert.equal(calls.some(call => call[0] === 'staleElementEnded'), false);

    replacementElement.currentTime = 5;
    replacementElement.duration = 55;
    replacementElement.dispatch('timeupdate', { target: replacementElement });
    replacementElement.dispatch('loadedmetadata', { target: replacementElement });
    assert.equal(staleElementHarness.state.currentTrackPosition, 5);
    assert.equal(staleElementHarness.state.currentTrackDuration, 55);

    const fallbackIndex = createHarness({ calls, currentTrackIndex: 0 });
    fallbackIndex.audioPlayer.playbackManager.currentTrackIndex = undefined;
    fallbackIndex.manager.setupAudioElement({ name: 'Two Fallback', path: '/two.wav' });
    assert.equal(fallbackIndex.state.currentTrackIndex, 1);

    manager.setupAudioElement({ name: 'No Source' });

    const rejectedSetup = createHarness({ calls, connectSourceReturnsFalse: true });
    assert.equal(
      rejectedSetup.manager.setupAudioElement({ name: 'Rejected', path: '/rejected.wav' }),
      false
    );
    assert.equal(rejectedSetup.state.currentTrack, null);

    const currentIndex = state.currentTrackIndex;
    await manager.readFileTags(createId3File('stale.mp3', { title: 'Stale' }), currentIndex + 1);
    assert.notEqual(audioPlayer.ui.trackNameDisplay.textContent, 'Stale');
    await manager.readFileTags(createId3File('tag.mp3', tags), currentIndex);
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'Artist - Title');

    audioPlayer.audioElement.title = 'Element Title';
    manager.fallbackToMediaSession(0);
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'Element Title');
    audioPlayer.audioElement.title = '';
    manager.fallbackToMediaSession(0);
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'One');
    manager.fallbackToMediaSession(99);
    audioPlayer.audioElement = null;
    manager.fallbackToMediaSession(0);
    manager.updateTrackNameFromMetadata();

    for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'stop', 'seekto']) {
      assert.equal(mediaSession.handlers.has(action), true);
    }
    mediaSession.handlers.get('play')();
    mediaSession.handlers.get('pause')();
    mediaSession.handlers.get('nexttrack')();
    mediaSession.handlers.get('previoustrack')();
    mediaSession.handlers.get('stop')();
    mediaSession.handlers.get('seekto')({ seekTime: 4 });
    mediaSession.handlers.get('seekto')({});
  });
});

test('UPnP capability and media error observations follow the committed playback owner', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const { audioPlayer, manager, state } = createHarness({ calls });
    const track = { name: 'Current', path: 'https://example.test/current.mp3' };
    manager.setupAudioElement(track);
    manager.currentPlaybackDecision = { playableTrack: track };
    state.playbackMode = 'audioElement';
    state.currentTrackDuration = 120;
    audioPlayer.audioElement.seekable = { length: 0 };
    assert.equal(manager.canSeekCurrentTrack(), false);
    audioPlayer.audioElement.seekable = { length: 1 };
    assert.equal(manager.canSeekCurrentTrack(), true);
    state.isTransitioning = true;
    assert.equal(manager.canSeekCurrentTrack(), false);
    state.isTransitioning = false;
    audioPlayer.audioElement.error = { code: 2 };
    audioPlayer.audioElement.dispatch('error');
    assert.equal(state.playbackErrorTrack, track);
    manager.updateState({ isPlaying: true });
    assert.equal(state.playbackErrorTrack, null);
    manager.pendingMediaActivation = { element: audioPlayer.audioElement };
    audioPlayer.audioElement.dispatch('error');
    assert.equal(manager.pendingMediaActivation.invalid, true);
    assert.equal(state.playbackErrorTrack, null);
    manager.pendingMediaActivation = null;
    manager.disconnect();
  });
});

for (const completion of ['rendered', 'suspended', 'closed']) {
  test(`playback fade waits for audio time and completes when ${completion}`, async () => {
    await withAudioContextGlobals({}, async ({ calls, timers }) => {
      window.audioPreferences = { useInputWithPlayer: true };
      const { manager, audioContext } = createHarness({ calls });
      const source = {};
      const gate = createNode(calls, 'fade-clock-gate', { gainAutomation: true });
      manager.privatePipelineSourceGates.set(source, gate);
      let completed = false;
      const fading = manager.fadeOutPlaybackSource(source).then(() => { completed = true; });
      audioContext.currentTime = 10.005;
      timers.find(timer => timer.delay === 20).fn();
      await flushMicrotasks();
      assert.equal(completed, false, 'the wall timer must not truncate the render ramp');
      if (completion === 'rendered') audioContext.currentTime = 10.02;
      else audioContext.state = completion;
      timers.at(-1).fn();
      await fading;
      assert.equal(completed, true);
    });
  });
}

for (const backend of ['bufferSource', 'rollingPcm', 'audioElement']) {
  test(`${backend} pauses after fading out and resumes from the faded position with a fade-in`, async () => {
    await withAudioContextGlobals({}, async ({ calls, timers }) => {
      window.audioPreferences = { useInputWithPlayer: true };
      const harness = createHarness({
        calls, playbackMode: backend, isPlaying: true,
        audioElement: backend === 'audioElement' ? new Audio() : null,
        audioContextOptions: { gainOptions: { gainAutomation: true } }
      });
      const { manager, audioContext, audioPlayer, audioManager, state } = harness;
      let source;
      if (backend === 'bufferSource') {
        manager.currentBuffer = { duration: 20 };
        manager.bufferDuration = 20;
        manager.bufferStartTime = 3;
        source = manager.createBufferSource(manager.currentBuffer, manager.currentInstanceId);
        manager.currentBufferSource = source;
      } else if (backend === 'rollingPcm') {
        source = createNode(calls, 'rolling-bus');
        manager.rollingTransport = {
          sourceNode: source, prepared: true, metadata: { sampleRate: 48000 },
          positionFrame: 7 * 48000,
          get currentTime() { return audioContext.currentTime - 3; },
          pause() {
            calls.push(['rolling.pause']);
            this.positionFrame = Math.round(this.currentTime * 48000);
          },
          activate({ frame }) { calls.push(['rolling.activate', frame]); return true; }
        };
      } else {
        audioPlayer.audioElement.paused = false;
        audioPlayer.audioElement.currentTime = 7;
        source = setConnectedMediaSource(harness, 'media-source');
      }
      // The current route may be a direct source adopted at a gapless boundary.
      const pause = manager.pause();
      await flushMicrotasks();
      assert.equal(state.isPaused, true);
      assert.equal(state.isPlaying, false);
      assert.deepEqual(calls.filter(call => call[0] === 'gain.ramp').at(-1),
        ['gain.ramp', 'gain', 0, 10.02]);
      assert.equal(calls.some(call => call[0] === 'node.stop' || call[0] === 'rolling.pause' ||
        call[0] === 'audio.pause'), false);
      assert.equal(audioManager.sourceNode.name, 'originalSource');
      assert.equal(calls.some(call => call[0] === 'disconnectSourceFromPipeline' &&
        call[1] === 'originalSource'), false);
      assert.equal(manager.getPipelineSourceNode(source).name, 'gain');

      manager.handleTrackEnded();
      assert.equal(calls.some(call => call[0] === 'playback.onTrackEnded'), false);
      if (backend === 'rollingPcm') {
        const transport = manager.rollingTransport;
        manager.nextBuffer = { decisionRecord: { deferRollingFallbackUntilBoundary: true } };
        manager.handleRollingTrackEnded(transport);
        assert.equal(manager.rollingTransport, transport);
        manager.nextBuffer = null;
      }
      // A quick Play must wait until the old source has stopped and saved its position.
      const play = manager.play();
      await flushMicrotasks();
      assert.equal(calls.some(call => call[0] === 'rolling.activate' || call[0] === 'audio.play'), false);
      audioContext.currentTime = 10.02;
      if (audioPlayer.audioElement) audioPlayer.audioElement.currentTime = 7.02;
      const fadeTimer = timers.find(timer => timer.delay === 20);
      assert.ok(fadeTimer);
      fadeTimer.fn();
      await pause;
      assert.equal(await play, true);
      assert.equal(state.isPlaying, true);
      assert.ok(Math.abs(state.currentTrackPosition - 7.02) < 1e-9);
      assert.deepEqual(calls.filter(call => call[0] === 'gain.set').at(-1),
        ['gain.set', 'gain', 0, 10.02]);
      assert.deepEqual(calls.filter(call => call[0] === 'gain.ramp').at(-1),
        ['gain.ramp', 'gain', 1, 10.04]);
      if (backend === 'bufferSource') {
        const start = calls.filter(call => call[0] === 'node.start').at(-1);
        assert.ok(Math.abs(start[3] - 7.02) < 1e-9);
      } else if (backend === 'rollingPcm') {
        assert.deepEqual(calls.find(call => call[0] === 'rolling.activate'),
          ['rolling.activate', 336960]);
      } else {
        assert.equal(audioPlayer.audioElement.paused, false);
      }
      manager.clearBufferMonitoring();
    });
  });
}

test('Stop during a pause fade cancels a waiting Play and preserves the stopped position', async () => {
  await withAudioContextGlobals({}, async ({ calls, timers }) => {
    const harness = createHarness({
      calls, isPlaying: true,
      audioContextOptions: { gainOptions: { gainAutomation: true } }
    });
    const { manager, audioContext, state } = harness;
    manager.currentBuffer = { duration: 20 };
    manager.currentBufferSource = manager.createBufferSource(manager.currentBuffer, 0);
    manager.bufferStartTime = 3;
    manager.bufferDuration = 20;
    const pause = manager.pause();
    const play = manager.play();
    await manager.stop();
    audioContext.currentTime = 10.02;
    timers.find(timer => timer.delay === 20).fn();
    await pause;
    assert.equal(await play, false);
    assert.equal(state.isStopped, true);
    assert.equal(state.isPaused, false);
    assert.equal(state.currentTrackPosition, 0);
    assert.equal(calls.some(call => call[0] === 'node.start'), false);
  });
});

test('another Pause during a fade cancels a waiting Play without cancelling the source stop', async () => {
  await withAudioContextGlobals({}, async ({ calls, timers }) => {
    const harness = createHarness({
      calls, isPlaying: true,
      audioContextOptions: { gainOptions: { gainAutomation: true } }
    });
    const { manager, audioContext, state } = harness;
    manager.currentBuffer = { duration: 20 };
    manager.currentBufferSource = manager.createBufferSource(manager.currentBuffer, 0);
    manager.bufferStartTime = 3;
    manager.bufferDuration = 20;
    const firstPause = manager.pause();
    const play = manager.play();
    const lastPause = manager.pause();
    audioContext.currentTime = 10.02;
    timers.find(timer => timer.delay === 20).fn();
    await Promise.all([firstPause, lastPause]);
    assert.equal(await play, false);
    assert.equal(state.isPaused, true);
    assert.equal(state.isPlaying, false);
    assert.equal(manager.currentBufferSource, null);
    assert.ok(Math.abs(state.currentTrackPosition - 7.02) < 1e-9);
    assert.equal(calls.some(call => call[0] === 'node.start'), false);
  });
});

for (const supportsHold of [true, false]) {
  test(`pausing an unfinished resume ramp holds its gain with ${supportsHold ? 'cancelAndHoldAtTime' : 'cancelScheduledValues'}`, async () => {
    await withAudioContextGlobals({}, async ({ calls, timers }) => {
      const harness = createHarness({
        calls, isPaused: true, currentTrackPosition: 7,
        audioContextOptions: { gainOptions: { gainAutomation: true } }
      });
      const { manager, audioContext } = harness;
      manager.currentBuffer = { duration: 20 };
      await manager.play();
      audioContext.currentTime = 10.005;
      const gain = manager.privatePipelineSourceGates.get(manager.currentBufferSource).gain;
      if (!supportsHold) {
        delete gain.cancelAndHoldAtTime;
        gain.value = 0.25;
      }
      const pause = manager.pause();
      if (supportsHold) {
        assert.deepEqual(calls.filter(call => call[0] === 'gain.hold').at(-1),
          ['gain.hold', 'gain', 10.005]);
      } else {
        assert.deepEqual(calls.filter(call => call[0] === 'gain.set').at(-1),
          ['gain.set', 'gain', 0.25, 10.005]);
      }
      assert.equal(calls.filter(call => call[0] === 'gain.set' && call[2] === 1).length, 0);
      audioContext.currentTime = 10.025;
      timers.find(timer => timer.delay === 20).fn();
      await pause;
    });
  });
}

for (const command of ['loadTrack', 'transitionToNextTrack']) {
  test(`a failed ${command} during a pause fade preserves the completed pause position`, async () => {
    await withAudioContextGlobals({}, async ({ calls, timers }) => {
      const harness = createHarness({
        calls, isPlaying: true,
        audioContextOptions: { gainOptions: { gainAutomation: true } }
      });
      const { manager, audioContext, state } = harness;
      manager.currentBuffer = { duration: 20 };
      manager.bufferDuration = 20;
      manager.bufferStartTime = 3;
      manager.currentBufferSource = manager.createBufferSource(manager.currentBuffer, 0);
      let failPreparation;
      manager.prepareTrackTransitionRequest = () => new Promise((_, reject) => {
        failPreparation = () => reject(new Error('track preparation failed'));
      });
      const pause = manager.pause();
      const selection = manager[command](harness.playlist[1], 1);
      await flushMicrotasks();
      assert.ok(failPreparation);
      audioContext.currentTime = 10.02;
      timers.find(timer => timer.delay === 20).fn();
      await pause;
      assert.equal(manager.currentBufferSource, null);
      failPreparation();
      if (command === 'loadTrack') assert.equal(await selection, false);
      else await assert.rejects(selection, /track preparation failed/);
      assert.equal(state.isPaused, true);
      assert.equal(state.isPlaying, false);
      assert.ok(Math.abs(state.currentTrackPosition - 7.02) < 1e-9);
    });
  });
}

test('resumed buffer playback stays silent until staged activation commits its fade-in', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    let releaseProof;
    const proof = new Promise(resolve => { releaseProof = resolve; });
    const harness = createHarness({
      calls, isPaused: true, currentTrackPosition: 7,
      audioContextOptions: { gainOptions: { gainAutomation: true } },
      audioManager: {
        isStagedAudioActivationEnabled: () => true,
        stageAudioActivation: async () => ({ generation: 1 }),
        isSourceConnectedToPipeline: () => true,
        async activateStagedAudioCandidate(stage, callbacks) {
          const candidate = await callbacks.acquire(stage);
          await proof;
          assert.equal(callbacks.isCandidateCurrent(candidate, stage), true);
          callbacks.commit(candidate, stage);
          return { activated: true };
        }
      }
    });
    const { manager, audioContext } = harness;
    manager.currentBuffer = { duration: 20 };
    const play = manager.play();
    for (let i = 0; i < 10 && !manager.pendingBufferSource; i++) await flushMicrotasks();
    const gate = manager.privatePipelineSourceGates.get(manager.pendingBufferSource);
    assert.ok(gate);
    assert.equal(gate.gain.value, 0);
    assert.equal(calls.some(call => call[0] === 'gain.ramp'), false);
    audioContext.currentTime = 10.01;
    releaseProof();
    assert.equal(await play, true);
    const ramp = calls.filter(call => call[0] === 'gain.ramp').at(-1);
    assert.equal(ramp[2], 1);
    assert.ok(Math.abs(ramp[3] - 10.03) < 1e-9);
    manager.clearBufferMonitoring();
  });
});

test('playback controls operate on buffer sources and audio elements', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const harness = createHarness({ calls, playbackMode: 'bufferSource', isPaused: true, currentTrackPosition: 2 });
    const { audioPlayer, manager, state } = harness;
    manager.currentBuffer = { duration: 10 };

    state.isTransitioning = true;
    await manager.play();
    await manager.pause();
    await manager.seek(3);
    state.isTransitioning = false;

    await manager.play();
    assert.equal(state.isPlaying, true);
    audioPlayer.audioContext.currentTime = 14;
    await manager.pauseBufferSource();
    assert.equal(state.isPaused, true);

    calls.length = 0;
    await manager.seek(7);
    assert.equal(state.currentTrackPosition, 7);
    assert.equal(state.isPlaying, false);
    assert.equal(state.isPaused, true);
    assert.equal(state.isStopped, false);
    assert.equal(manager.currentBufferSource, null);
    assert.equal(calls.some(call => call[0] === 'node.start'), false);

    await manager.playBufferSource();
    await manager.stop();
    assert.equal(state.isStopped, true);

    await manager.seekBufferSource(99);
    assert.equal(state.currentTrackPosition, 10);

    const failingStart = createHarness({
      calls,
      playbackMode: 'bufferSource',
      audioContextOptions: { bufferSourceOptions: { startThrows: true } }
    });
    failingStart.manager.currentBuffer = { duration: 10 };
    await failingStart.manager.playBufferSource();
    await failingStart.manager.seekBufferSource(1);

    const noBuffer = createHarness({ calls, playbackMode: 'bufferSource' });
    await noBuffer.manager.playBufferSource();
    await noBuffer.manager.seekBufferSource(1);

    calls.length = 0;
    const resumeHarness = createHarness({
      calls,
      playbackMode: 'bufferSource',
      isPaused: true,
      currentTrackPosition: 1,
      audioManager: {
        contextManager: {
          async resumeAudioContext() {
            calls.push(['core.resumeAudioContext']);
          }
        }
      }
    });
    resumeHarness.manager.currentBuffer = { duration: 10 };
    await resumeHarness.manager.play();
    const resumeIndex = calls.findIndex(call => call[0] === 'core.resumeAudioContext');
    const startIndex = calls.findIndex(call => call[0] === 'node.start');
    assert.ok(resumeIndex >= 0);
    assert.ok(startIndex > resumeIndex);

    const audioElement = new Audio();
    const elementHarness = createHarness({ calls, playbackMode: 'audioElement', audioElement });
    setConnectedMediaSource(elementHarness, 'playbackMediaSource');
    await elementHarness.manager.play();
    await elementHarness.manager.pause();
    await elementHarness.manager.seek(6);
    await elementHarness.manager.stop();
    assert.equal(elementHarness.state.currentTrackPosition, 0);

    const rejectElement = new Audio();
    rejectElement.playReject = new Error('play failed');
    const rejectHarness = createHarness({ calls, playbackMode: 'audioElement', audioElement: rejectElement });
    setConnectedMediaSource(rejectHarness, 'rejectMediaSource');
    await rejectHarness.manager.playAudioElement();
    assert.equal(rejectHarness.state.isPaused, true);
    await createHarness({ calls, playbackMode: 'audioElement', audioElement: null }).manager.playAudioElement();
  });
});

for (const boundary of ['media-start', 'activation-proof', 'timeout-late-completion']) {
  test(`PWA initial playback cancellation at ${boundary} preserves the queue and never publishes buffered media`, async () => {
    await withAudioContextGlobals({}, async ({ calls, timers }) => {
      let release;
      const blocked = new Promise(resolve => { release = resolve; });
      const harness = createHarness({ calls, isStopped: true });
      const { playbackManager } = installMaterializedPlaybackManager(harness, [{ name: 'Previous', path: '/previous.wav' }]);
      playbackManager.savePlayerState = () => {};
      const player = harness.audioPlayer;
      player.play = AudioPlayer.prototype.play;
      player.stop = () => playbackManager.stop();
      player.resumeAudioContextForRemotePlayback = async () => true;
      const adapter = new OpenHomePlaybackAdapter(player, { bridge: null });
      player.activateOpenHomePlaybackAdapter = () => adapter;
      adapter.followsPlayerQueue = true;
      await adapter.synchronizePlayerQueue();
      const previousIds = adapter.queue.map(entry => entry.id);
      const api = {
        playLocalItems: request => playPwaNetworkItems(api, request),
        networkMusicResolveTrack: async () => ({ uri: 'http://192.168.1.10:47300/pwa/v1/media/abcdefghijklmnop' }),
        networkMusicGetPlayerState: async () => ({ queue: [] })
      };
      const controller = new NetworkMusicController({ api, uiManager: { audioPlayer: player } });
      let waitingForProof = false;
      if (boundary === 'activation-proof') {
        Object.assign(harness.audioManager, {
          isStagedAudioActivationEnabled: () => true,
          stageAudioActivation: async () => ({ generation: 1 }),
          isSourceConnectedToPipeline: () => true,
          async activateStagedAudioCandidate(stage, callbacks) {
            const candidate = await callbacks.acquire(stage);
            if (candidate === harness.manager.pendingMediaActivation) {
              waitingForProof = true;
              await blocked;
            }
            if (!callbacks.isCandidateCurrent(candidate, stage)) {
              await callbacks.cleanup?.(candidate, stage);
              return { activated: false };
            }
            callbacks.commit(candidate, stage);
            return { activated: true };
          }
        });
      } else FakeAudioElement.nextOptions.push({ playPromise: blocked });
      try {
        const pending = controller.playItems([{ serverId: 'a', trackId: 'song', title: 'Song' }]);
        const rejected = assert.rejects(pending, { code: 'action-cancelled' });
        for (let attempt = 0; attempt < 40; attempt++) {
          if (boundary === 'activation-proof' ? waitingForProof : calls.some(call => call[0] === 'audio.play')) break;
          await flushMicrotasks();
        }
        assert.ok(harness.manager.pendingMediaActivation, 'actual media activation must be pending');
        assert.equal(harness.state.isPlaying, false);
        const element = player.audioElement;
        const gate = harness.manager.privatePipelineSourceGates.get(harness.manager.mediaSource);
        assert.equal(gate?.gain.value, 0, 'browser buffering must remain inaudible before commit');
        controller.selectPlayer('other-player');
        if (boundary === 'timeout-late-completion') {
          timers.filter(timer => timer.delay === 15000).at(-1).fn();
          await rejected;
          release();
          await flushMicrotasks();
        } else {
          release();
          await rejected;
        }
        await adapter.commandChain;
        assert.equal(element.paused, true);
        assert.equal(gate.gain.value, 0);
        assert.equal(harness.manager.pendingMediaActivation, null);
        assert.equal(harness.state.isPlaying, false);
        assert.equal(harness.state.currentTrack.name, 'Previous');
        assert.deepEqual(playbackManager.playlist.map(track => track.name), ['Previous']);
        assert.deepEqual(adapter.queue.map(entry => entry.id), previousIds);
      } finally {
        release();
        controller.dispose();
        adapter.dispose();
        harness.manager.disconnect();
        playbackManager.dispose();
      }
    });
  });
}

test('a cancelled initial media activation cannot pause a newer activation of the same element', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const element = new Audio();
    const pending = [];
    element.play = () => new Promise(resolve => pending.push(() => { element.paused = false; resolve(); }));
    const harness = createHarness({ calls, playbackMode: 'audioElement', audioElement: element });
    setConnectedMediaSource(harness, 'shared-element-source');
    let current = true;
    const first = harness.manager.playAudioElement(undefined, () => current);
    await flushMicrotasks();
    current = false;
    const second = harness.manager.playAudioElement();
    await flushMicrotasks();
    pending[1]();
    assert.equal(await second, true);
    const pauseCount = calls.filter(call => call[0] === 'audio.pause').length;
    pending[0]();
    assert.equal(await first, false);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(element.paused, false);
    assert.equal(calls.filter(call => call[0] === 'audio.pause').length, pauseCount);
    harness.manager.disconnect();
  });
});

test('a stale audio element play completion cannot pause newer playback', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const audioElement = new Audio();
    const pendingPlays = [];
    audioElement.play = () => new Promise((resolve, reject) => {
      pendingPlays.push({
        resolve() {
          audioElement.paused = false;
          resolve();
        },
        reject
      });
    });
    const harness = createHarness({ calls, playbackMode: 'audioElement', audioElement });
    setConnectedMediaSource(harness, 'staleCompletionMediaSource');

    const stalePlay = harness.manager.playAudioElement();
    await flushMicrotasks();
    assert.equal(pendingPlays.length, 1);

    await harness.manager.pause();
    const pauseCount = calls.filter(call => call[0] === 'audio.pause').length;
    assert.equal(pauseCount, 1);

    const currentPlay = harness.manager.playAudioElement();
    await flushMicrotasks();
    assert.equal(pendingPlays.length, 2);
    pendingPlays[1].resolve();
    assert.equal(await currentPlay, true);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(audioElement.paused, false);

    pendingPlays[0].resolve();
    assert.equal(await stalePlay, false);
    assert.equal(audioElement.paused, false);
    assert.equal(calls.filter(call => call[0] === 'audio.pause').length, pauseCount);
  });
});

test('a stale audio element play rejection cannot clear a newer pending playback', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const audioElement = new Audio();
    const pendingPlays = [];
    audioElement.play = () => new Promise((resolve, reject) => {
      pendingPlays.push({
        resolve() {
          audioElement.paused = false;
          resolve();
        },
        reject
      });
    });
    const harness = createHarness({ calls, playbackMode: 'audioElement', audioElement });
    setConnectedMediaSource(harness, 'staleRejectionMediaSource');

    const stalePlay = harness.manager.playAudioElement();
    await flushMicrotasks();
    await harness.manager.pause();

    const currentPlay = harness.manager.playAudioElement();
    await flushMicrotasks();
    assert.equal(pendingPlays.length, 2);
    const currentActivation = harness.manager.pendingMediaActivation;
    const pauseCount = calls.filter(call => call[0] === 'audio.pause').length;
    assert.ok(currentActivation);
    assert.equal(pauseCount, 1);

    const abortError = new Error('stale play interrupted');
    abortError.name = 'AbortError';
    pendingPlays[0].reject(abortError);
    assert.equal(await stalePlay, false);
    assert.equal(harness.manager.pendingMediaActivation, currentActivation);
    assert.equal(calls.filter(call => call[0] === 'audio.pause').length, pauseCount);

    pendingPlays[1].resolve();
    assert.equal(await currentPlay, true);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(audioElement.paused, false);
  });
});

test('staged buffer playback stays private until the source-bound fresh-render commit', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    let releaseProof;
    const proof = new Promise(resolve => { releaseProof = resolve; });
    let capturedIntent = null;
    const harness = createHarness({
      calls,
      playbackMode: 'bufferSource',
      isPaused: true,
      currentTrackPosition: 3,
      currentTrack: { name: 'Staged', path: '/staged.wav' },
      audioManager: {
        isStagedAudioActivationEnabled: () => true,
        async stageAudioActivation(intent) {
          capturedIntent = intent;
          return { generation: 4 };
        },
        fadeOutOutput() { throw new Error('master output must stay unchanged'); },
        fadeInOutputForToken() { throw new Error('master output must stay unchanged'); },
        isSourceConnectedToPipeline: () => true,
        async activateStagedAudioCandidate(stage, callbacks) {
          const candidate = await callbacks.acquire(stage);
          await proof;
          if (!callbacks.isCandidateCurrent(candidate, stage)) {
            await callbacks.cleanup(candidate, stage);
            return { activated: false };
          }
          callbacks.commit(candidate, stage);
          return { activated: true };
        }
      }
    });
    harness.manager.currentBuffer = { duration: 12 };
    harness.manager.activeSourceGeneration = 9;

    const playing = harness.manager.playBufferSource();
    for (let i = 0; i < 5 && !harness.manager.pendingBufferSource; i++) {
      await flushMicrotasks();
    }
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.manager.currentBufferSource, null);
    assert.ok(harness.manager.pendingBufferSource);
    const privateGate = harness.manager.privatePipelineSourceGates.get(
      harness.manager.pendingBufferSource
    );
    assert.ok(privateGate);
    assert.equal(privateGate.gain.value, 0);
    assert.equal(capturedIntent.intentIdentity.sourceGeneration, 9);
    assert.equal(capturedIntent.intentIdentity.intendedPosition, 3);

    releaseProof();
    assert.equal(await playing, true);
    assert.equal(harness.state.isPlaying, true);
    assert.ok(harness.manager.currentBufferSource);
    assert.equal(harness.manager.pendingBufferSource, null);
    assert.equal(privateGate.gain.value, 1);
  });
});

test('a late staged buffer source stays private without mutating the master output', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    let releaseProof;
    const proof = new Promise(resolve => { releaseProof = resolve; });
    let cleaned = 0;
    const harness = createHarness({
      calls,
      playbackMode: 'bufferSource',
      currentTrack: { name: 'Old', path: '/old.wav' },
      audioManager: {
        isStagedAudioActivationEnabled: () => true,
        stageAudioActivation: async () => ({ generation: 1 }),
        fadeOutOutput() { throw new Error('master output must stay unchanged'); },
        fadeInOutputForToken() { throw new Error('master output must stay unchanged'); },
        isSourceConnectedToPipeline: () => true,
        async activateStagedAudioCandidate(stage, callbacks) {
          const candidate = await callbacks.acquire(stage);
          await proof;
          if (!callbacks.isCandidateCurrent(candidate, stage)) {
            cleaned++;
            await callbacks.cleanup(candidate, stage);
            return { activated: false };
          }
          callbacks.commit(candidate, stage);
          return { activated: true };
        }
      }
    });
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.activeSourceGeneration = 2;

    const playing = harness.manager.playBufferSource();
    for (let i = 0; i < 5 && !harness.manager.pendingBufferSource; i++) {
      await flushMicrotasks();
    }
    const staleSource = harness.manager.pendingBufferSource;
    const privateGate = harness.manager.privatePipelineSourceGates.get(staleSource);
    assert.ok(privateGate);
    assert.equal(privateGate.gain.value, 0);
    harness.manager.currentBuffer = { duration: 30 };
    harness.manager.activeSourceGeneration = 3;
    releaseProof();

    assert.equal(await playing, false);
    assert.equal(cleaned, 1);
    assert.equal(harness.state.isPlaying, false);
    assert.equal(harness.manager.currentBufferSource, null);
    assert.equal(harness.manager.pendingBufferSource, null);
    assert.equal(privateGate.gain.value, 0);
    assert.equal(harness.manager.privatePipelineSourceGates.has(staleSource), false);
  });
});

test('staged media playback publishes only its source gate and leaves the master output unchanged', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    let releaseProof;
    const proof = new Promise(resolve => { releaseProof = resolve; });
    const audioElement = new Audio();
    const harness = createHarness({
      calls,
      playbackMode: 'audioElement',
      audioElement,
      audioManager: {
        isStagedAudioActivationEnabled: () => true,
        stageAudioActivation: async () => ({ generation: 5 }),
        fadeOutOutput() { throw new Error('master output must stay unchanged'); },
        fadeInOutputForToken() { throw new Error('master output must stay unchanged'); },
        isSourceConnectedToPipeline: () => true,
        async activateStagedAudioCandidate(stage, callbacks) {
          const candidate = await callbacks.acquire(stage);
          await proof;
          assert.equal(callbacks.isCandidateCurrent(candidate, stage), true);
          callbacks.commit(candidate, stage);
          return { activated: true };
        }
      }
    });
    const mediaSource = setConnectedMediaSource(harness, 'stagedMediaSource');

    const playing = harness.manager.playAudioElement();
    for (let i = 0; i < 5 && !harness.manager.pendingMediaActivation; i++) {
      await flushMicrotasks();
    }
    const privateGate = harness.manager.privatePipelineSourceGates.get(mediaSource);
    assert.ok(privateGate);
    assert.equal(privateGate.gain.value, 0);
    assert.equal(harness.state.isPlaying, false);

    releaseProof();
    assert.equal(await playing, true);
    assert.equal(privateGate.gain.value, 1);
    assert.equal(harness.state.isPlaying, true);
  });
});

test('catalog Repeat ONE forwards track end to the catalog transport', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const harness = createHarness({
      calls,
      currentTrackIndex: 0,
      repeatMode: 'ONE',
      state: { isStopped: false }
    });
    harness.audioPlayer.playbackManager.catalogSequence = {};

    harness.manager.handleTrackEnded();

    assert.deepEqual(calls.filter(call => call[0] === 'playback.onTrackEnded'), [
      ['playback.onTrackEnded']
    ]);
    assert.deepEqual(calls.filter(call => call[0] === 'playback.getTrack'), []);
  });
});

test('track-ended handling, monitoring, and load helpers advance playback state', async () => {
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes(path) {
        if (path !== 'C:\\song.wav') {
          throw new Error('missing');
        }
        return new Uint8Array([1, 2, 3]).buffer;
      }
    },
    fetchResponse: { ok: true, statusText: 'OK', buffer: new Uint8Array([9]).buffer }
  }, async ({ calls, intervals }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({ calls, playlist, currentTrackIndex: 1, repeatMode: 'ALL' });
    const { manager, state } = harness;

    let delegatedEndedCount = calls.filter(call => call[0] === 'playback.onTrackEnded').length;
    state.repeatMode = 'ONE';
    manager.handleTrackEnded();
    assert.equal(
      calls.filter(call => call[0] === 'playback.onTrackEnded').length,
      delegatedEndedCount + 1
    );

    state.repeatMode = 'ALL';
    delegatedEndedCount += 1;
    manager.transitionToNextTrack = async track => calls.push(['unexpectedRepeatAllTransition', track.name]);
    manager.handleTrackEnded();
    assert.equal(calls.filter(call => call[0] === 'playback.onTrackEnded').length, delegatedEndedCount + 1);
    assert.equal(state.currentTrackIndex, 1);
    assert.equal(calls.some(call => call[0] === 'unexpectedRepeatAllTransition'), false);

    const shuffleRepeatAll = createHarness({
      calls,
      playlist: [
        { name: 'Shuffle One', path: '/shuffle-one.wav' },
        { name: 'Shuffle Two', path: '/shuffle-two.wav' },
        { name: 'Shuffle Three', path: '/shuffle-three.wav' }
      ],
      currentTrackIndex: 2,
      repeatMode: 'ALL',
      state: { shuffleMode: true }
    });
    const shuffleEndedCalls = calls.filter(call => call[0] === 'playback.onTrackEnded').length;
    shuffleRepeatAll.manager.transitionToNextTrack = async track => calls.push(['unexpectedShuffleRepeatAllTransition', track.name]);
    shuffleRepeatAll.manager.handleTrackEnded();
    assert.equal(calls.filter(call => call[0] === 'playback.onTrackEnded').length, shuffleEndedCalls + 1);
    assert.equal(shuffleRepeatAll.state.currentTrackIndex, 2);
    assert.equal(calls.some(call => call[0] === 'unexpectedShuffleRepeatAllTransition'), false);

    const fallbackRepeatAll = createHarness({
      calls,
      playlist,
      currentTrackIndex: 1,
      repeatMode: 'ALL'
    });
    fallbackRepeatAll.audioPlayer.playbackManager = { playlist };
    fallbackRepeatAll.manager.transitionToNextTrack = async (track, targetIndex, userInitiated) =>
      calls.push(['fallbackRepeatAllTransition', track.name, targetIndex, userInitiated]);
    fallbackRepeatAll.manager.handleTrackEnded();
    assert.equal(calls.some(call => call[0] === 'fallbackRepeatAllTransition'), false);

    state.repeatMode = 'OFF';
    state.currentTrackIndex = 1;
    const repeatOffEndedCalls = calls.filter(call => call[0] === 'playback.onTrackEnded').length;
    manager.handleTrackEnded();
    await flushMicrotasks();
    assert.equal(
      calls.filter(call => call[0] === 'playback.onTrackEnded').length,
      repeatOffEndedCalls + 1
    );

    const noPlaylist = createHarness({ calls, playlist: [], currentTrackIndex: 0, repeatMode: 'OFF' });
    noPlaylist.manager.handleTrackEnded();
    assert.equal(calls.some(call => call[0] === 'playback.onTrackEnded'), true);

    const middle = createHarness({ calls, playlist, currentTrackIndex: 0, repeatMode: 'OFF' });
    middle.manager.handleTrackEnded();
    assert.equal(calls.some(call => call[0] === 'playback.onTrackEnded'), true);

    state.isPlaying = true;
    state.isStopped = false;
    state.isTransitioning = false;
    manager.currentBuffer = { duration: 10 };
    manager.currentBufferSource = createNode(calls, 'monitorSource');
    manager.bufferStartTime = 0;
    manager.bufferDuration = 10;
    manager.audioPlayer.audioContext.currentTime = 9.95;
    manager.handleTrackEnded = () => calls.push(['monitor.handleTrackEnded']);
    manager.setupBufferMonitoring();
    [...intervals.values()][0]();
    assert.equal(calls.some(call => call[0] === 'monitor.handleTrackEnded'), false);
    state.isPlaying = false;
    state.isStopped = true;
    state.currentTrackDuration = 10;
    state.currentTrackPosition = 2;
    [...intervals.values()][0]();
    manager.currentBuffer = null;
    [...intervals.values()][0]();

    assert.equal(manager.shouldUseElectronFileRead('C:\\song.wav'), true);
    assert.equal(manager.shouldUseElectronFileRead('file:///song.wav'), false);
    assert.equal(manager.shouldUseElectronFileRead('/song.wav'), true);
    assert.equal(manager.shouldUseElectronFileRead('folder\\song.wav'), true);
    assert.equal(manager.shouldUseElectronFileRead(42), false);
    const fileBuffer = await manager.loadTrackData({ name: 'File', file: new FakeFile('file.wav') });
    assert.equal(fileBuffer.byteLength, 3);
    assert.equal((await manager.loadTrackData({ name: 'Local', path: 'C:\\song.wav' })).byteLength, 3);
    await assert.rejects(() => manager.loadTrackData({ name: 'Missing', path: 'C:\\missing.wav' }));
    assert.equal((await manager.loadTrackData({ name: 'Remote', path: 'https://example.test/a.wav' })).byteLength, 1);
    await assert.rejects(() => manager.loadTrackData({ name: 'Invalid' }));

    const decodeHarness = createHarness({ calls, audioContextOptions: { decodeReject: true } });
    await assert.rejects(() => decodeHarness.manager.prepareTrackBuffer({ name: 'Bad', file: new FakeFile('bad.wav') }));

    const loadHarness = createHarness({ calls, playlist, currentTrackIndex: 0 });
    loadHarness.manager.prepareTrackBuffer = async () => ({ duration: 8 });
    loadHarness.manager.loadMetadata = track => calls.push(['loadMetadata', track.name]);
    loadHarness.manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['prepareNextAfterLoad']);
    await loadHarness.manager.loadTrack(playlist[0]);
    assert.equal(loadHarness.state.playbackMode, 'bufferSource');

    const duplicatePathPlaylist = [
      { name: 'Same Path A', path: '/same.wav' },
      { name: 'Same Path B', path: '/same.wav' }
    ];
    const duplicatePathLoad = createHarness({ calls, playlist: duplicatePathPlaylist, currentTrackIndex: 0 });
    duplicatePathLoad.manager.prepareTrackBuffer = async () => ({ duration: 6 });
    duplicatePathLoad.manager.loadMetadata = () => {};
    duplicatePathLoad.manager.prepareNextTrackBufferWithRepeatMode = () => {};
    await duplicatePathLoad.manager.loadTrack(duplicatePathPlaylist[1], 1);
    assert.equal(duplicatePathLoad.state.currentTrackIndex, 1);

    const duplicateLibraryPlaylist = [
      { name: 'Library A', path: '/library-a.wav', libraryTrackId: 'duplicate-id' },
      { name: 'Library B', path: '/library-b.wav', libraryTrackId: 'duplicate-id' }
    ];
    const duplicateLibraryLoad = createHarness({ calls, playlist: duplicateLibraryPlaylist, currentTrackIndex: 0 });
    duplicateLibraryLoad.manager.prepareTrackBuffer = async () => ({ duration: 7 });
    duplicateLibraryLoad.manager.loadMetadata = () => {};
    duplicateLibraryLoad.manager.prepareNextTrackBufferWithRepeatMode = () => {};
    await duplicateLibraryLoad.manager.loadTrack(duplicateLibraryPlaylist[1], 1);
    assert.equal(duplicateLibraryLoad.state.currentTrackIndex, 1);

    const resetLoad = createHarness({
      calls,
      playlist,
      currentTrackIndex: 0,
      currentTrackDuration: 99,
      currentTrackPosition: 7
    });
    resetLoad.manager.currentBuffer = { duration: 99 };
    resetLoad.manager.prepareTrackBuffer = async () => {
      assert.equal(resetLoad.manager.currentBuffer.duration, 99);
      assert.equal(resetLoad.state.currentTrackDuration, 99);
      assert.equal(resetLoad.state.currentTrackPosition, 7);
      return { duration: 8 };
    };
    resetLoad.manager.loadMetadata = () => {};
    resetLoad.manager.prepareNextTrackBufferWithRepeatMode = () => {};
    await resetLoad.manager.loadTrack(playlist[0]);
    assert.equal(resetLoad.state.currentTrackDuration, 8);

    const fallbackLoad = createHarness({ calls, playlist, currentTrackIndex: 0 });
    fallbackLoad.manager.prepareTrackBuffer = async () => { throw new Error('decode failed'); };
    fallbackLoad.manager.setupAudioElement = track => calls.push(['fallbackSetupAudioElement', track.name]);
    await fallbackLoad.manager.loadTrack(playlist[0]);
    assert.equal(fallbackLoad.state.playbackMode, 'audioElement');

    const repeatOneSkipPlaylist = [
      { name: 'Bad', path: '/bad.wav', data: new Uint8Array([1]) },
      { name: 'Good', path: '/good.wav', data: new Uint8Array([2]) }
    ];
    const repeatOneSkip = createHarness({
      calls,
      playlist: repeatOneSkipPlaylist,
      currentTrackIndex: 0,
      repeatMode: 'ONE'
    });
    const loadAttempts = [];
    repeatOneSkip.manager.prepareTrackBuffer = async track => {
      loadAttempts.push(track.name);
      if (track.name === 'Bad') throw new Error('bad decode');
      return { duration: 9 };
    };
    repeatOneSkip.manager.setupResolvedAudioElement = async () => {
      throw new Error('fallback failed');
    };
    repeatOneSkip.manager.loadMetadata = track => calls.push(['repeatOneSkipMetadata', track.name]);
    repeatOneSkip.manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['repeatOneSkipPrepareNext']);
    repeatOneSkip.audioPlayer.playbackManager.playNext = async (userInitiated, playNextOptions) => {
      calls.push(['repeatOneSkipPlayNext', userInitiated, { ...playNextOptions }]);
      await repeatOneSkip.manager.loadTrack(repeatOneSkipPlaylist[1], 1);
    };

    await repeatOneSkip.manager.loadTrack(repeatOneSkipPlaylist[0], 0);

    assert.deepEqual(loadAttempts, ['Bad']);
    assert.equal(repeatOneSkip.state.currentTrackIndex, 0);
    assert.equal(calls.some(call => call[0] === 'repeatOneSkipPlayNext'), false);
  });
});

test('catalog track reload does not require an array-backed playlist', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const ordinal = 42;
    const track = {
      name: 'Catalog Track',
      path: '/catalog.wav',
      entryInstanceId: 'catalog-sequence:42'
    };
    const playlist = new Proxy(Object.create(null), {
      get(_target, property) {
        if (property === 'length') return 1_000_000;
        if (property === String(ordinal)) return track;
        return undefined;
      }
    });
    const harness = createHarness({
      calls,
      playlist,
      currentTrack: track,
      currentTrackIndex: ordinal
    });
    harness.audioPlayer.playbackManager.getTrackIndex = (candidate, identityOnly = false) => {
      calls.push(['playback.getTrackIndex', candidate, identityOnly]);
      return candidate === track ? ordinal : -1;
    };
    harness.manager.prepareTrackBuffer = async () => ({ duration: 8 });
    harness.manager.loadMetadata = () => {};
    harness.manager.prepareNextTrackBufferWithRepeatMode = () => {};

    assert.equal(await harness.manager.loadTrack(track, ordinal), true);
    assert.equal(harness.state.currentTrackIndex, ordinal);
    assert.equal(
      calls.some(call => call[0] === 'playback.getTrackIndex' && call[2] === true),
      true
    );
  });
});

test('out-of-order loadTrack completions do not overwrite the active track', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const { manager, state } = createHarness({ calls, playlist, currentTrackIndex: 0 });
    const pending = new Map();

    manager.prepareTrackBuffer = async track => new Promise(resolve => {
      pending.set(track.name, resolve);
    });
    manager.loadMetadata = track => calls.push(['loadMetadata', track.name]);
    manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['prepareNextAfterLoad']);

    const firstLoad = manager.loadTrack(playlist[0]);
    const secondLoad = manager.loadTrack(playlist[1]);

    pending.get('Two')({ duration: 22 });
    await secondLoad;
    assert.equal(state.currentTrackName, 'Two');
    assert.equal(manager.currentBuffer.duration, 22);

    pending.get('One')({ duration: 11 });
    await firstLoad;
    assert.equal(state.currentTrackName, 'Two');
    assert.equal(manager.currentBuffer.duration, 22);
    assert.deepEqual(calls.filter(call => call[0] === 'loadMetadata'), [
      ['loadMetadata', 'Two']
    ]);
  });
});

test('repeat OFF first-track preparation is discarded after a newer load starts', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist,
      currentTrackIndex: 1,
      repeatMode: 'OFF'
    });
    const { manager, state } = harness;
    const { playbackManager } = installMaterializedPlaybackManager(harness, playlist);
    const pending = new Map();

    manager.prepareTrackBuffer = async (track, isStale) => new Promise(resolve => {
      pending.set(track.name, { resolve, isStale });
    });
    manager.loadMetadata = track => calls.push(['loadMetadata', track.name]);
    manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['prepareNextAfterLoad']);

    manager.handleTrackEnded();
    assert.equal(state.currentTrackIndex, 0);
    assert.equal(state.currentTrack.name, 'One');
    assert.equal(pending.get('One').isStale(), false);

    const secondLoad = manager.loadTrack(playlist[1]);
    assert.equal(pending.get('One').isStale(), true);
    pending.get('Two').resolve({ duration: 22 });
    await secondLoad;
    assert.equal(state.currentTrackName, 'Two');
    assert.equal(manager.currentBuffer.duration, 22);

    pending.get('One').resolve({ duration: 11 });
    await flushMicrotasks();
    assert.equal(state.currentTrackName, 'Two');
    assert.equal(manager.currentBuffer.duration, 22);
    assert.equal(calls.some(call =>
      call[0] === 'state.updateState' &&
      call[2] === 'First track buffer prepared for next playback'
    ), false);
    playbackManager.dispose();
  });
});

test('repeat OFF first-track ready state keeps the committed buffer until prebuffer commit', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const endedBuffer = { duration: 99 };
    const harness = createHarness({
      calls,
      playlist,
      currentTrackIndex: 1,
      repeatMode: 'OFF',
      state: {
        currentTrack: playlist[1],
        currentBuffer: endedBuffer
      }
    });
    const { manager, state } = harness;
    const { playbackManager } = installMaterializedPlaybackManager(harness, playlist);
    let resolvePrepare;

    manager.currentBuffer = endedBuffer;
    manager.bufferDuration = endedBuffer.duration;
    manager.prepareTrackBuffer = async () => new Promise(resolve => {
      resolvePrepare = resolve;
    });
    manager.loadMetadata = () => {};
    manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['prepareNextAfterStoppedPrebuffer']);

    manager.handleTrackEnded();

    assert.equal(state.currentTrackIndex, 0);
    assert.equal(state.currentTrack.name, 'One');
    assert.equal(state.currentBuffer, endedBuffer);
    assert.equal(manager.currentBuffer, endedBuffer);
    assert.equal(manager.bufferDuration, endedBuffer.duration);
    assert.equal(manager.hasCurrentBuffer(), true);

    resolvePrepare({ duration: 11 });
    await flushMicrotasks();
    await flushMicrotasks();
    assert.equal(manager.currentBuffer.duration, 11);
    playbackManager.dispose();
  });
});

test('repeat OFF first-track prebuffer does not start monitoring while stopped', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist,
      currentTrackIndex: 1,
      repeatMode: 'OFF'
    });
    const { manager, state } = harness;
    const { playbackManager } = installMaterializedPlaybackManager(harness, playlist);

    manager.prepareTrackBuffer = async () => ({ duration: 11 });
    manager.loadMetadata = () => {};
    manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['prepareNextAfterStoppedPrebuffer']);

    manager.handleTrackEnded();
    await flushMicrotasks();

    assert.equal(state.isStopped, true);
    assert.equal(manager.currentBuffer.duration, 11);
    assert.equal(manager.bufferMonitoringInterval, null);
    assert.equal(calls.some(call => call[0] === 'setInterval'), false);
    playbackManager.dispose();
  });
});

test('stale catalog artwork callbacks do not update the current track state', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const oldTrack = { name: 'Old', meta: { title: 'Old Title', artworkId: 'old-art' } };
    const newTrack = { name: 'New', meta: { title: 'New Title' } };
    const { audioPlayer, manager, state } = createHarness({
      calls,
      playlist: [oldTrack],
      state: { currentTrack: oldTrack }
    });
    let resolveOldArtwork;

    window.libraryManager = {
      getArtworkThumbURL(artworkId) {
        calls.push(['getArtworkThumbURL', artworkId]);
        return new Promise(resolve => {
          resolveOldArtwork = resolve;
        });
      }
    };

    manager.loadMetadata(oldTrack);
    state.currentTrack = newTrack;
    manager.loadMetadata(newTrack);

    resolveOldArtwork('blob:old-art');
    await flushMicrotasks();

    assert.equal(state.currentTrackName, 'New Title');
    assert.equal(state.artworkUrl, '');
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'New Title');
  });
});

test('v2 catalog metadata requests Now Playing artwork by track identity', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = {
      name: 'Catalog Track',
      libraryTrackId: 'track-uid-1',
      meta: { title: 'Catalog Title', artworkId: null }
    };
    const { manager, state } = createHarness({
      calls,
      playlist: [track],
      state: { currentTrack: track }
    });
    window.libraryManager = {
      runtime: 'web',
      async getArtworkThumbURL(trackUid, options) {
        calls.push(['getArtworkThumbURL', trackUid, options]);
        return '';
      }
    };

    manager.loadMetadata(track);
    assert.equal(state.isTrackPresentationPending, true);
    await flushMicrotasks();

    assert.equal(state.isTrackPresentationPending, false);
    assert.equal(calls.some(call =>
      call[0] === 'getArtworkThumbURL' &&
      call[1] === 'track-uid-1' &&
      call[2]?.reason === 'now-playing'
    ), true);
  });
});

test('catalog artwork remains current when the same playback entry moves from provisional index zero', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = {
      entryInstanceId: 'entry-current',
      name: 'Catalog Track',
      libraryTrackId: 'track-current',
      meta: { title: 'Catalog Title', artworkId: null }
    };
    const publishedTrack = { ...track };
    const { manager, playlist, state } = createHarness({
      calls,
      playlist: [track],
      state: { currentTrack: track, currentTrackIndex: 0 }
    });
    let resolveArtwork;
    window.libraryManager = {
      runtime: 'web',
      getArtworkThumbURL() {
        return new Promise(resolve => { resolveArtwork = resolve; });
      }
    };

    manager.loadMetadata(track, null, 0);
    playlist.splice(0, playlist.length,
      { entryInstanceId: 'entry-before-1', libraryTrackId: 'track-current' },
      { entryInstanceId: 'entry-before-2', libraryTrackId: 'track-before-2' },
      publishedTrack
    );
    state.currentTrackIndex = 2;
    state.currentTrack = publishedTrack;
    resolveArtwork('blob:catalog-art');
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(state.artworkUrl, 'blob:catalog-art');
    assert.equal(state.isTrackPresentationPending, false);
  });
});

test('direct CUE metadata presents its sibling artwork in the player', async () => {
  await withAudioContextGlobals({}, async ({ calls, mediaSession, objectUrls }) => {
    const track = {
      name: 'Artist - First',
      meta: {
        title: 'First',
        artist: 'Artist',
        album: 'Album',
        picture: { data: new Uint8Array([1, 2, 3]), format: 'image/png' }
      }
    };
    const { manager, state } = createHarness({
      calls,
      playlist: [track],
      state: { currentTrack: track }
    });

    manager.loadMetadata(track);

    assert.ok(state.artworkUrl);
    assert.equal(state.isTrackPresentationPending, false);
    assert.equal(manager.currentArtworkURL, state.artworkUrl);
    assert.equal(objectUrls.some(call => call[0] === 'create' && call[1] === state.artworkUrl), true);
    assert.equal(mediaSession.metadata.metadata.artwork[0].src, state.artworkUrl);
  });
});

test('OpenHome metadata presents its gateway artwork in the player', async () => {
  await withAudioContextGlobals({}, async ({ calls, mediaSession }) => {
    const artworkUrl = `http://127.0.0.1:43123/openhome-media/${'a'.repeat(32)}`;
    const track = {
      name: 'Remote Track',
      sourceKind: 'openhome',
      meta: {
        title: 'Remote Title',
        artist: 'Remote Artist',
        album: 'Remote Album',
        artworkUrl
      }
    };
    const { manager, state } = createHarness({
      calls,
      playlist: [track],
      state: { currentTrack: track }
    });

    manager.loadMetadata(track);

    assert.equal(state.artworkUrl, artworkUrl);
    assert.equal(state.isTrackPresentationPending, false);
    assert.equal(mediaSession.metadata.metadata.artwork[0].src, artworkUrl);
  });
});

test('late file tags do not update the current track state', async () => {
  await withAudioContextGlobals({}, async ({ calls, objectUrls }) => {
    const oldTrack = {
      name: 'Old',
      file: createHeldId3File('old.mp3', {
        title: 'Old Title',
        artist: 'Old Artist',
        picture: { data: new Uint8Array([1, 2, 3]), format: 'image/png' }
      })
    };
    const newTrack = { name: 'New', file: createHeldId3File('new.mp3', { title: 'New Title' }) };
    const { audioPlayer, manager, state } = createHarness({
      calls,
      playlist: [oldTrack],
      state: { currentTrack: oldTrack }
    });

    manager.loadMetadata(oldTrack);
    state.currentTrack = newTrack;
    manager.loadMetadata(newTrack);

    newTrack.file.release();
    await settleFileTags();
    oldTrack.file.release();
    await settleFileTags();

    assert.equal(state.currentTrackName, 'New Title');
    assert.equal(state.artworkUrl, '');
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'New Title');
    assert.equal(objectUrls.some(call => call[0] === 'create'), false);
  });
});

test('file tags normalize legacy CP932 text before updating playback display', async () => {
  await withAudioContextGlobals({}, async ({ calls, mediaSession }) => {
    const track = {
      name: '01-土曜日の嘘.mp3',
      file: createId3File('01-土曜日の嘘.mp3', {
        title: [0x93, 0x79, 0x97, 0x6a, 0x93, 0xfa, 0x82, 0xcc, 0x89, 0x52],
        artist: [0x90, 0x58, 0x8e, 0x52, 0x92, 0xbc, 0x91, 0xbe, 0x98, 0x4e],
        album: [0x8c, 0x86, 0x8d, 0xec, 0x90, 0xef, 0x20, 0x32, 0x30, 0x30, 0x31, 0x81, 0x60, 0x32, 0x30, 0x30, 0x35, 0x20, 0x5b, 0x42, 0x6f, 0x6e, 0x75, 0x73, 0x20, 0x44, 0x69, 0x73, 0x63, 0x5d]
      })
    };
    const { audioPlayer, manager, state } = createHarness({
      calls,
      playlist: [track],
      currentTrackIndex: 0,
      state: { currentTrack: track }
    });

    manager.loadMetadata(track, null, 0);
    await settleFileTags();

    assert.equal(state.currentTrackName, '森山直太朗 - 土曜日の嘘');
    assert.equal(state.isTrackPresentationPending, false);
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, '森山直太朗 - 土曜日の嘘');
    assert.equal(mediaSession.metadata.metadata.title, '土曜日の嘘');
    assert.equal(mediaSession.metadata.metadata.artist, '森山直太朗');
    assert.equal(mediaSession.metadata.metadata.album, '傑作撰 2001～2005 [Bonus Disc]');
  });
});

test('WAV RIFF INFO metadata normalizes raw CP932 tags before updating playback display', async () => {
  await withAudioContextGlobals({}, async ({ calls, mediaSession }) => {
    const artistBytes = bytesFromHex('95bd89ea837d838a834a00');
    const albumBytes = bytesFromHex('83828369a5838a8354202081608367838a83728385815b836781458367834481458369836283678145834c8393834f81458352815b838b816000');
    const file = new FakeBlobFile('ddcb130163-3_1_01.wav', createRiffInfoWaveBytes([
      { id: 'INAM', data: asciiBytes('MONA LISA\0') },
      { id: 'IART', data: artistBytes },
      { id: 'IPRD', data: albumBytes }
    ]));
    const track = { name: file.name, file };
    const { audioPlayer, manager, state } = createHarness({
      calls,
      playlist: [track],
      currentTrackIndex: 0,
      state: { currentTrack: track }
    });

    manager.loadMetadata(track, null, 0);
    await settleFileTags();

    assert.equal(state.currentTrackName, '平賀マリカ - MONA LISA');
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, '平賀マリカ - MONA LISA');
    assert.equal(mediaSession.metadata.metadata.title, 'MONA LISA');
    assert.equal(mediaSession.metadata.metadata.artist, '平賀マリカ');
    assert.equal(mediaSession.metadata.metadata.album, 'モナ･リサ  ～トリビュート・トゥ・ナット・キング・コール～');
  });
});

test('Ogg file tags and artwork reach the playback display', async () => {
  await withAudioContextGlobals({}, async ({ calls, mediaSession }) => {
    const track = { name: 'song.opus', file: new FakeBlobFile('song.opus', createOpusBytes([
      'TITLE=Opus Title',
      'ARTIST=Opus Artist',
      'ALBUM=Opus Album',
      `METADATA_BLOCK_PICTURE=${createFlacPictureBase64('image/png', new Uint8Array([1, 2, 3]))}`
    ])) };
    const { manager, state } = createHarness({
      calls,
      playlist: [track],
      state: { currentTrack: track }
    });

    manager.loadMetadata(track, null, 0);
    await settleFileTags();

    assert.equal(state.currentTrackName, 'Opus Artist - Opus Title');
    assert.equal(mediaSession.metadata.metadata.album, 'Opus Album');
    assert.ok(state.artworkUrl);
  });
});

test('native document files that are not File instances show their embedded tags', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const { name, size, slice, _buffer } = createId3File('document.mp3', { title: 'Document Title' });
    const track = { name, file: { name, size, slice, _buffer } };
    const { manager, state } = createHarness({
      calls,
      playlist: [track],
      state: { currentTrack: track }
    });

    manager.loadMetadata(track, null, 0);
    await settleFileTags();

    assert.equal(state.currentTrackName, 'Document Title');
  });
});

test('disconnect invalidates pending metadata so late file artwork is ignored', async () => {
  await withAudioContextGlobals({}, async ({ calls, objectUrls }) => {
    const fileTrack = {
      name: 'Pending Track',
      file: createHeldId3File('pending.mp3', {
        title: 'Late Title',
        artist: 'Late Artist',
        picture: { data: new Uint8Array([1, 2, 3]), format: 'image/png' }
      })
    };
    const { manager, state } = createHarness({
      calls,
      playlist: [fileTrack],
      currentTrackIndex: 0,
      state: {
        currentTrack: fileTrack,
        currentTrackName: 'Pending Track'
      }
    });
    manager.beginTransitionRequest(fileTrack, 0);
    const loadRequest = manager.beginLoadRequest(fileTrack, 0);

    manager.loadMetadata(fileTrack, loadRequest, 0);
    assert.notEqual(manager.activeLoadRequest, null);
    assert.notEqual(manager.activeMetadataRequest, null);
    assert.notEqual(manager.activeTransitionRequest, null);

    manager.disconnect();
    assert.equal(manager.activeLoadRequest, null);
    assert.equal(manager.activeMetadataRequest, null);
    assert.equal(manager.activeTransitionRequest, null);

    fileTrack.file.release();
    await settleFileTags();

    assert.equal(state.currentTrack, null);
    assert.equal(state.currentTrackName, '');
    assert.equal(state.artworkUrl, '');
    assert.equal(manager.currentArtworkURL, null);
    assert.equal(objectUrls.some(call => call[0] === 'create'), false);
  });
});

test('disconnect restores a silent fallback source when no canonical input exists', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };
    const harness = createHarness({ calls, noOriginalSource: true });
    harness.audioManager.ioManager.inputSourceNode = null;
    const staleNode = createNode(calls, 'destroyedPlayerSource');
    harness.audioManager.sourceNode = staleNode;

    harness.manager.disconnect();

    assert.notEqual(harness.audioManager.sourceNode, staleNode);
    assert.equal(harness.audioManager.sourceNode.name, 'gain');
    assert.equal(harness.manager.originalSourceNode, harness.audioManager.sourceNode);
    assert.equal(calls.some(call => call[0] === 'node.connect' &&
      call[1] === 'gain' && call[2] === 'worklet'), true);
  });
});

test('disconnect never publishes a canonical input that failed to reconnect', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };
    const harness = createHarness({ calls, connectSourceReturnsFalse: true });
    const canonicalInput = harness.manager.originalSourceNode;

    harness.manager.disconnect();

    assert.notEqual(harness.audioManager.sourceNode, canonicalInput);
    assert.equal(harness.audioManager.sourceNode.name, 'gain');
    assert.equal(harness.manager.originalSourceNode, harness.audioManager.sourceNode);
  });
});

test('catalog metadata revokes previous embedded artwork URL', async () => {
  await withAudioContextGlobals({}, async ({ calls, objectUrls }) => {
    const embeddedTrack = {
      name: 'Embedded Track',
      file: createId3File('embedded.mp3', {
        title: 'Embedded Title',
        artist: 'Embedded Artist',
        picture: { data: new Uint8Array([4, 5, 6]), format: 'image/png' }
      })
    };
    const catalogTrack = {
      name: 'Catalog Track',
      meta: {
        title: 'Catalog Title',
        artist: 'Catalog Artist'
      }
    };
    const { audioPlayer, manager, state } = createHarness({
      calls,
      playlist: [embeddedTrack, catalogTrack],
      currentTrackIndex: 0,
      state: { currentTrack: embeddedTrack }
    });

    manager.loadMetadata(embeddedTrack, null, 0);
    await settleFileTags();

    const artworkUrl = state.artworkUrl;
    assert.ok(artworkUrl);
    assert.equal(manager.currentArtworkURL, artworkUrl);
    assert.equal(objectUrls.some(call => call[0] === 'create' && call[1] === artworkUrl), true);

    state.currentTrack = catalogTrack;
    state.currentTrackIndex = 1;
    manager.loadMetadata(catalogTrack, null, 1);

    assert.equal(state.currentTrackName, 'Catalog Artist - Catalog Title');
    assert.equal(state.artworkUrl, '');
    assert.equal(state.isTrackPresentationPending, false);
    assert.equal(manager.currentArtworkURL, null);
    assert.equal(objectUrls.some(call => call[0] === 'revoke' && call[1] === artworkUrl), true);
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'Catalog Artist - Catalog Title');
  });
});

test('desktop path tracks show embedded tags read by path', async () => {
  const tagReads = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readTrackTags(path) {
        tagReads.push(path);
        return {
          title: 'PENIA',
          artist: 'Frieve-A',
          album: '',
          sourceFormat: { sampleRate: 96000, bitsPerSample: 24, codec: 'FLAC' },
          picture: { data: new Uint8Array([1, 2, 3]), format: 'image/jpeg' }
        };
      }
    }
  }, async ({ calls, objectUrls }) => {
    const pathTrack = { name: 'penia.flac', path: 'D:\\Music\\penia.flac', meta: { title: '', artist: '', album: '' } };
    const { audioPlayer, manager, state } = createHarness({
      calls,
      playlist: [pathTrack],
      currentTrackIndex: 0,
      state: { currentTrack: pathTrack }
    });

    manager.loadMetadata(pathTrack, null, 0);
    await flushMicrotasks();

    assert.deepEqual(tagReads, ['D:\\Music\\penia.flac']);
    // Diagnostics reuse the format of this read.
    assert.deepEqual(pathTrack.sourceFormat, { sampleRate: 96000, bitsPerSample: 24, codec: 'FLAC' });
    assert.equal(state.currentTrackName, 'Frieve-A - PENIA');
    assert.ok(state.artworkUrl);
    assert.equal(manager.currentArtworkURL, state.artworkUrl);
    assert.equal(objectUrls.some(call => call[0] === 'create' && call[1] === state.artworkUrl), true);
    assert.equal(state.isTrackPresentationPending, false);
    assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'Frieve-A - PENIA');
  });
});

test('desktop path tracks keep the file name when tags cannot be read by path', async () => {
  for (const readTrackTags of [async () => null, async () => { throw new Error('unreadable'); }]) {
    await withAudioContextGlobals({
      electronIntegration: { isElectron: true },
      electronAPI: { readTrackTags }
    }, async ({ calls, objectUrls }) => {
      const pathTrack = { name: 'untagged.flac', path: 'D:\\Music\\untagged.flac' };
      const { audioPlayer, manager, state } = createHarness({
        calls,
        playlist: [pathTrack],
        currentTrackIndex: 0,
        state: { currentTrack: pathTrack }
      });

      manager.loadMetadata(pathTrack, null, 0);
      await flushMicrotasks();

      assert.equal(state.currentTrackName, 'untagged.flac');
      assert.equal(state.artworkUrl, '');
      assert.equal(state.isTrackPresentationPending, false);
      assert.equal(objectUrls.some(call => call[0] === 'create'), false);
      assert.equal(audioPlayer.ui.trackNameDisplay.textContent, 'untagged.flac');
    });
  }
});

test('stale nextBuffer preparation and consumption are discarded', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const trackA = { name: 'A', path: '/a.wav', data: new Uint8Array([1]) };
    const trackB = { name: 'B', path: '/b.wav', data: new Uint8Array([2]) };
    const inserted = { name: 'Inserted', path: '/inserted.wav', data: new Uint8Array([3]) };
    const playlist = [trackA, trackB];
    const { manager } = createHarness({ calls, playlist, currentTrackIndex: 0 });
    let resolvePrepared;

    manager.prepareTrackBuffer = async track => new Promise(resolve => {
      calls.push(['prepareTrackBuffer', track.name]);
      resolvePrepared = resolve;
    });

    const preparePromise = manager.prepareNextTrackBufferWithRepeatMode();
    playlist.splice(1, 0, inserted);
    resolvePrepared({ duration: 5 });
    await preparePromise;
    assert.equal(manager.nextBuffer, null);

    setPreparedNextBuffer(manager, trackB, { duration: 9 });
    manager.prepareTrackBuffer = async track => ({ duration: track.name.length });

    await manager.transitionToNextTrack(inserted);
    assert.equal(manager.nextBuffer?.track, trackB);
    assert.equal(manager.getCurrentState().currentTrack, inserted);
  });
});

test('manual transition candidate failures keep the committed backend state unpublished', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Bad', path: '/bad.wav', data: new Uint8Array([2]) },
      { name: 'Good', path: '/good.wav', data: new Uint8Array([3]) }
    ];
    const { manager, state } = createHarness({ calls, playlist, currentTrackIndex: 0 });

    manager.prepareTrackBuffer = async track => {
      if (track.name === 'Bad') throw new Error('decode failed');
      return { duration: 12 };
    };
    manager.prepareMediaTransitionCandidate = async () => {
      throw new Error('fallback failed');
    };
    manager.play = async () => {
      calls.push(['transitionFailurePlay']);
      return true;
    };

    assert.equal(await manager.transitionToNextTrack(playlist[1], 1), false);
    assert.equal(calls.some(call => call[0] === 'transitionFailurePlay'), false);
    assert.equal(
      calls.filter(call => call[0] === 'state.updateState' && call[2] === 'Transition completed').length,
      0
    );
    assert.equal(calls.some(call => call[0] === 'playback.playNext'), false);
    assert.equal(state.isTransitioning, false);
    assert.equal(state.isPlaying, false);
  });
});

test('ordinary load failure preserves the committed backend, state, and object URL', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const oldTrack = { name: 'Old', path: '/old.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'Bad', path: '/bad.wav', data: new Uint8Array([2]) };
    const harness = createHarness({
      calls,
      playlist: [oldTrack, nextTrack],
      currentTrack: oldTrack,
      currentTrackIndex: 0,
      currentTrackDuration: 9,
      currentTrackPosition: 4,
      isPlaying: true,
      isStopped: false
    });
    const oldBuffer = { duration: 9 };
    const oldSource = createNode(calls, 'old-load-source');
    harness.manager.currentBuffer = oldBuffer;
    harness.manager.currentBufferSource = oldSource;
    harness.manager.bufferDuration = 9;
    harness.manager.currentObjectURL = 'blob:old';
    harness.manager.prepareTrackBuffer = async () => { throw new Error('decode failed'); };
    harness.manager.prepareMediaTransitionCandidate = async () => { throw new Error('media failed'); };

    assert.equal(await harness.manager.loadTrack(nextTrack, 1), false);
    assert.equal(harness.manager.currentBuffer, oldBuffer);
    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.manager.currentObjectURL, 'blob:old');
    assert.equal(harness.state.currentTrack, oldTrack);
    assert.equal(harness.state.currentTrackIndex, 0);
    assert.equal(harness.state.currentTrackPosition, 4);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === 'old-load-source'), false);
  });
});

test('normal media readiness errors preserve old playback and expose only a generic UI error', async () => {
  const uiErrors = [];
  await withAudioContextGlobals({
    audioElements: [{ readyState: 0, duration: Number.NaN }],
    uiManager: { setError(...args) { uiErrors.push(args); } }
  }, async ({ calls }) => {
    const oldTrack = { name: 'Old', path: '/old.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'Remote', path: 'https://example.test/missing.flac' };
    const harness = createHarness({
      calls,
      playlist: [oldTrack, nextTrack],
      currentTrack: oldTrack,
      currentTrackIndex: 0,
      currentTrackPosition: 3,
      isPlaying: true,
      isStopped: false
    });
    const oldSource = createNode(calls, 'old-normal-media-source');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    harness.manager.currentObjectURL = 'blob:old-normal';

    const loading = harness.manager.loadTrack(nextTrack, 1);
    await flushMicrotasks();
    const candidate = FakeAudioElement.instances[0];
    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.state.currentTrack, oldTrack);
    assert.equal(harness.manager.currentObjectURL, 'blob:old-normal');

    candidate.dispatch('error');
    assert.equal(await loading, false);
    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.state.currentTrack, oldTrack);
    assert.equal(harness.state.currentTrackPosition, 3);
    assert.equal(harness.manager.currentObjectURL, 'blob:old-normal');
    assert.equal((candidate.listeners.get('loadedmetadata') || []).length, 0);
    assert.equal((candidate.listeners.get('error') || []).length, 0);
    assert.deepEqual(uiErrors, [['error.playbackCommandFailed', true]]);
  });
});

test('large local media readiness errors revoke only the candidate URL and preserve old playback', async () => {
  await withAudioContextGlobals({
    audioElements: [{ readyState: 0, duration: Number.NaN }]
  }, async ({ calls, objectUrls }) => {
    const oldTrack = { name: 'Old', path: '/old.wav', data: new Uint8Array([1]) };
    const largeFile = new FakeFile('large-local.flac');
    largeFile.size = (256 * 1024 * 1024) + 1;
    const nextTrack = { name: 'Large local', file: largeFile };
    const harness = createHarness({
      calls,
      playlist: [oldTrack, nextTrack],
      currentTrack: oldTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false
    });
    const oldSource = createNode(calls, 'old-large-media-source');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    harness.manager.currentObjectURL = 'blob:old-large';

    const loading = harness.manager.loadTrack(nextTrack, 1);
    await flushMicrotasks();
    const candidate = FakeAudioElement.instances[0];
    candidate.dispatch('error');

    assert.equal(await loading, false);
    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.state.currentTrack, oldTrack);
    assert.equal(harness.manager.currentObjectURL, 'blob:old-large');
    assert.deepEqual(objectUrls.filter(call => call[1] === 'blob:large-local.flac'), [
      ['create', 'blob:large-local.flac'],
      ['revoke', 'blob:large-local.flac']
    ]);
  });
});

test('media metadata commits once and stale blob readiness cleans up exactly once', async () => {
  await withAudioContextGlobals({
    audioElements: [
      { readyState: 0, duration: Number.NaN },
      { readyState: 0, duration: Number.NaN },
      { readyState: 1, duration: 14 }
    ]
  }, async ({ calls, objectUrls }) => {
    const oldTrack = { name: 'Old', path: '/old.wav', data: new Uint8Array([1]) };
    const readyTrack = { name: 'Ready', path: 'https://example.test/ready.flac' };
    const staleFile = new FakeFile('stale-large.flac');
    staleFile.size = (256 * 1024 * 1024) + 1;
    const staleTrack = { name: 'Stale', file: staleFile };
    const replacementTrack = { name: 'Replacement', path: 'https://example.test/replacement.flac' };
    const harness = createHarness({
      calls,
      playlist: [oldTrack, readyTrack, staleTrack, replacementTrack],
      currentTrack: oldTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false
    });
    const oldSource = createNode(calls, 'old-metadata-source');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;

    const readyLoad = harness.manager.loadTrack(readyTrack, 1);
    await flushMicrotasks();
    const readyCandidate = FakeAudioElement.instances[0];
    assert.equal(harness.manager.currentBufferSource, oldSource);
    readyCandidate.readyState = 1;
    readyCandidate.duration = 12;
    readyCandidate.dispatch('loadedmetadata');
    readyCandidate.dispatch('loadedmetadata');
    assert.equal(await readyLoad, true);
    assert.equal(harness.state.currentTrack, readyTrack);
    assert.equal(calls.filter(call => call[0] === 'state.updateState' &&
      call[2] === 'Prepared track load committed').length, 1);

    const committedElement = harness.audioPlayer.audioElement;
    const committedSource = harness.manager.mediaSource;
    const staleLoad = harness.manager.loadTrack(staleTrack, 2);
    await flushMicrotasks();
    const staleCandidate = FakeAudioElement.instances[1];
    const replacementLoad = harness.manager.loadTrack(replacementTrack, 3);

    assert.equal(await staleLoad, false);
    assert.equal(harness.audioPlayer.audioElement, committedElement);
    assert.equal(harness.manager.mediaSource, committedSource);
    assert.equal(harness.state.currentTrack, readyTrack);
    assert.equal((staleCandidate.listeners.get('loadedmetadata') || []).length, 0);
    assert.equal((staleCandidate.listeners.get('error') || []).length, 0);
    assert.deepEqual(objectUrls.filter(call => call[1] === 'blob:stale-large.flac'), [
      ['create', 'blob:stale-large.flac'],
      ['revoke', 'blob:stale-large.flac']
    ]);

    assert.equal(await replacementLoad, true);
    assert.equal(harness.state.currentTrack, replacementTrack);
  });
});

test('candidate connection preflight failure occurs before committed backend teardown', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const oldTrack = { name: 'Old', path: '/old.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'Next', path: '/next.wav', data: new Uint8Array([2]) };
    const harness = createHarness({
      calls,
      playlist: [oldTrack, nextTrack],
      currentTrack: oldTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false
    });
    const oldSource = createNode(calls, 'old-gate-source');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    harness.manager.prepareTrackBuffer = async () => ({ duration: 6 });
    harness.manager.ensurePipelineSourceConnected = () => false;

    assert.equal(await harness.manager.transitionToNextTrack(nextTrack, 1, false), false);
    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.state.currentTrack, oldTrack);
    assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === 'old-gate-source'), false);
  });
});

test('manual transition invalidates and never consumes the decoded automatic move', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const tracks = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({ calls, playlist: tracks, currentTrack: tracks[0], currentTrackIndex: 0 });
    setPreparedNextBuffer(harness.manager, tracks[1], { duration: 99 }, 1);
    harness.manager.nextBuffer.automaticMovePlan = { kind: 'automatic' };
    harness.manager.prepareTrackBuffer = async track => {
      calls.push(['manual.prepareTrackBuffer', track.name]);
      return { duration: 7 };
    };
    harness.manager.prepareNextTrackBufferWithRepeatMode = () => {};
    const boundaryFrames = captureStreamBoundaries(harness);

    assert.equal(await harness.manager.transitionToNextTrack(tracks[1], 1), true);
    assert.deepEqual(boundaryFrames, [10 * 48000], 'the committed track starts now');
    assert.equal(harness.manager.currentBuffer.duration, 7);
    assert.deepEqual(calls.filter(call => call[0] === 'manual.prepareTrackBuffer'), [
      ['manual.prepareTrackBuffer', 'Two']
    ]);
    assert.equal(harness.manager.nextBuffer, null);
  });
});

test('rolling PCM transition disconnects the old output before unmuting the next output', async () => {
  await withAudioContextGlobals({}, async () => {
    for (const canPromote of [true, false]) {
      const { manager, playlist, state, calls } = createHarness({
        playbackMode: 'rollingPcm',
        isPlaying: true
      });
      const previous = {
        sourceNode: createNode(calls, 'oldRollingSource'),
        async dispose() {}
      };
      manager.rollingTransport = previous;
      const source = createNode(calls, 'nextRollingSource');
      manager.preparePlaybackSource(source, playlist[1]);
      assert.equal(manager.connectPrivatePipelineSource(source), true);
      const gate = manager.getPipelineSourceNode(source);
      const transport = {
        sourceNode: source,
        prepared: true,
        activate: () => true,
        promoteReservation(previousTransport) {
          assert.equal(previousTransport, previous);
          calls.push(['promoteReservation']);
          return canPromote;
        }
      };
      const candidate = {
        mode: 'rollingPcm',
        metadata: { durationSec: 12, sampleRate: 48000 },
        source,
        transport,
        sourceGeneration: 2
      };
      const setMuted = manager.setPrivatePipelineSourceMuted.bind(manager);
      manager.setPrivatePipelineSourceMuted = (node, muted) => {
        if (!muted) calls.push(['unmuteCandidate']);
        return setMuted(node, muted);
      };

      assert.equal(manager.commitPreparedTrackCandidate(candidate, {
        playableTrack: playlist[1],
        decisionRecord: {},
        targetIndex: 1
      }, null, () => false, true), canPromote);

      const handoff = calls.filter(call => call[0] === 'promoteReservation' ||
        call[0] === 'unmuteCandidate' || (call[0] === 'disconnectSourceFromPipeline' &&
          call[1] === 'oldRollingSource'));
      assert.deepEqual(handoff, canPromote ? [
        ['promoteReservation'],
        ['disconnectSourceFromPipeline', 'oldRollingSource'],
        ['unmuteCandidate']
      ] : [['promoteReservation']]);
      assert.equal(gate.gain.value, canPromote ? 1 : 0);
      assert.equal(manager.rollingTransport, canPromote ? transport : previous);
      assert.equal(state.currentTrackIndex, canPromote ? 1 : 0);
      manager.clearBufferMonitoring();
    }
  });
});

test('buffer to media transition tears down the old backend before one state commit', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const currentTrack = { name: 'Buffered', path: '/buffered.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'Streamed', path: 'https://example.test/streamed.wav' };
    const harness = createHarness({
      calls,
      playlist: [currentTrack, nextTrack],
      currentTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const oldSource = createNode(calls, 'oldBuffer');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    harness.manager.bufferDuration = 8;
    const setMuted = harness.manager.setPrivatePipelineSourceMuted.bind(harness.manager);
    harness.manager.setPrivatePipelineSourceMuted = (source, muted) => {
      calls.push(['candidate.gate', muted ? 'mute' : 'unmute']);
      return setMuted(source, muted);
    };
    calls.length = 0;

    assert.equal(await harness.manager.transitionToNextTrack(nextTrack, 1, false), true);

    const stopIndex = calls.findIndex(call => call[0] === 'node.stop' && call[1] === 'oldBuffer');
    const disconnectIndex = calls.findIndex(call => call[0] === 'node.disconnect' && call[1] === 'oldBuffer');
    const unmuteIndex = calls.findIndex(call => call[0] === 'candidate.gate' && call[1] === 'unmute');
    const commitIndex = calls.findIndex(call => call[0] === 'state.updateState' &&
      call[2] === 'Prepared track transition committed');
    assert.ok(stopIndex >= 0 && stopIndex < unmuteIndex && unmuteIndex < commitIndex);
    assert.ok(disconnectIndex >= 0 && disconnectIndex < unmuteIndex);
    assert.equal(harness.manager.currentBufferSource, null);
    assert.ok(harness.manager.mediaSource);
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.state.currentTrack, nextTrack);
    assert.equal(calls.some(call => call[0] === 'node.disconnect' && call[1] === 'oldBuffer'), true);
  });
});

test('media to buffer transition pauses and disconnects the old backend before commit', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const currentTrack = { name: 'Streamed', path: 'https://example.test/streamed.wav' };
    const nextTrack = { name: 'Buffered', path: '/buffered.wav', data: new Uint8Array([1]) };
    const oldElement = new Audio();
    oldElement.src = 'https://example.test/streamed.wav';
    oldElement.paused = false;
    const harness = createHarness({
      calls,
      playlist: [currentTrack, nextTrack],
      currentTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'audioElement',
      audioElement: oldElement
    });
    harness.manager.setupEventHandlers();
    const oldMediaSource = setConnectedMediaSource(harness, 'oldMedia');
    const setMuted = harness.manager.setPrivatePipelineSourceMuted.bind(harness.manager);
    harness.manager.setPrivatePipelineSourceMuted = (source, muted) => {
      calls.push(['candidate.gate', muted ? 'mute' : 'unmute']);
      return setMuted(source, muted);
    };
    calls.length = 0;

    assert.equal(await harness.manager.transitionToNextTrack(nextTrack, 1, false), true);

    const pauseIndex = calls.findIndex(call => call[0] === 'audio.pause' &&
      call[1] === 'https://example.test/streamed.wav');
    const disconnectIndex = calls.findIndex(call => call[0] === 'disconnectSourceFromPipeline' &&
      call[1] === oldMediaSource.name);
    const unmuteIndex = calls.findIndex(call => call[0] === 'candidate.gate' && call[1] === 'unmute');
    const commitIndex = calls.findIndex(call => call[0] === 'state.updateState' &&
      call[2] === 'Prepared track transition committed');
    assert.ok(pauseIndex >= 0 && pauseIndex < unmuteIndex && unmuteIndex < commitIndex);
    assert.ok(disconnectIndex >= 0 && disconnectIndex < unmuteIndex);
    assert.equal(harness.manager.mediaSource, null);
    assert.equal(harness.audioPlayer.audioElement, null);
    assert.ok(harness.manager.currentBufferSource);
    assert.equal(harness.state.playbackMode, 'bufferSource');
    assert.equal(harness.state.currentTrack, nextTrack);
  });
});

test('buffer to buffer transition stops the old source before candidate unmute and publish', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const currentTrack = { name: 'Old buffer', path: '/old.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'New buffer', path: '/new.wav', data: new Uint8Array([2]) };
    const harness = createHarness({
      calls,
      playlist: [currentTrack, nextTrack],
      currentTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const oldSource = createNode(calls, 'oldBufferForBufferTransition');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    harness.manager.prepareTrackBuffer = async () => ({ duration: 6 });
    const setMuted = harness.manager.setPrivatePipelineSourceMuted.bind(harness.manager);
    harness.manager.setPrivatePipelineSourceMuted = (source, muted) => {
      calls.push(['candidate.gate', muted ? 'mute' : 'unmute']);
      return setMuted(source, muted);
    };
    calls.length = 0;

    assert.equal(await harness.manager.transitionToNextTrack(nextTrack, 1, false), true);

    const stopIndex = calls.findIndex(call => call[0] === 'node.stop' &&
      call[1] === 'oldBufferForBufferTransition');
    const disconnectIndex = calls.findIndex(call => call[0] === 'node.disconnect' &&
      call[1] === 'oldBufferForBufferTransition');
    const unmuteIndex = calls.findIndex(call => call[0] === 'candidate.gate' && call[1] === 'unmute');
    const commitIndex = calls.findIndex(call => call[0] === 'state.updateState' &&
      call[2] === 'Prepared track transition committed');
    assert.ok(stopIndex >= 0 && stopIndex < unmuteIndex && unmuteIndex < commitIndex);
    assert.ok(disconnectIndex >= 0 && disconnectIndex < unmuteIndex);
    assert.equal(harness.manager.currentBufferSource === oldSource, false);
    assert.equal(harness.state.currentTrack, nextTrack);
  });
});

test('failed private transition candidate leaves the old backend connected and current', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } },
    audioElements: [{ playReject: new Error('candidate failed') }]
  }, async ({ calls }) => {
    const currentTrack = { name: 'Buffered', path: '/buffered.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'Streamed', path: 'https://example.test/streamed.wav' };
    const harness = createHarness({
      calls,
      playlist: [currentTrack, nextTrack],
      currentTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const oldSource = createNode(calls, 'oldBuffer');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    calls.length = 0;

    assert.equal(await harness.manager.transitionToNextTrack(nextTrack, 1, false), false);

    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.state.currentTrack, currentTrack);
    assert.equal(harness.state.playbackMode, 'bufferSource');
    assert.equal(harness.state.isPlaying, true);
    assert.equal(harness.state.isTransitioning, false);
    assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === 'oldBuffer'), false);
    assert.equal(calls.some(call => call[0] === 'node.disconnect' && call[1] === 'oldBuffer'), false);
  });
});

test('a pending media start fails from error or ended without publishing its candidate', async t => {
  for (const eventType of ['error', 'ended']) {
    await t.test(eventType, async () => {
      let resolvePlay;
      const playPromise = new Promise(resolve => { resolvePlay = resolve; });
      await withAudioContextGlobals({
        electronIntegration: { audioPreferences: { useInputWithPlayer: true } },
        audioElements: [{ readyState: 1, playPromise }]
      }, async ({ calls }) => {
        const currentTrack = { name: 'Current', path: '/current.wav', data: new Uint8Array([1]) };
        const nextTrack = { name: 'Pending', path: 'https://example.test/pending.flac' };
        const harness = createHarness({
          calls,
          playlist: [currentTrack, nextTrack],
          currentTrack,
          currentTrackIndex: 0,
          isPlaying: true,
          isStopped: false,
          playbackMode: 'bufferSource'
        });
        const oldSource = createNode(calls, 'oldPendingMediaSource');
        harness.manager.currentBuffer = { duration: 8 };
        harness.manager.currentBufferSource = oldSource;

        const stages = [];
        const transitioning = harness.manager.seamlessTransition(nextTrack, 1, true, {
          onStage: stage => stages.push(stage),
          throwOnError: true
        });
        const candidate = await waitForPendingMediaStartCandidate();
        assert.ok(candidate);
        candidate.dispatch(eventType);

        await assert.rejects(transitioning, error => error?.code === 'mediaStartFailed');
        resolvePlay();
        await flushMicrotasks();

        assert.deepEqual(stages, ['mediaReady', 'activation', 'mediaStart']);
        assert.equal(harness.manager.currentBufferSource, oldSource);
        assert.equal(harness.state.currentTrack, currentTrack);
        assert.equal(harness.state.playbackMode, 'bufferSource');
        assert.equal(candidate.paused, true);
        assert.equal((candidate.listeners.get('error') || []).length, 0);
        assert.equal((candidate.listeners.get('ended') || []).length, 0);
      });
    });
  }
});

test('a media start timeout pauses its candidate and ignores a late play resolution', async () => {
  let resolvePlay;
  const playPromise = new Promise(resolve => { resolvePlay = resolve; });
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } },
    audioElements: [{ readyState: 1, playPromise }]
  }, async ({ calls, timers }) => {
    const currentTrack = { name: 'Current', path: '/current.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'Slow', path: 'https://example.test/slow.flac' };
    const harness = createHarness({
      calls,
      playlist: [currentTrack, nextTrack],
      currentTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const oldSource = createNode(calls, 'oldTimeoutMediaSource');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;

    const transitioning = harness.manager.seamlessTransition(nextTrack, 1, true, {
      throwOnError: true
    });
    const candidate = await waitForPendingMediaStartCandidate();
    const timeout = timers.at(-1);
    assert.equal(timeout.delay, 15_000);
    timeout.fn();

    await assert.rejects(transitioning, error => error?.code === 'mediaStartTimeout');
    resolvePlay();
    await flushMicrotasks();

    assert.equal(candidate.paused, true);
    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.state.currentTrack, currentTrack);
    assert.equal(harness.state.playbackMode, 'bufferSource');
  });
});

test('an aborted media start releases the candidate without publishing it', async () => {
  let resolvePlay;
  const playPromise = new Promise(resolve => { resolvePlay = resolve; });
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } },
    audioElements: [{ readyState: 1, playPromise }]
  }, async ({ calls }) => {
    const currentTrack = { name: 'Current', path: '/current.wav', data: new Uint8Array([1]) };
    const nextTrack = { name: 'Canceled', path: 'https://example.test/canceled.flac' };
    const harness = createHarness({
      calls,
      playlist: [currentTrack, nextTrack],
      currentTrack,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const oldSource = createNode(calls, 'oldAbortedMediaSource');
    harness.manager.currentBuffer = { duration: 8 };
    harness.manager.currentBufferSource = oldSource;
    const controller = new AbortController();

    const transitioning = harness.manager.seamlessTransition(nextTrack, 1, true, {
      signal: controller.signal,
      throwOnError: true
    });
    const candidate = await waitForPendingMediaStartCandidate();
    controller.abort();

    assert.equal(await transitioning, false);
    resolvePlay();
    await flushMicrotasks();

    assert.equal(candidate.paused, true);
    assert.equal(harness.manager.currentBufferSource, oldSource);
    assert.equal(harness.state.currentTrack, currentTrack);
    assert.equal(harness.state.playbackMode, 'bufferSource');
  });
});

test('a candidate error or end during activation staging prevents media start', async t => {
  for (const eventType of ['error', 'ended']) {
    await t.test(eventType, async () => {
      let releaseStage;
      let stageEntered;
      const staging = new Promise(resolve => { releaseStage = resolve; });
      const entered = new Promise(resolve => { stageEntered = resolve; });
      await withAudioContextGlobals({
        electronIntegration: { audioPreferences: { useInputWithPlayer: true } },
        audioElements: [{ readyState: 1 }]
      }, async ({ calls }) => {
        const currentTrack = { name: 'Current', path: '/current.wav', data: new Uint8Array([1]) };
        const nextTrack = { name: 'Staged', path: 'https://example.test/staged.flac' };
        const harness = createHarness({
          calls,
          playlist: [currentTrack, nextTrack],
          currentTrack,
          currentTrackIndex: 0,
          isPlaying: true,
          isStopped: false,
          playbackMode: 'bufferSource',
          audioManager: {
            isStagedAudioActivationEnabled: () => true,
            stageAudioActivation() {
              stageEntered();
              return staging;
            }
          }
        });
        const oldSource = createNode(calls, 'oldStagedMediaSource');
        harness.manager.currentBuffer = { duration: 8 };
        harness.manager.currentBufferSource = oldSource;

        const transitioning = harness.manager.seamlessTransition(nextTrack, 1, true, {
          throwOnError: true
        });
        await entered;
        const candidate = await waitForPendingMediaStartCandidate({ started: false });
        assert.equal((candidate.listeners.get('error') || []).length, 1);
        if (eventType === 'error') candidate.error = { code: 2 };
        else candidate.ended = true;
        candidate.dispatch(eventType);
        releaseStage({ generation: 1 });

        await assert.rejects(transitioning, error => error?.code === 'mediaStartFailed');
        assert.equal(calls.some(call => call[0] === 'audio.play' && call[1] === candidate.src), false);
        assert.equal(harness.manager.currentBufferSource, oldSource);
        assert.equal(harness.state.currentTrack, currentTrack);
        assert.equal(harness.state.playbackMode, 'bufferSource');
        assert.equal((candidate.listeners.get('error') || []).length, 0);
        assert.equal((candidate.listeners.get('ended') || []).length, 0);
      });
    });
  }
});

test('catalog load failure returns to the catalog candidate loop without scheduling a second skip', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [{ name: 'Bad', path: '/bad.wav' }, { name: 'Good', path: '/good.wav' }];
    const { audioPlayer, manager } = createHarness({ calls, playlist });
    audioPlayer.playbackManager.catalogSequence = {};
    manager.prepareTrackBuffer = async () => { throw new Error('decode failed'); };
    manager.prepareMediaTransitionCandidate = async () => { throw new Error('fallback failed'); };

    assert.equal(await manager.loadTrack(playlist[0], 0), false);
    assert.equal(calls.some(call => call[0] === 'playback.playNext'), false);
  });
});

test('stop invalidates pending transition loads before they can restart playback', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const { manager, state } = createHarness({
      calls,
      playlist,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      state: { isTransitioning: false, transitionType: null }
    });
    let resolveLoad;
    let isLoadStale;

    manager.prepareTrackBuffer = async (_track, isStale) => new Promise(resolve => {
      isLoadStale = isStale;
      resolveLoad = resolve;
    });
    manager.loadMetadata = track => calls.push(['stopRaceLoadMetadata', track.name]);
    manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['stopRacePrepareNext']);
    manager.play = async () => {
      calls.push(['stopRacePlay']);
      return true;
    };

    const transitionPromise = manager.transitionToNextTrack(playlist[1], 1);
    await flushMicrotasks();
    assert.equal(state.isTransitioning, true);

    await manager.stop();
    assert.equal(isLoadStale(), true);
    assert.equal(manager.activeLoadRequest, null);
    assert.equal(manager.activeTransitionRequest, null);
    assert.equal(state.isTransitioning, false);
    assert.equal(state.transitionType, null);

    resolveLoad({ duration: 12 });
    assert.equal(await transitionPromise, false);
    assert.equal(calls.some(call => call[0] === 'stopRacePlay'), false);
    assert.equal(calls.some(call => call[0] === 'stopRaceLoadMetadata'), false);
    assert.equal(state.isStopped, true);
    assert.equal(state.isPlaying, false);
  });
});

test('pause invalidates pending transition loads before they can restart playback', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const { audioContext, manager, state } = createHarness({
      calls,
      playlist,
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'bufferSource',
      state: {
        currentTrack: playlist[0],
        isTransitioning: false,
        transitionType: null
      }
    });
    let resolveLoad;
    let isLoadStale;

    manager.currentBuffer = { duration: 20 };
    manager.currentBufferSource = createNode(calls, 'pauseTransitionSource');
    manager.bufferStartTime = 10;
    manager.bufferDuration = 20;
    audioContext.currentTime = 15;
    manager.prepareTrackBuffer = async (_track, isStale) => new Promise(resolve => {
      isLoadStale = isStale;
      resolveLoad = resolve;
    });
    manager.loadMetadata = track => calls.push(['pauseRaceLoadMetadata', track.name]);
    manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['pauseRacePrepareNext']);
    manager.play = async () => {
      calls.push(['pauseRacePlay']);
      return true;
    };

    const transitionPromise = manager.transitionToNextTrack(playlist[1], 1);
    await flushMicrotasks();
    assert.equal(state.isTransitioning, true);
    assert.equal(typeof isLoadStale, 'function');

    await manager.pause();
    assert.equal(isLoadStale(), true);
    assert.equal(manager.activeLoadRequest, null);
    assert.equal(manager.activeTransitionRequest, null);
    assert.equal(state.isTransitioning, false);
    assert.equal(state.transitionType, null);
    assert.equal(state.isPaused, true);
    assert.equal(state.isStopped, false);
    assert.equal(state.isPlaying, false);
    assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === 'pauseTransitionSource'), true);

    resolveLoad({ duration: 12 });
    assert.equal(await transitionPromise, false);
    assert.equal(calls.some(call => call[0] === 'pauseRacePlay'), false);
    assert.equal(calls.some(call => call[0] === 'pauseRaceLoadMetadata'), false);
    assert.equal(calls.some(call => call[0] === 'node.start'), false);
    assert.equal(state.isPaused, true);
    assert.equal(state.isPlaying, false);
    assert.equal(state.isStopped, false);
  });
});

test('buffer source stop paths clear monitoring intervals', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const { manager } = createHarness({ calls, playbackMode: 'bufferSource' });

    manager.currentBufferSource = createNode(calls, 'stopSource');
    manager.bufferMonitoringInterval = 3;
    await manager.stopBufferSource();
    assert.equal(manager.bufferMonitoringInterval, null);
    assert.equal(calls.some(call => call[0] === 'clearInterval' && call[1] === 3), true);
    assert.equal(calls.some(call => call[0] === 'disconnectSourceFromPipeline' &&
      call[1] === 'stopSource'), true);

    manager.currentBufferSource = createNode(calls, 'stopCurrentSource');
    manager.bufferMonitoringInterval = 4;
    await manager.stopCurrentPlayback();
    assert.equal(manager.bufferMonitoringInterval, null);
    assert.equal(calls.some(call => call[0] === 'clearInterval' && call[1] === 4), true);
  });
});

test('seeking while stopped pauses at the target position for the next play', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const bufferHarness = createHarness({
      calls,
      playbackMode: 'bufferSource',
      isStopped: true
    });
    bufferHarness.manager.currentBuffer = { duration: 10 };

    await bufferHarness.manager.seekBufferSource(4);
    assert.equal(bufferHarness.state.currentTrackPosition, 4);
    assert.equal(bufferHarness.state.isPaused, true);
    assert.equal(bufferHarness.state.isStopped, false);

    calls.length = 0;
    await bufferHarness.manager.playBufferSource();
    assert.equal(calls.some(call => call[0] === 'node.start' && call[3] === 4), true);

    const audioElement = new Audio();
    const elementHarness = createHarness({
      calls,
      playbackMode: 'audioElement',
      audioElement,
      isStopped: true
    });
    await elementHarness.manager.seekAudioElement(6);
    assert.equal(elementHarness.state.currentTrackPosition, 6);
    assert.equal(elementHarness.state.isPaused, true);
    assert.equal(elementHarness.state.isStopped, false);
  });
});

test('catalog track providers can supply authorized playback bytes without a filesystem path', async () => {
  await withAudioContextGlobals({}, async () => {
    const { manager } = createHarness();
    const data = await manager.loadTrackData({
      name: 'Catalog Track',
      libraryTrackId: 'track-1',
      provider: async () => ({ data: new Uint8Array([4, 5, 6]) })
    });
    assert.deepEqual([...new Uint8Array(data)], [4, 5, 6]);
  });
});

test('catalog CUE selection completes media loading before non-forced playback', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const harness = createHarness({ calls, playlist: [] });
    const playbackManager = new PlaybackManager(harness.audioPlayer);
    harness.audioPlayer.contextManager = harness.manager;
    harness.audioPlayer.playbackManager = playbackManager;
    const albumFile = new FakeFile('catalog-album.wav');
    let sourceResolved = false;

    const result = await playbackManager.loadCatalogSequence({
      sequenceId: 'catalog-cue-selection',
      itemCount: 1,
      async readPage() {
        return {
          rows: [{
            trackUid: 'catalog-cue-track',
            title: 'Catalog CUE Track'
          }]
        };
      },
      async resolveSource() {
        sourceResolved = true;
        return {
          file: albumFile,
          physicalSourceKey: 'catalog-album',
          startFrame: 0,
          endFrame: 750,
          durationSec: 10
        };
      }
    }, {
      currentOrdinal: 0,
      autoPlay: true,
      userInitiated: false
    });

    assert.equal(sourceResolved, true);
    assert.equal(result.accepted, true);
    assert.equal(harness.state.currentTrack.libraryTrackId, 'catalog-cue-track');
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.state.isTransitioning, false);
    assert.equal(harness.state.transitionType, null);
    assert.equal(harness.state.isPlaying, true);
    assert.equal(harness.audioPlayer.audioElement.paused, false);
    assert.equal(calls.some(call => call[0] === 'audio.play'), true);
    playbackManager.dispose();
  });
});

test('Electron catalog paths larger than 256 MiB stream without renderer byte IPC or object URLs', async () => {
  const byteReads = [];
  const catalogFileSize = (256 * 1024 * 1024) + 1;
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      library: {
        async readFileBytes(request) {
          byteReads.push(['library.readFileBytes', request]);
          const error = new Error('ERR_LIBRARY_READ_LIMIT: renderer byte IPC must not receive catalog files');
          error.code = 'ERR_LIBRARY_READ_LIMIT';
          throw error;
        }
      },
      async readFile(path) {
        byteReads.push(['readFile', path]);
        throw new Error('must not use legacy base64 reads');
      }
    }
  }, async ({ calls, objectUrls }) => {
    const { audioPlayer, manager, state } = createHarness({ calls });
    const track = {
      name: 'Large catalog track',
      path: 'D:\\Music\\large.flac',
      libraryTrackId: 'track-large',
      sourceKind: 'electron-file',
      fileSize: catalogFileSize
    };

    assert.equal(await manager.loadTrack(track, 0), true);
    assert.equal(audioPlayer.audioElement.src, 'file:///D:/Music/large.flac');
    assert.equal(state.playbackMode, 'audioElement');
    assert.ok(track.fileSize > 256 * 1024 * 1024);
    assert.deepEqual(byteReads, []);
    assert.deepEqual(objectUrls, []);

    assert.equal(await manager.seamlessTransition(track, 0), true);
    assert.equal(state.isPlaying, true);
    assert.equal(calls.some(call => call[0] === 'audio.play'), true);

    await manager.prepareNextTrackBufferForTrack(track, 0);
    assert.equal(manager.nextBuffer, null);
    await assert.rejects(
      manager.prepareTrackBuffer(track),
      error => error?.code === 'playbackSourceMustStream'
    );
    assert.equal((await manager.prepareTrackBuffer({
      name: 'Capability-based catalog source',
      sourceKind: 'electron-file',
      data: new Uint8Array([1, 2, 3])
    })).duration, 20);
    assert.deepEqual(byteReads, []);
  });
});

test('audio graph rebuild refreshes an Electron catalog occurrence without renderer byte reads', async () => {
  const byteReads = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      library: {
        async readFileBytes(request) {
          byteReads.push(['library.readFileBytes', request]);
          throw new Error('catalog graph rebuild must not read file bytes');
        }
      },
      async readFile(filePath) {
        byteReads.push(['readFile', filePath]);
        throw new Error('catalog graph rebuild must not use legacy file reads');
      }
    }
  }, async ({ calls, objectUrls }) => {
    const oldTrack = {
      name: 'Old grant',
      path: 'D:\\Music\\Old.flac',
      libraryTrackId: 'track-rebind',
      sourceKind: 'electron-file'
    };
    const refreshedTrack = {
      ...oldTrack,
      name: 'Refreshed grant',
      path: 'D:\\Music\\A # 100% 日本語.flac'
    };
    const harness = createHarness({
      calls,
      playlist: [oldTrack],
      currentTrackIndex: 0,
      state: {
        currentTrack: oldTrack,
        playbackMode: 'audioElement',
        currentTrackPosition: 7,
        isPlaying: false,
        isPaused: true,
        isStopped: false
      }
    });
    const revalidations = [];
    harness.audioPlayer.playbackManager.prepareCatalogTrackForGraphRebuild = async track => {
      revalidations.push(track);
      return { handled: false, track: refreshedTrack };
    };
    harness.manager.prepareTrackBuffer = async () => {
      throw new Error('direct Electron catalog sources must not be decoded after a graph rebuild');
    };

    await harness.manager.handleAudioGraphRebuilt();

    assert.deepEqual(revalidations, [oldTrack]);
    assert.equal(
      harness.audioPlayer.audioElement.src,
      'file:///D:/Music/A%20%23%20100%25%20%E6%97%A5%E6%9C%AC%E8%AA%9E.flac'
    );
    assert.equal(harness.state.currentTrack, refreshedTrack);
    assert.equal(harness.state.currentTrackPosition, 7);
    assert.equal(harness.state.isPaused, true);
    assert.deepEqual(byteReads, []);
    assert.deepEqual(objectUrls, []);
  });
});

test('repeat OFF resets to a direct Electron first track without decoding or byte IPC', async () => {
  const byteReads = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      library: {
        async readFileBytes(request) {
          byteReads.push(request);
          throw new Error('repeat reset must not read direct catalog bytes');
        }
      }
    }
  }, async ({ calls }) => {
    const firstTrack = {
      name: 'First',
      path: 'D:\\Music\\First.flac',
      libraryTrackId: 'track-first',
      sourceKind: 'electron-file'
    };
    const lastTrack = {
      name: 'Last',
      path: 'D:\\Music\\Last.flac',
      libraryTrackId: 'track-last',
      sourceKind: 'electron-file'
    };
    const harness = createHarness({
      calls,
      playlist: [firstTrack, lastTrack],
      currentTrackIndex: 1,
      repeatMode: 'OFF',
      state: { currentTrack: lastTrack, isStopped: false }
    });
    const { playbackManager, entries } = installMaterializedPlaybackManager(
      harness,
      [firstTrack, lastTrack]
    );
    let prepareCalls = 0;
    harness.manager.prepareTrackBuffer = async () => {
      prepareCalls += 1;
      throw new Error('direct Electron catalog reset must not decode');
    };
    harness.manager.loadMetadata = () => {};

    harness.manager.handleTrackEnded();
    await flushMicrotasks();

    assert.equal(harness.state.currentTrack, entries[0]);
    assert.equal(harness.state.currentTrackIndex, 0);
    assert.equal(harness.state.isStopped, true);
    assert.equal(prepareCalls, 0);
    assert.deepEqual(byteReads, []);
    playbackManager.dispose();
  });
});

test('Electron direct file loading uses the generic bounded byte reader', async () => {
  const apiCalls = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes(path) {
        apiCalls.push(['readFileBytes', path]);
        return Buffer.from('bytes');
      }
    }
  }, async () => {
    const { manager } = createHarness();
    const data = await manager.loadTrackData({ name: 'Local', path: 'C:\\outside.wav' });
    assert.deepEqual(Array.from(new Uint8Array(data)), Array.from(Buffer.from('bytes')));
  });

  assert.deepEqual(apiCalls, [['readFileBytes', 'C:\\outside.wav']]);
});

test('non-catalog Electron file loading preserves byte-read limits', async () => {
  const apiCalls = [];
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes(path) {
        apiCalls.push(['readFileBytes', path]);
        throw new Error(
          'Error invoking remote method read-file-bytes: ERR_LIBRARY_READ_LIMIT: ' +
          'File exceeds maximum read size of 268435456 bytes'
        );
      }
    }
  }, async () => {
    const { manager } = createHarness();
    await assert.rejects(
      () => manager.loadTrackData({ name: 'Large', path: 'C:\\large.wav' }),
      error => /ERR_LIBRARY_READ_LIMIT/.test(error.message) &&
        /maximum read size/.test(error.message)
    );
  });

  assert.deepEqual(apiCalls, [
    ['readFileBytes', 'C:\\large.wav']
  ]);
});

test('automatic buffer handoff schedules one transparent source at the current end time', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls, intervals }) => {
    const tracks = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const { entries } = installMaterializedPlaybackManager(harness, tracks);
    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    harness.manager.currentInstanceId = 1;
    harness.manager.playbackInstanceId = 1;
    const currentSource = harness.manager.createBufferSource({ duration: 5 }, 1);
    harness.manager.currentBufferSource = currentSource;
    harness.manager.currentBuffer = { duration: 5 };
    harness.manager.bufferStartTime = 10;
    harness.manager.bufferDuration = 5;
    harness.audioContext.currentTime = 12;
    calls.length = 0;

    await harness.manager.prepareNextTrackBufferWithRepeatMode();

    const scheduled = harness.manager.scheduledBufferTransition;
    assert.ok(scheduled);
    assert.deepEqual(
      calls.filter(call => call[0] === 'node.start'),
      [['node.start', scheduled.source.name, 15]]
    );
    assert.equal(calls.filter(call => call[0] === 'audioContext.createGain').length, 2,
      'only the player volume and its stereo floor, without a private gate');
    assert.equal(harness.manager.privatePipelineSourceGates.has(scheduled.source), false);
    assert.equal(harness.manager.playerVolumeGains.get(scheduled.source).gain.value, 1);
    assert.equal(harness.audioManager.sourceNode.name, 'originalSource');
    assert.equal(harness.state.isTransitioning, false);

    const currentEnded = currentSource.onended;
    harness.manager.setupBufferMonitoring();
    harness.audioContext.currentTime = 15;
    window.electronIntegration.audioPreferences.useInputWithPlayer = false;
    const boundaryCallIndex = calls.length;
    [...intervals.values()][0]();
    currentEnded();

    assert.equal(harness.state.currentTrackIndex, 1);
    assert.equal(harness.state.currentTrack, scheduled.track);
    assert.equal(harness.manager.currentBufferSource, scheduled.source);
    assert.equal(harness.manager.bufferStartTime, 15);
    assert.equal(
      calls.filter(call => call[0] === 'state.updateState' &&
        call[2] === 'PlaybackManager planned automatic move').length,
      1
    );
    assert.equal(harness.state.currentTrackPosition, 0);
    assert.equal(
      calls.slice(boundaryCallIndex).some(call => call[2] === 'Buffer monitoring position update'),
      false
    );
    const scheduledOutput = harness.manager.getPipelineSourceNode(scheduled.source);
    assert.equal(harness.audioManager.sourceNode, scheduledOutput);
    assert.equal(harness.audioManager.ioManager.sourceNode, scheduledOutput);
    assert.equal(calls.slice(boundaryCallIndex).some(call => call[0] === 'audioContext.createGain'), false);
  });
});

test('injected rolling records stay on partial transports without full decode', async () => {
  let fullBufferCalls = 0;
  let liveDecodeCalls = 0;
  await withAudioContextGlobals({
    Worker: class {},
    AudioDecoder: class {}
  }, async ({ calls }) => {
    const tracks = ['wav', 'flac'].map(format => ({
      name: `injected.${format}`,
      file: new Blob([new Uint8Array([format === 'wav' ? 1 : 2])], {
        type: format === 'wav' ? 'audio/wav' : 'audio/flac'
      }),
      durationSec: 200,
      sampleRate: 48000,
      channelCount: 2
    }));
    const harness = createHarness({ calls, playlist: tracks });
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    harness.manager.rollingEnabledMatrix = ['wav', 'flac'].map(format => ({
      host: 'unknown',
      format,
      sampleRate: 48000,
      channelCount: 2,
      lifecycle: 'foreground',
      containerMimeType: format === 'wav' ? 'audio/wav' : 'audio/flac',
      codec: format === 'wav' ? 'pcm-s16' : 'flac',
      decoderConfigCodec: format === 'wav' ? 'pcm-s16' : 'flac',
      profileId: DEFAULT_ROLLING_PCM_PROFILE_ID,
      enabled: true
    }));
    harness.audioContext.decodeAudioData = () => { liveDecodeCalls++; };
    harness.manager.prepareTrackBuffer = async () => {
      fullBufferCalls++;
      return { duration: 1, length: 48000, numberOfChannels: 2, sampleRate: 48000 };
    };
    const preparedFormats = [];
    harness.manager.createRollingPcmTransport = () => ({
      sourceNode: createNode(calls, 'short-rolling-bus'),
      prepared: true,
      failed: false,
      disposed: false,
      async prepare(source) {
        const format = source.format;
        preparedFormats.push(format);
        return {
          durationSec: 200,
          sourceSampleRate: 48000,
          outputSampleRate: 48000,
          sampleRate: 48000,
          channelCount: 2,
          totalFrames: 9_600_000,
          containerMimeType: format === 'wav' ? 'audio/wav' : 'audio/flac',
          codec: format === 'wav' ? 'pcm-s16' : 'flac',
          decoderConfigCodec: format === 'wav' ? 'pcm-s16' : 'flac',
          decoderConfigVerified: true
        };
      },
      async dispose() {}
    });

    const prepared = [];
    for (let index = 0; index < tracks.length; index += 1) {
      prepared.push(await harness.manager.prepareTrackTransitionRequest(
        tracks[index], index, () => false, null, null
      ));
    }

    assert.deepEqual(prepared.map(item => ({
      committedMode: item.decisionRecord.committedMode,
      decisionMode: item.decisionRecord.decision.mode
    })), [
      { committedMode: 'rolling', decisionMode: 'rolling' },
      { committedMode: 'rolling', decisionMode: 'rolling' }
    ]);
    assert.deepEqual(preparedFormats, ['wav', 'flac']);
    assert.deepEqual({ fullBufferCalls, liveDecodeCalls }, {
      fullBufferCalls: 0,
      liveDecodeCalls: 0
    });
  });
});

test('catalog WAV pair prepares cross-rate rolling handoff without full decode', async () => {
  const paths = [
    'C:\\SyntheticCatalog\\catalog-one.wav',
    'C:\\SyntheticCatalog\\catalog-two.wav'
  ];
  const sourceBytes = [
    createPcmWaveBytes({ sampleRate: 44100, frameCount: 441 }),
    createPcmWaveBytes({ sampleRate: 44100, frameCount: 882 })
  ];
  const pathReads = [];
  const transferredSources = [];
  let liveDecodeCalls = 0;
  let fullBufferCalls = 0;
  let offlineDecodeCalls = 0;
  const activations = [];
  await withAudioContextGlobals({
    Worker: class {},
    AudioDecoder: class {},
    navigator: {
      userAgent: 'Mozilla/5.0 Chrome/152.0.0.0 Electron/44.0.0'
    },
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes(filePath, expectedByteLength) {
        const index = paths.indexOf(filePath);
        assert.notEqual(index, -1);
        assert.equal(expectedByteLength, sourceBytes[index].byteLength);
        pathReads.push([filePath, expectedByteLength]);
        const source = sourceBytes[index].buffer.slice(0);
        transferredSources[index] = source;
        return source;
      }
    },
    OfflineAudioContext: class {
      decodeAudioData() { offlineDecodeCalls++; }
    }
  }, async ({ calls }) => {
    const tracks = paths.map((path, index) => ({
      name: `Catalog display ${index + 1}`,
      title: `Catalog title ${index + 1}`,
      fileName: `catalog-${index + 1}.wav`,
      sourceFileName: `catalog-${index + 1}.wav`,
      path,
      sourceKind: 'electron-file',
      byteLength: sourceBytes[index].byteLength
    }));
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'rollingPcm'
    });
    harness.audioContext.sampleRate = 96000;
    harness.audioContext.currentTime = 10;
    const { entries } = installMaterializedPlaybackManager(harness, tracks);
    entries.forEach((entry, index) => Object.assign(entry, {
      title: tracks[index].title,
      fileName: tracks[index].fileName,
      sourceFileName: tracks[index].sourceFileName
    }));
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    harness.manager.rollingEnabledMatrix = NATIVE_FRAGMENT_CANDIDATE_MATRIX;
    harness.manager.loadMetadata = () => {};
    harness.audioContext.decodeAudioData = () => { liveDecodeCalls++; };
    harness.manager.prepareTrackBuffer = async () => {
      fullBufferCalls++;
      return { duration: 1, length: 96000, numberOfChannels: 2, sampleRate: 96000 };
    };
    let transportIndex = 0;
    const transports = [];
    harness.manager.createRollingPcmTransport = (
      _reservationRole,
      _preparationOwner,
      sourceReacquirer
    ) => {
      const index = transportIndex++;
      const sourceFrames = index === 0 ? 441 : 882;
      const totalFrames = index === 0 ? 960 : 1920;
      const transport = {
        sourceNode: createNode(calls, `catalog-rolling-${index}`),
        prepared: true,
        failed: false,
        disposed: false,
        playing: false,
        positionFrame: 0,
        metadata: null,
        async prepare(source, options) {
          assert.equal(source.mediaSource, paths[index]);
          assert.equal(options.sourceOverride, undefined);
          const reacquired = await sourceReacquirer(source);
          assert.equal(reacquired, transferredSources[index]);
          assert.equal(options.outputSampleRate, 96000);
          assert.equal(
            options.decoderProfile,
            PCM16_STEREO_44100_TO_96000_PROFILE.codec
          );
          assert.equal(
            options.resamplerProfile,
            PCM16_STEREO_44100_TO_96000_PROFILE.id
          );
          this.metadata = {
            durationSec: totalFrames / 96000,
            sourceSampleRate: 44100,
            outputSampleRate: 96000,
            sampleRate: 96000,
            sourceTotalFrames: sourceFrames,
            sourceByteLength: sourceBytes[index].byteLength,
            dataOffset: 44,
            dataByteLength: sourceFrames * 4,
            bitsPerSample: 16,
            blockAlign: 4,
            totalFrames,
            channelCount: 2,
            containerMimeType: 'audio/wav',
            codec: 'pcm-s16',
            decoderConfigCodec: 'pcm-s16',
            decoderConfigVerified: true,
            decoderProfile: PCM16_STEREO_44100_TO_96000_PROFILE.codec,
            resamplerProfile: PCM16_STEREO_44100_TO_96000_PROFILE.id
          };
          return this.metadata;
        },
        canPromoteReservation() { return true; },
        promoteReservation() { return true; },
        activate({ when, frame }) {
          this.playing = true;
          this.anchorContextTime = when;
          this.anchorFrame = frame;
          activations.push({ index, when, frame });
          return true;
        },
        async dispose() { this.disposed = true; }
      };
      transports.push(transport);
      return transport;
    };

    const currentPrepared = await harness.manager.prepareTrackTransitionRequest(
      entries[0],
      0,
      () => false,
      null,
      null
    );
    assert.equal(currentPrepared.decisionRecord.committedMode, 'rolling');
    assert.equal(currentPrepared.decisionRecord.decision.mode, 'rolling');
    assert.equal(currentPrepared.decisionRecord.sourceSnapshot.bytes, null);
    harness.manager.currentPlaybackDecision = currentPrepared.decisionRecord;
    harness.manager.rollingTransport = transports[0];
    transports[0].playing = true;
    transports[0].anchorContextTime = 10;
    transports[0].anchorFrame = 0;
    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'rollingPcm'
    });

    const boundaryFrames = captureStreamBoundaries(harness);
    await harness.manager.prepareNextTrackBufferWithRepeatMode();

    const scheduled = harness.manager.scheduledRollingTransition;
    assert.ok(scheduled);
    assert.equal(scheduled.prepared.decisionRecord.committedMode, 'rolling');
    assert.equal(scheduled.prepared.decisionRecord.sourceSnapshot.bytes, null);
    assert.equal(transports.length, 2);
    const expectedBoundary = 10 + (960 / 96000);
    assert.equal(scheduled.boundaryTime, expectedBoundary);
    assert.deepEqual(activations, [{ index: 1, when: expectedBoundary, frame: 0 }]);
    assert.deepEqual({
      pathReads,
      fullBufferCalls,
      liveDecodeCalls,
      offlineDecodeCalls,
      audioElements: FakeAudioElement.instances.length
    }, {
      pathReads: paths.map((path, index) => [path, sourceBytes[index].byteLength]),
      fullBufferCalls: 0,
      liveDecodeCalls: 0,
      offlineDecodeCalls: 0,
      audioElements: 0
    });

    assert.deepEqual(boundaryFrames, [Math.round(expectedBoundary * 96000)]);

    assert.equal(harness.manager.commitScheduledRollingTransition(transports[0]), true);

    assert.deepEqual(boundaryFrames, [Math.round(expectedBoundary * 96000)],
      'the committed reservation is not cancelled');
    assert.equal(harness.state.currentTrackIndex, 1);
    assert.equal(harness.manager.rollingTransport, transports[1]);
    assert.equal(
      calls.filter(call => call[0] === 'state.updateState' &&
        call[2] === 'PlaybackManager planned automatic move').length,
      1
    );
  });
});

test('a WAV outside the fragment profile stays playable without a preparation warning', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const { manager } = createHarness();
    const track = { name: 'export.wav', path: '/export.wav', byteLength: 4096 };
    const descriptor = manager.createPlaybackSourceDescriptor(track);
    const record = manager.createPlaybackDecisionRecord(track, descriptor);
    assert.equal(record.committedMode, 'media');
    for (const code of ['wav-partial-decode-ineligible', 'worker-crashed']) {
      const error = Object.assign(new Error(code), { code });
      let disposed = false;
      manager.createRollingPcmTransport = () => ({
        prepare: async () => { throw error; },
        dispose: () => { disposed = true; }
      });
      const result = await manager.prepareRollingPlaybackDecisionRecord(record);
      assert.equal(disposed, true);
      assert.equal(result.committedMode, 'media');
      const warned = calls.some(([type, , reason]) => type === 'console.warn' && reason === error);
      assert.equal(warned, code === 'worker-crashed');
      if (code === 'wav-partial-decode-ineligible') {
        assert.equal(result.decision.rollingCandidate, false);
        assert.equal(result.decision.rollingRejection, code);
      }
    }
  });
});

test('native rolling candidate is discarded when lifecycle changes before READY commit', async () => {
  const visibility = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  const bytes = createPcmWaveBytes({ sampleRate: 44100, frameCount: 441 });
  let pathReads = 0;
  let disposeCalls = 0;
  await withAudioContextGlobals({
    document: visibility,
    Worker: class {},
    AudioDecoder: class {},
    navigator: { userAgent: 'Mozilla/5.0 Chrome/152.0.0.0 Electron/44.0.0' },
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes() {
        pathReads += 1;
        return bytes.buffer.slice(0);
      }
    }
  }, async () => {
    const track = {
      name: 'Lifecycle display',
      fileName: 'lifecycle.wav',
      sourceFileName: 'lifecycle.wav',
      path: 'C:\\SyntheticCatalog\\lifecycle.wav',
      sourceKind: 'electron-file',
      byteLength: bytes.byteLength
    };
    const harness = createHarness({ playlist: [track] });
    harness.audioContext.sampleRate = 96000;
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    harness.manager.rollingEnabledMatrix = NATIVE_FRAGMENT_CANDIDATE_MATRIX;
    harness.manager.createRollingPcmTransport = (_role, _owner, sourceReacquirer) => ({
      prepared: true,
      failed: false,
      disposed: false,
      async prepare(snapshot) {
        await sourceReacquirer(snapshot);
        visibility.visibilityState = 'hidden';
        return {
          durationSec: 960 / 96000,
          sourceSampleRate: 44100,
          outputSampleRate: 96000,
          sampleRate: 96000,
          channelCount: 2,
          sourceTotalFrames: 441,
          sourceByteLength: bytes.byteLength,
          dataOffset: 44,
          dataByteLength: 441 * 4,
          bitsPerSample: 16,
          blockAlign: 4,
          totalFrames: 960,
          containerMimeType: 'audio/wav',
          codec: 'pcm-s16',
          decoderConfigCodec: 'pcm-s16',
          decoderConfigVerified: true,
          decoderProfile: PCM16_STEREO_44100_TO_96000_PROFILE.codec,
          resamplerProfile: PCM16_STEREO_44100_TO_96000_PROFILE.id
        };
      },
      async dispose() { this.disposed = true; disposeCalls += 1; }
    });
    const playable = track;
    const descriptor = harness.manager.createPlaybackSourceDescriptor(playable);
    const record = harness.manager.createPlaybackDecisionRecord(playable, descriptor);
    const prepared = await harness.manager.prepareRollingPlaybackDecisionRecord(record);

    assert.equal(prepared.committedMode, 'media');
    assert.equal(prepared.decision.reason, 'rolling-capability-changed');
    assert.equal(pathReads, 1);
    assert.equal(disposeCalls, 1);
  });
});

test('native rolling preflight rejects CUE, hidden, and suspended sources before path read', async () => {
  const visibility = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  const bytes = createPcmWaveBytes({ sampleRate: 44100, frameCount: 441 });
  let pathReads = 0;
  let workerAttempts = 0;
  let fullDecodeCalls = 0;
  await withAudioContextGlobals({
    document: visibility,
    Worker: class {},
    navigator: { userAgent: 'Mozilla/5.0 Chrome/152.0.0.0 Electron/44.0.0' },
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes() {
        pathReads += 1;
        return bytes.buffer.slice(0);
      }
    }
  }, async () => {
    const createTrack = suffix => ({
      name: `${suffix} display`,
      fileName: `${suffix}.wav`,
      sourceFileName: `${suffix}.wav`,
      path: `C:\\SyntheticCatalog\\${suffix}.wav`,
      sourceKind: 'electron-file',
      byteLength: bytes.byteLength
    });
    const tracks = [
      { ...createTrack('cue'), startFrame: 100, endFrame: 300 },
      createTrack('hidden'),
      createTrack('suspended')
    ];
    for (const [index, track] of tracks.entries()) {
      visibility.visibilityState = index === 1 ? 'hidden' : 'visible';
      const harness = createHarness({ playlist: [track] });
      harness.audioContext.sampleRate = 96000;
      harness.audioContext.state = index === 2 ? 'suspended' : 'running';
      harness.audioContext.decodeAudioData = () => { fullDecodeCalls += 1; };
      harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
      harness.manager.rollingEnabledMatrix = NATIVE_FRAGMENT_CANDIDATE_MATRIX;
      harness.manager.createRollingPcmTransport = () => {
        workerAttempts += 1;
        throw new Error('ineligible source must not create a transport');
      };
      const descriptor = harness.manager.createPlaybackSourceDescriptor(track);
      const record = await harness.manager.preparePlaybackDecisionRecord(track, descriptor);
      assert.equal(record.committedMode, 'media');
      if (index === 0) {
        assert.equal(record.sourceSnapshot.hasPlaybackRegion, true);
        assert.equal(record.playableTrack.startFrame, 100);
        assert.equal(record.playableTrack.endFrame, 300);
      }
    }
    assert.deepEqual({ pathReads, workerAttempts, fullDecodeCalls }, {
      pathReads: 0,
      workerAttempts: 0,
      fullDecodeCalls: 0
    });
  });
});

test('Gapless OFF during delayed native READY disposes the candidate without rolling commit', async () => {
  const bytes = createPcmWaveBytes({ sampleRate: 44100, frameCount: 441 });
  let pathReads = 0;
  let disposeCalls = 0;
  let resolveReady;
  await withAudioContextGlobals({
    Worker: class {},
    navigator: { userAgent: 'Mozilla/5.0 Chrome/152.0.0.0 Electron/44.0.0' },
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes() {
        pathReads += 1;
        return bytes.buffer.slice(0);
      }
    }
  }, async () => {
    const track = {
      name: 'Gapless race display',
      fileName: 'gapless-race.wav',
      sourceFileName: 'gapless-race.wav',
      path: 'C:\\SyntheticCatalog\\gapless-race.wav',
      sourceKind: 'electron-file',
      byteLength: bytes.byteLength
    };
    const harness = createHarness({ playlist: [track] });
    harness.audioContext.sampleRate = 96000;
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    harness.manager.rollingEnabledMatrix = NATIVE_FRAGMENT_CANDIDATE_MATRIX;
    harness.manager.createRollingPcmTransport = (_role, _owner, sourceReacquirer) => ({
      prepared: true,
      failed: false,
      disposed: false,
      async prepare(snapshot) {
        await sourceReacquirer(snapshot);
        await new Promise(resolve => { resolveReady = resolve; });
        return {
          durationSec: 960 / 96000,
          sourceSampleRate: 44100,
          outputSampleRate: 96000,
          sampleRate: 96000,
          channelCount: 2,
          sourceTotalFrames: 441,
          sourceByteLength: bytes.byteLength,
          dataOffset: 44,
          dataByteLength: 441 * 4,
          bitsPerSample: 16,
          blockAlign: 4,
          totalFrames: 960,
          containerMimeType: 'audio/wav',
          codec: 'pcm-s16',
          decoderConfigCodec: 'pcm-s16',
          decoderConfigVerified: true,
          decoderProfile: PCM16_STEREO_44100_TO_96000_PROFILE.codec,
          resamplerProfile: PCM16_STEREO_44100_TO_96000_PROFILE.id
        };
      },
      async dispose() { this.disposed = true; disposeCalls += 1; }
    });
    const descriptor = harness.manager.createPlaybackSourceDescriptor(track);
    const record = harness.manager.createPlaybackDecisionRecord(track, descriptor);
    const pending = harness.manager.prepareRollingPlaybackDecisionRecord(record);
    await flushMicrotasks();
    assert.equal(typeof resolveReady, 'function');
    harness.audioPlayer.gaplessPlayback = false;
    resolveReady();
    const prepared = await pending;

    assert.equal(prepared.committedMode, 'media');
    assert.equal(prepared.decision.reason, 'gapless-disabled-media');
    assert.equal(prepared.rollingTransport, null);
    assert.equal(pathReads, 1);
    assert.equal(disposeCalls, 1);
  });
});

test('resource-safe WAV admission rejects ambiguous byte readers without decoding', async () => {
  const wavBytes = createPcmWaveBytes({ frameCount: 480 });
  let boundedElectronReads = 0;
  let decodeCalls = 0;
  await withAudioContextGlobals({
    electronIntegration: { isElectron: true },
    electronAPI: {
      async readFileBytes() {
        boundedElectronReads += 1;
        return wavBytes.buffer;
      }
    },
    OfflineAudioContext: class {
      decodeAudioData(_arrayBuffer, resolve) {
        decodeCalls += 1;
        resolve({
          duration: 0.01,
          length: 480,
          numberOfChannels: 2,
          sampleRate: 48000
        });
      }
    }
  }, async () => {
    const harness = createHarness();
    harness.manager.rollingPolicyMode = RollingPolicyMode.RESOURCE_SAFE_LEGACY;
    harness.audioContext.decodeAudioData = () => {
      throw new Error('ambiguous WAV must not decode on the live context');
    };
    const file = new Blob([wavBytes], { type: 'audio/wav' });
    Object.defineProperty(file, 'name', { value: 'ambiguous-file.wav' });
    let fileCustomReads = 0;
    const fileTrack = {
      name: 'ambiguous-file.wav',
      file,
      bytes: wavBytes.buffer,
      async readBytes() {
        fileCustomReads += 1;
        return wavBytes.buffer;
      }
    };
    let electronCustomReads = 0;
    const electronTrack = {
      name: 'ambiguous-electron.wav',
      path: 'C:\\SyntheticCatalog\\ambiguous-electron.wav',
      sourceKind: 'electron-file',
      byteLength: wavBytes.byteLength,
      async readBytes() {
        electronCustomReads += 1;
        return wavBytes.buffer;
      }
    };

    const filePrepared = await harness.manager.prepareTrackTransitionRequest(
      fileTrack,
      0,
      () => false,
      null,
      null
    );
    const electronPrepared = await harness.manager.prepareTrackTransitionRequest(
      electronTrack,
      1,
      () => false,
      null,
      null
    );

    assert.deepEqual({
      fileMode: filePrepared.decisionRecord.committedMode,
      electronMode: electronPrepared.decisionRecord.committedMode,
      fileCustomReads,
      electronCustomReads,
      boundedElectronReads,
      decodeCalls
    }, {
      fileMode: 'media',
      electronMode: 'media',
      fileCustomReads: 0,
      electronCustomReads: 0,
      boundedElectronReads: 0,
      decodeCalls: 0
    });
  });
});

test('only structured exceptional partial-decode rejection permits one bounded full decode', async () => {
  await withAudioContextGlobals({ Worker: class {}, AudioDecoder: class {} }, async ({ calls }) => {
    const fullDecodeCalls = new Map();
    const attempts = [];
    const harness = createHarness({ calls });
    harness.manager.rollingPolicyMode = RollingPolicyMode.LIMITED_ROLLING;
    harness.manager.rollingEnabledMatrix = ['wav', 'mp3', 'flac'].map(format => ({
      host: 'unknown',
      format,
      sourceSampleRate: 48000,
      outputSampleRate: 48000,
      sampleRate: 48000,
      channelCount: 2,
      lifecycle: 'foreground',
      containerMimeType: format === 'wav'
        ? 'audio/wav'
        : format === 'mp3' ? 'audio/mpeg' : 'audio/flac',
      codec: format === 'wav' ? 'pcm-s16' : format,
      decoderConfigCodec: format === 'wav' ? 'pcm-s16' : format,
      profileId: DEFAULT_ROLLING_PCM_PROFILE_ID,
      enabled: true
    }));
    harness.manager.prepareTrackBuffer = async track => {
      fullDecodeCalls.set(track.name, (fullDecodeCalls.get(track.name) ?? 0) + 1);
      return { duration: 1, length: 48000, numberOfChannels: 2, sampleRate: 48000 };
    };
    harness.manager.createRollingPcmTransport = () => ({
      failed: false,
      disposed: false,
      async prepare(source) {
        attempts.push(source.format);
        const track = harness.playlist.find(item => item.file === source.mediaSource);
        assert.ok(track);
        const reason = track.partialDecodeFailureReason;
        const error = new Error(reason);
        error.code = reason;
        error.partialDecodeFailure = Object.freeze({
          reason,
          format: source.format,
          sourceByteLength: track.file.size,
          decodedPcmBytes: track.verifiedDecodedPcmBytes,
          verified: true
        });
        throw error;
      },
      async dispose() { this.disposed = true; }
    });

    const cases = [
      {
        name: 'bounded-exception.flac',
        format: 'flac',
        reason: 'partial-decode-unsupported',
        verifiedDecodedPcmBytes: 8 * 1024 * 1024,
        expectedMode: 'buffer',
        expectedFullDecodes: 1
      },
      {
        name: 'over-cap-exception.flac',
        format: 'flac',
        reason: 'partial-decode-unsupported',
        verifiedDecodedPcmBytes: (128 * 1024 * 1024) + 4,
        expectedMode: 'media',
        expectedFullDecodes: 0
      },
      ...['wav', 'mp3'].flatMap(format => [
        'partial-decode-unsupported',
        'rolling-memory-budget',
        'rolling-admission-rejected',
        'rolling-transient-budget',
        'rolling-decode-failed'
      ].map(reason => ({
        name: `${reason}.${format}`,
        format,
        reason,
        verifiedDecodedPcmBytes: 8 * 1024 * 1024,
        expectedMode: 'media',
        expectedFullDecodes: 0
      })))
    ];
    harness.playlist.splice(0, harness.playlist.length, ...cases.map(item => ({
      name: item.name,
      file: new FakeFile(item.name, new Uint8Array(1024).buffer),
      durationSec: 1,
      sampleRate: 48000,
      channelCount: 2,
      partialDecodeFailureReason: item.reason,
      verifiedDecodedPcmBytes: item.verifiedDecodedPcmBytes
    })));

    const results = [];
    for (let index = 0; index < cases.length; index += 1) {
      const track = harness.playlist[index];
      const prepared = await harness.manager.prepareTrackTransitionRequest(
        track, index, () => false, null, null
      );
      results.push({
        name: track.name,
        committedMode: prepared.decisionRecord.committedMode,
        fullDecodeCalls: fullDecodeCalls.get(track.name) ?? 0
      });
    }

    assert.deepEqual(results, cases.map(item => ({
      name: item.name,
      committedMode: item.expectedMode,
      fullDecodeCalls: item.expectedFullDecodes
    })));
    assert.deepEqual(attempts, cases
      .filter(item => item.format !== 'mp3')
      .map(item => item.format));
    assert.equal(FakeAudioElement.instances.length, 0);
  });
});

test('resource-safe ordinary PCM WAVE fallback does not inspect full-track bytes', async () => {
  await withAudioContextGlobals({}, async () => {
    const harness = createHarness();
    harness.manager.rollingPolicyMode = RollingPolicyMode.RESOURCE_SAFE_LEGACY;
    let decodeCalls = 0;
    harness.audioContext.decodeAudioData = () => { decodeCalls += 1; };

    const malformedFile = new FakeFile('malformed.wav', new Uint8Array([1, 2, 3]).buffer);
    let malformedReads = 0;
    malformedFile.arrayBuffer = async () => {
      malformedReads += 1;
      return malformedFile._buffer;
    };
    const malformedDescriptor = harness.manager.createPlaybackSourceDescriptor({
      name: malformedFile.name,
      file: malformedFile
    });
    const malformed = await harness.manager.preparePlaybackDecisionRecord(
      { name: malformedFile.name, file: malformedFile },
      malformedDescriptor
    );

    const falseExtensionFile = new FakeFile('false.mp3', createPcmWaveBytes().buffer);
    let falseExtensionReads = 0;
    falseExtensionFile.arrayBuffer = async () => {
      falseExtensionReads += 1;
      return falseExtensionFile._buffer;
    };
    const falseExtensionTrack = { name: falseExtensionFile.name, file: falseExtensionFile };
    const falseExtension = await harness.manager.preparePlaybackDecisionRecord(
      falseExtensionTrack,
      harness.manager.createPlaybackSourceDescriptor(falseExtensionTrack)
    );

    const overCapFile = new FakeFile('over-cap.wav', createPcmWaveBytes({
      sampleRate: 8000,
      channelCount: 1,
      bitsPerSample: 8,
      frameCount: 33_554_433
    }).buffer);
    let overCapReads = 0;
    overCapFile.arrayBuffer = async () => {
      overCapReads += 1;
      return overCapFile._buffer;
    };
    const overCapTrack = { name: overCapFile.name, file: overCapFile };
    const overCap = await harness.manager.preparePlaybackDecisionRecord(
      overCapTrack,
      harness.manager.createPlaybackSourceDescriptor(overCapTrack)
    );

    assert.equal(malformed.committedMode, 'media');
    assert.equal(falseExtension.committedMode, 'media');
    assert.equal(overCap.committedMode, 'media');
    assert.equal(malformedReads, 0);
    assert.equal(falseExtensionReads, 0);
    assert.equal(overCapReads, 0);
    assert.equal(decodeCalls, 0);
  });
});

test('late buffer preparation waits for ended and commits the same automatic move once', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const tracks = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const { entries } = installMaterializedPlaybackManager(harness, tracks);
    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    harness.manager.currentInstanceId = 1;
    harness.manager.playbackInstanceId = 1;
    const currentSource = harness.manager.createBufferSource({ duration: 5 }, 1);
    harness.manager.currentBufferSource = currentSource;
    harness.manager.currentBuffer = { duration: 5 };
    harness.manager.bufferStartTime = 10;
    harness.manager.bufferDuration = 5;
    harness.audioContext.currentTime = 15;

    await harness.manager.prepareNextTrackBufferWithRepeatMode();

    assert.equal(harness.manager.scheduledBufferTransition, null);
    assert.ok(harness.manager.nextBuffer?.automaticMovePlan);
    calls.length = 0;
    currentSource.onended();

    assert.equal(harness.state.currentTrackIndex, 1);
    assert.equal(harness.manager.nextBuffer, null);
    assert.deepEqual(
      calls.filter(call => call[0] === 'node.start').map(call => call[2]),
      [0]
    );
    assert.equal(
      calls.filter(call => call[0] === 'state.updateState' &&
        call[2] === 'PlaybackManager planned automatic move').length,
      1
    );
    assert.equal(calls.some(call => call[0] === 'playback.onTrackEnded'), false);
  });
});

test('pause cancels only the scheduled node and resume re-arms the same decoded plan', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const tracks = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const { entries } = installMaterializedPlaybackManager(harness, tracks);
    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    harness.manager.currentInstanceId = 1;
    harness.manager.currentBufferSource = harness.manager.createBufferSource({ duration: 5 }, 1);
    harness.manager.currentBuffer = { duration: 5 };
    harness.manager.bufferStartTime = 10;
    harness.manager.bufferDuration = 5;
    harness.audioContext.currentTime = 12;
    const boundaryFrames = captureStreamBoundaries(harness);

    await harness.manager.prepareNextTrackBufferWithRepeatMode();
    assert.deepEqual(boundaryFrames, [15 * 48000]);
    const pendingSource = harness.manager.scheduledBufferTransition.source;
    const prepared = harness.manager.nextBuffer;
    calls.length = 0;
    const decodeCount = calls.filter(call => call[0] === 'audioContext.decodeAudioData').length;
    await harness.manager.pause();

    assert.equal(harness.manager.scheduledBufferTransition, null);
    assert.ok(harness.manager.nextBuffer?.automaticMovePlan);
    assert.equal(harness.state.currentTrackIndex, 0);
    assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === pendingSource.name), true);
    assert.equal(calls.some(call => call[0] === 'node.disconnect' && call[1] === pendingSource.name), true);

    harness.audioContext.currentTime = 20;
    assert.equal(await harness.manager.playBufferSource(), true);
    assert.equal(harness.manager.nextBuffer, prepared);
    assert.equal(harness.manager.scheduledBufferTransition?.plan, prepared.automaticMovePlan);
    assert.equal(harness.manager.scheduledBufferTransition?.boundaryTime, 23);
    assert.deepEqual(boundaryFrames, [15 * 48000, null, 23 * 48000],
      'pause cancels the reserved track start and resume reserves it again');
    assert.equal(
      calls.filter(call => call[0] === 'audioContext.decodeAudioData').length,
      decodeCount
    );
  });
});

test('playing buffer seek re-arms the same decoded plan at the updated boundary', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const tracks = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const { entries } = installMaterializedPlaybackManager(harness, tracks);
    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    harness.manager.currentInstanceId = 1;
    harness.manager.currentBufferSource = harness.manager.createBufferSource({ duration: 5 }, 1);
    harness.manager.currentBuffer = { duration: 5 };
    harness.manager.bufferStartTime = 10;
    harness.manager.bufferDuration = 5;
    harness.audioContext.currentTime = 12;

    await harness.manager.prepareNextTrackBufferWithRepeatMode();
    const prepared = harness.manager.nextBuffer;
    const oldScheduledSource = harness.manager.scheduledBufferTransition.source;
    calls.length = 0;
    await harness.manager.seekBufferSource(1);

    assert.equal(harness.manager.nextBuffer, prepared);
    assert.equal(harness.manager.scheduledBufferTransition?.plan, prepared.automaticMovePlan);
    assert.equal(harness.manager.scheduledBufferTransition?.boundaryTime, 16);
    assert.equal(calls.some(call => call[0] === 'node.stop' && call[1] === oldScheduledSource.name), true);
    assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);
  });
});

test('automatic move keeps Repeat ONE, wraps ordered Repeat ALL, and delegates shuffled wraps', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const tracks = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) }
    ];
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isStopped: false
    });
    const { playbackManager, entries } = installMaterializedPlaybackManager(harness, tracks);

    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      repeatMode: 'ONE',
      shuffleMode: false,
      isStopped: false
    });
    assert.equal((await playbackManager.preparePlannedAutomaticMove(entries[0])).nextOrdinal, 0);

    Object.assign(harness.state, {
      currentTrack: entries[1],
      currentTrackIndex: 1,
      repeatMode: 'ALL',
      shuffleMode: false
    });
    assert.equal((await playbackManager.preparePlannedAutomaticMove(entries[1])).nextOrdinal, 0);

    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      repeatMode: 'OFF',
      shuffleMode: true
    });
    assert.equal((await playbackManager.preparePlannedAutomaticMove(entries[0])).nextOrdinal, 1);

    Object.assign(harness.state, {
      currentTrack: entries[1],
      currentTrackIndex: 1,
      repeatMode: 'ALL',
      shuffleMode: true
    });
    assert.equal(await playbackManager.preparePlannedAutomaticMove(entries[1]), null);
    playbackManager.dispose();
  });
});

test('automatic plan reuses its provider snapshot and sends one boundary at the media commit time', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const cases = [
      {
        name: 'bytes',
        result: () => ({
          bytes: new Uint8Array([1]),
          mediaSource: 'https://example.test/bytes.wav'
        }),
        expectedMode: 'buffer'
      },
      {
        name: 'readBytes',
        result: counters => ({
          byteLength: 1,
          mediaSource: 'https://example.test/read.wav',
          readBytes() {
            counters.reads += 1;
            return new Uint8Array([2]);
          }
        }),
        expectedMode: 'buffer'
      },
      {
        name: 'mediaSource',
        result: () => ({ mediaSource: 'https://example.test/stream.wav' }),
        expectedMode: 'media'
      }
    ];

    for (const testCase of cases) {
      const counters = { resolves: 0, reads: 0 };
      const currentTrack = { name: `Current ${testCase.name}`, data: new Uint8Array([0]) };
      const providerTrack = {
        name: `Next ${testCase.name}`,
        async provider() {
          counters.resolves += 1;
          return testCase.result(counters);
        }
      };
      const harness = createHarness({
        calls,
        playlist: [currentTrack, providerTrack],
        currentTrackIndex: 0,
        isPlaying: true,
        isStopped: false,
        playbackMode: 'bufferSource'
      });
      const { playbackManager, entries } = installMaterializedPlaybackManager(
        harness,
        [currentTrack, providerTrack]
      );
      Object.assign(harness.state, {
        currentTrack: entries[0],
        currentTrackIndex: 0,
        isPlaying: true,
        isPaused: false,
        isStopped: false,
        playbackMode: 'bufferSource'
      });
      harness.manager.currentInstanceId = 1;
      harness.manager.currentBufferSource = harness.manager.createBufferSource({ duration: 5 }, 1);
      harness.manager.currentBuffer = { duration: 5 };
      harness.manager.bufferStartTime = 10;
      harness.manager.bufferDuration = 5;
      harness.audioContext.currentTime = 12;
      let metadataTrack = null;
      harness.manager.loadMetadata = track => { metadataTrack = track; };

      await harness.manager.prepareNextTrackBufferWithRepeatMode();

      const prepared = harness.manager.nextBuffer;
      assert.ok(prepared?.automaticMovePlan);
      assert.equal(counters.resolves, 1);
      assert.equal(prepared.playableTrack, prepared.automaticMovePlan.nextTrack);
      assert.equal(
        prepared.decisionRecord.committedMode,
        testCase.expectedMode
      );
      if (testCase.name === 'readBytes') assert.equal(counters.reads, 1);

      if (testCase.expectedMode === 'media') {
        const boundaryFrames = captureStreamBoundaries(harness);
        harness.audioContext.currentTime = 12.75;
        assert.equal(await harness.manager.transitionPreparedAutomaticMove(prepared), true);
        assert.deepEqual(boundaryFrames, [Math.round(12.75 * harness.audioContext.sampleRate)]);
        assert.equal(counters.resolves, 1);
        assert.equal(harness.state.currentTrack, prepared.automaticMovePlan.nextTrack);
        assert.equal(metadataTrack, prepared.automaticMovePlan.nextTrack);
      }
      playbackManager.dispose();
    }
  });
});

test('automatic media transition continues from an active automatic-monitoring directive', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    const tracks = [
      { name: 'Current', data: new Uint8Array([0]) },
      {
        name: 'Streamed',
        async provider() {
          return {
            byteLength: 256 * 1024 * 1024 + 1,
            mediaSource: 'file:///streamed.wav'
          };
        }
      }
    ];
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    const { playbackManager, entries } = installMaterializedPlaybackManager(harness, tracks);
    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    harness.audioContext.state = 'running';
    harness.audioManager.contextManager = { audioContext: harness.audioContext };
    const powerController = new PowerPolicyController(harness.audioManager, {
      enabled: true,
      windowRef: {
        sessionStorage: {},
        localStorage: { getItem: () => null }
      }
    });
    powerController.effectiveState = 'ACTIVE';
    powerController.processingDirective = 'allow-automatic';
    powerController.transition = { state: 'stable', operationId: null, generation: 0 };
    harness.audioManager.powerPolicyController = powerController;

    await harness.manager.prepareNextTrackBufferWithRepeatMode();
    const prepared = harness.manager.nextBuffer;
    assert.equal(prepared.decisionRecord.committedMode, 'media');
    assert.equal(await harness.manager.transitionPreparedAutomaticMove(prepared), true);
    assert.equal(harness.state.currentTrack, prepared.playableTrack);
    assert.equal(harness.state.currentTrackIndex, 1);
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.state.isPlaying, true);
    playbackManager.dispose();
  });
});

test('prepared buffer fallback keeps its media lock through best-effort automatic activation', async () => {
  await withAudioContextGlobals({
    electronIntegration: { audioPreferences: { useInputWithPlayer: true } }
  }, async ({ calls }) => {
    let resolves = 0;
    let reads = 0;
    const tracks = [
      { name: 'Current', data: new Uint8Array([0]) },
      {
        name: 'Fallback',
        async provider() {
          resolves += 1;
          return {
            byteLength: 1,
            mediaSource: 'https://example.test/fallback.wav',
            readBytes() {
              reads += 1;
              return new Uint8Array([1]);
            }
          };
        }
      }
    ];
    const harness = createHarness({
      calls,
      playlist: tracks,
      currentTrackIndex: 0,
      isPlaying: true,
      isStopped: false,
      playbackMode: 'bufferSource',
      audioContextOptions: { decodeReject: true }
    });
    const { playbackManager, entries } = installMaterializedPlaybackManager(harness, tracks);
    Object.assign(harness.state, {
      currentTrack: entries[0],
      currentTrackIndex: 0,
      isPlaying: true,
      isPaused: false,
      isStopped: false,
      playbackMode: 'bufferSource'
    });
    harness.manager.currentInstanceId = 1;
    harness.manager.currentBufferSource = harness.manager.createBufferSource({ duration: 5 }, 1);
    harness.manager.currentBuffer = { duration: 5 };

    await harness.manager.prepareNextTrackBufferWithRepeatMode();
    const prepared = harness.manager.nextBuffer;
    assert.equal(prepared.decisionRecord.committedMode, 'media');
    assert.equal(prepared.decisionRecord.mediaFallbackLocked, true);
    assert.equal(resolves, 1);
    assert.equal(reads, 1);
    const decodeCount = calls.filter(call => call[0] === 'audioContext.decodeAudioData').length;

    assert.equal(await harness.manager.transitionPreparedAutomaticMove(prepared), true);
    assert.equal(resolves, 1);
    assert.equal(reads, 1);
    assert.equal(
      calls.filter(call => call[0] === 'audioContext.decodeAudioData').length,
      decodeCount
    );
    assert.equal(harness.manager.currentPlaybackDecision.mediaFallbackLocked, true);
    playbackManager.dispose();
  });
});

test('buffer fallback lock keeps graph rebuilds on media without another decode', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const file = new FakeFile('fallback.wav');
    let reads = 0;
    const originalRead = file.arrayBuffer.bind(file);
    file.arrayBuffer = async () => {
      reads += 1;
      return originalRead();
    };
    const track = { name: 'Fallback', file };
    const harness = createHarness({
      calls,
      playlist: [track],
      currentTrackIndex: 0,
      audioContextOptions: { decodeReject: true }
    });

    assert.equal(await harness.manager.loadTrack(track, 0), true);
    assert.equal(reads, 1);
    assert.equal(harness.state.playbackMode, 'audioElement');
    assert.equal(harness.manager.currentPlaybackDecision.mediaFallbackLocked, true);

    let rebuildDecodeAttempts = 0;
    harness.manager.prepareTrackBuffer = async () => {
      rebuildDecodeAttempts += 1;
      throw new Error('fallback lock must prevent decode');
    };
    Object.assign(harness.state, {
      isPlaying: false,
      isPaused: true,
      isStopped: false,
      currentTrackPosition: 2
    });
    await harness.manager.handleAudioGraphRebuilt();

    assert.equal(rebuildDecodeAttempts, 0);
    assert.equal(reads, 1);
    assert.equal(harness.state.playbackMode, 'audioElement');
  });
});

test('next-buffer preparation, transitions, cleanup, and utilities coordinate playback', async () => {
  await withAudioContextGlobals({}, async ({ calls, mediaSession, objectUrls }) => {
    const playlist = [
      { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
      { name: 'Two', path: '/two.wav', data: new Uint8Array([2]) },
      { name: 'Three', path: '/three.wav', data: new Uint8Array([3]) }
    ];
    const harness = createHarness({ calls, playlist, currentTrackIndex: 0 });
    const { audioManager, audioPlayer, manager, state } = harness;

    manager.prepareTrackBuffer = async track => ({ duration: track.name.length });
    await manager.prepareNextTrackBufferWithRepeatMode();
    assert.equal(manager.nextBuffer.buffer.duration, 3);
    assert.equal(manager.nextBuffer.track, playlist[1]);

    state.currentTrackIndex = 2;
    state.repeatMode = 'OFF';
    manager.nextBuffer = null;
    await manager.prepareNextTrackBufferWithRepeatMode();
    assert.equal(manager.nextBuffer, null);
    state.repeatMode = 'ALL';
    await manager.prepareNextTrackBufferWithRepeatMode();
    assert.equal(manager.nextBuffer.buffer.duration, 3);
    assert.equal(manager.nextBuffer.track, playlist[0]);
    await manager.prepareNextTrackBufferForTrack(null);
    manager.prepareTrackBuffer = async () => { throw new Error('prepare next failed'); };
    await manager.prepareNextTrackBufferForTrack(playlist[1]);

    assert.equal(manager.getNextTrack(), playlist[0]);
    const noPlayback = createHarness({ calls, noStateManager: true, noPlaybackManager: true });
    assert.equal(noPlayback.manager.getNextTrack(), null);

    const transition = createHarness({ calls, playlist, currentTrackIndex: 0, repeatMode: 'ALL' });
    setPreparedNextBuffer(transition.manager, playlist[1], { duration: 12 });
    transition.manager.prepareNextTrackBufferForTrack = async track => calls.push(['prepareSpecificNext', track.name]);
    await transition.manager.transitionToNextTrack(playlist[1]);
    assert.equal(transition.state.currentTrackName, 'Two');

    const duplicatePathTransitionPlaylist = [
      { name: 'Current', path: '/current.wav' },
      { name: 'Same Path A', path: '/same.wav' },
      { name: 'Same Path B', path: '/same.wav' }
    ];
    const duplicatePathTransition = createHarness({
      calls,
      playlist: duplicatePathTransitionPlaylist,
      currentTrackIndex: 0
    });
    duplicatePathTransition.manager.loadMetadata = () => {};
    duplicatePathTransition.manager.prepareNextTrackBufferWithRepeatMode = () => {};
    setPreparedNextBuffer(duplicatePathTransition.manager, duplicatePathTransitionPlaylist[2], { duration: 4 }, 2);
    await duplicatePathTransition.manager.transitionToNextTrack(duplicatePathTransitionPlaylist[2], 2);
    assert.equal(duplicatePathTransition.state.currentTrackIndex, 2);

    const duplicateLibraryTransitionPlaylist = [
      { name: 'Current', path: '/current.wav' },
      { name: 'Library A', path: '/library-a.wav', libraryTrackId: 'duplicate-id' },
      { name: 'Library B', path: '/library-b.wav', libraryTrackId: 'duplicate-id' }
    ];
    const duplicateLibraryTransition = createHarness({
      calls,
      playlist: duplicateLibraryTransitionPlaylist,
      currentTrackIndex: 0
    });
    duplicateLibraryTransition.manager.loadMetadata = () => {};
    duplicateLibraryTransition.manager.prepareNextTrackBufferWithRepeatMode = () => {};
    setPreparedNextBuffer(duplicateLibraryTransition.manager, duplicateLibraryTransitionPlaylist[2], { duration: 5 }, 2);
    await duplicateLibraryTransition.manager.transitionToNextTrack(duplicateLibraryTransitionPlaylist[2], 2);
    assert.equal(duplicateLibraryTransition.state.currentTrackIndex, 2);

    const transitionLoad = createHarness({ calls, playlist });
    await transitionLoad.manager.transitionToNextTrack(playlist[2]);
    assert.equal(transitionLoad.state.currentTrack, playlist[2]);

    const transitionFail = createHarness({
      calls,
      playlist,
      audioContextOptions: { bufferSourceOptions: { startThrows: true } }
    });
    setPreparedNextBuffer(transitionFail.manager, playlist[1], { duration: 4 });
    assert.equal(await transitionFail.manager.transitionToNextTrack(playlist[1]), false);

    const noCurrent = createHarness({ calls });
    await assert.rejects(() => noCurrent.manager.createAndStartBufferSource());

    const seamless = createHarness({ calls });
    await seamless.manager.seamlessTransition(playlist[0]);
    assert.equal(seamless.state.currentTrack, playlist[0]);
    seamless.manager.prepareBufferTransitionCandidate = () => { throw new Error('load failed'); };
    assert.equal(await seamless.manager.seamlessTransition(playlist[0]), false);

    audioPlayer.audioElement = new Audio();
    manager.setupEventHandlers();
    manager.mediaSource = createNode(calls, 'disconnectMedia');
    manager.currentObjectURL = 'blob:old';
    manager.currentBuffer = { duration: 1 };
    setPreparedNextBuffer(manager, playlist[1], { duration: 2 });
    manager.bufferMonitoringInterval = 3;
    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };
    objectUrls.push(['create', 'blob:old']);
    manager.disconnect();
    assert.equal(manager.currentBuffer, null);
    assert.equal(manager.nextBuffer, null);
    assert.equal(objectUrls.some(call => call[0] === 'revoke' && call[1] === 'blob:old'), true);
    assert.equal(mediaSession.handlers.size, 0);
    assert.equal(audioManager.sourceNode.name, 'originalSource');
    assert.equal(calls.some(call => call[0] === 'disconnectSourceFromPipeline' &&
      call[1] === 'disconnectMedia'), true);

    const throwingDisconnect = createHarness({ calls });
    throwingDisconnect.manager.stopCurrentPlayback = () => { throw new Error('stop failed'); };
    throwingDisconnect.manager.disconnect();

    state.playbackMode = 'bufferSource';
    state.isPlaying = true;
    manager.currentBuffer = { duration: 9 };
    manager.bufferStartTime = 1;
    manager.bufferDuration = 9;
    audioPlayer.audioContext.currentTime = 4;
    assert.equal(manager.isUsingBufferPlayback(), true);
    assert.equal(manager.getCurrentBufferTime(), 3);
    assert.equal(manager.hasCurrentBuffer(), true);
    assert.equal(manager.getCurrentBuffer(), manager.currentBuffer);
    manager.clearNextTrackBuffer();
    assert.equal(manager.nextBuffer, null);
    state.playbackMode = 'audioElement';
    assert.equal(manager.getCurrentBufferTime(), 0);
  });
});

test('defensive failures leave playback state recoverable', async () => {
  await withAudioContextGlobals({}, async ({ calls, mediaSession, timers }) => {
    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };

    createHarness({ calls, originalSourceOptions: { disconnectThrows: true } })
      .manager.connectBufferSource(createNode(calls, 'bufferWithDisconnectFailure'));
    createHarness({ calls, noWorklet: true })
      .manager.connectBufferSource(createNode(calls, 'bufferWithoutWorklet'));

    window.electronIntegration.audioPreferences = { useInputWithPlayer: true };
    createHarness({ calls })
      .manager.connectMediaSource(createNode(calls, 'inputMedia'));
    window.electronIntegration.audioPreferences = { useInputWithPlayer: false };
    createHarness({ calls, originalSourceOptions: { disconnectThrows: true } })
      .manager.connectMediaSource(createNode(calls, 'mediaWithDisconnectFailure'));
    createHarness({ calls, originalSourceOptions: { disconnectThrows: true } })
      .manager.maintainSilentSource();

    const playback = createHarness({ calls, currentTrackPosition: 6 });
    playback.manager.currentBufferSource = createNode(calls, 'positionSource');
    playback.manager.bufferDuration = 0;
    playback.manager.bufferStartTime = 4;
    playback.audioPlayer.audioContext.currentTime = 7;
    assert.equal(playback.manager.getPlaybackPositionForGraphRebind({
      playbackMode: 'bufferSource',
      currentTrackDuration: 0
    }), 3);
    assert.equal(playback.manager.getPlaybackPositionForGraphRebind({
      playbackMode: 'bufferSource',
      currentTrackDuration: 2
    }), 2);
    playback.audioPlayer.audioContext = {};
    Object.defineProperty(playback.audioPlayer.audioContext, 'currentTime', {
      configurable: true,
      get() {
        throw new Error('context read failed');
      }
    });
    assert.equal(playback.manager.getPlaybackPositionForGraphRebind({
      playbackMode: 'bufferSource',
      currentTrackPosition: 6
    }), 6);

    const trackFallback = createHarness({ calls, currentTrackIndex: 1 });
    trackFallback.audioPlayer.stateManager.getCurrentTrackIndex = undefined;
    assert.equal(trackFallback.manager.getTrackForGraphRebind({}).name, 'Two');
    trackFallback.audioPlayer.playbackManager.currentTrackIndex = undefined;
    assert.equal(trackFallback.manager.getTrackForGraphRebind({}), null);
    trackFallback.audioPlayer.stateManager.getCurrentTrackIndex = () => 99;
    assert.equal(trackFallback.manager.getTrackForGraphRebind({}), null);

    const detach = createHarness({ calls });
    detach.manager.currentBufferSource = createNode(calls, 'throwingBufferSource', { stopThrows: true });
    detach.manager.mediaSource = createNode(calls, 'throwingMediaSource', { disconnectThrows: true });
    detach.audioPlayer.audioElement = new Audio();
    detach.audioPlayer.audioElement.pauseThrows = true;
    detach.manager.detachCurrentGraphNodesForRebind();

    const detachElement = createHarness({ calls });
    detachElement.audioPlayer.audioElement = new Audio();
    detachElement.manager.setupEventHandlers();
    detachElement.audioPlayer.audioElement.removeEventListener = () => { throw new Error('remove failed'); };
    detachElement.audioPlayer.audioElement.pauseThrows = true;
    detachElement.manager.detachAudioElementForGraphRebuild();

    const noState = createHarness({ calls, noStateManager: true });
    assert.equal(noState.manager.getCurrentState(), null);
    noState.manager.updateState({ isPlaying: true });

    const noPlayback = createHarness({ calls, noPlaybackManager: true });
    noPlayback.manager.setupAudioElement({ name: 'No Playback File', file: new FakeFile('nop.wav') });
    assert.equal(noPlayback.state.currentTrackIndex, 0);

    const unknownError = createHarness({ calls, uiManager: { setError: message => calls.push(['ui.error', message]) } });
    unknownError.audioPlayer.audioElement = new Audio();
    unknownError.manager.setupEventHandlers();
    window.uiManager = { setError: message => calls.push(['ui.error', message]) };
    unknownError.audioPlayer.audioElement.error = { code: 1 };
    unknownError.audioPlayer.audioElement.dispatch('error', { target: unknownError.audioPlayer.audioElement });
    unknownError.audioPlayer.audioElement.duration = 0;
    unknownError.audioPlayer.audioElement.dispatch('loadedmetadata');

    const invalidState = Object.assign(new Error('already connected once'), {
      name: 'InvalidStateError',
      message: 'already connected'
    });
    FakeAudioElement.nextOptions.push({ paused: false, src: 'old.wav', playReject: new Error('resume failed') });
    const reconnect = createHarness({
      calls,
      audioElement: new Audio(),
      audioContextOptions: { mediaElementSourceErrors: [invalidState] }
    });
    reconnect.audioPlayer.audioElement.src = 'old.wav';
    reconnect.audioPlayer.audioElement.paused = false;
    FakeAudioElement.nextOptions.push({ playReject: new Error('resume failed') });
    reconnect.manager.connectToAudioContext();
    await flushMicrotasks();

    const disconnectingMedia = createHarness({ calls });
    disconnectingMedia.manager.mediaSource = createNode(calls, 'mediaDisconnectFail', { disconnectThrows: true });
    disconnectingMedia.manager.connectToAudioContext();

    const outerConnectFail = createHarness({
      calls,
      audioElement: new Audio(),
      audioContextOptions: { mediaElementSourceErrors: [new Error('media source failed')] }
    });
    outerConnectFail.manager.connectToAudioContext();

    const tagFallback = createHarness({ calls });
    tagFallback.audioPlayer.audioElement = new Audio();
    await tagFallback.manager.readFileTags(new FakeFile('plain.mp3'), 0);
    assert.equal(tagFallback.audioPlayer.ui.trackNameDisplay.textContent, 'One');
    await tagFallback.manager.readFileTags(createId3File('empty.mp3'), 0);
    assert.equal(tagFallback.audioPlayer.ui.trackNameDisplay.textContent, 'empty');

    tagFallback.state.isPlaying = true;
    tagFallback.manager.updateMediaSessionWithTags('', '', '');
    assert.equal(mediaSession.playbackState, 'playing');
    await withGlobals({ navigator: {} }, async () => {
      tagFallback.manager.setupMediaSessionHandlers();
    });

    const bufferPause = createHarness({ calls, playbackMode: 'bufferSource' });
    bufferPause.manager.currentBufferSource = createNode(calls, 'pauseThrowSource', { stopThrows: true });
    await bufferPause.manager.pause();
    const bufferStop = createHarness({ calls, playbackMode: 'bufferSource' });
    bufferStop.manager.currentBufferSource = createNode(calls, 'stopThrowSource', { stopThrows: true });
    await bufferStop.manager.stopBufferSource();
    const seekViaDispatch = createHarness({ calls, playbackMode: 'bufferSource' });
    seekViaDispatch.manager.currentBuffer = { duration: 5 };
    await seekViaDispatch.manager.seek(3);

    const endedStopped = createHarness({ calls, state: { isStopped: true } });
    endedStopped.manager.handleTrackEnded();
    const endedTransitioning = createHarness({ calls, state: { isTransitioning: true } });
    endedTransitioning.manager.handleTrackEnded();
    const endedDefault = createHarness({ calls, state: { repeatMode: undefined }, currentTrackIndex: 0 });
    endedDefault.manager.handleTrackEnded();
    const endedNoPlayback = createHarness({ calls, noPlaybackManager: true });
    endedNoPlayback.manager.handleTrackEnded();

    const repeatReject = createHarness({ calls, repeatMode: 'ONE' });
    repeatReject.manager.seamlessTransition = async () => { throw new Error('repeat failed'); };
    repeatReject.manager.handleTrackEnded();
    await flushMicrotasks();

    const repeatAllReject = createHarness({ calls, currentTrackIndex: 1, repeatMode: 'ALL' });
    repeatAllReject.manager.transitionToNextTrack = async () => { throw new Error('transition failed'); };
    repeatAllReject.manager.handleTrackEnded();
    await flushMicrotasks();

    const repeatAllEmpty = createHarness({ calls, playlist: [], currentTrackIndex: 0, repeatMode: 'ALL' });
    repeatAllEmpty.manager.handleTrackEnded();

    const prepareReject = createHarness({ calls, currentTrackIndex: 1, repeatMode: 'OFF' });
    prepareReject.manager.prepareTrackBuffer = async () => { throw new Error('prepare failed'); };
    prepareReject.manager.handleTrackEnded();
    await flushMicrotasks();

    const stopCurrent = createHarness({ calls });
    stopCurrent.manager.currentBufferSource = createNode(calls, 'stopCurrentThrow', { stopThrows: true });
    await stopCurrent.manager.stopCurrentPlayback();

    const fileMatch = createHarness({
      calls,
      playlist: [{ name: 'File A', file: new FakeFile('same.wav') }],
      currentTrackIndex: 0
    });
    fileMatch.manager.prepareTrackBuffer = async () => ({ duration: 4 });
    fileMatch.manager.loadMetadata = () => {};
    await fileMatch.manager.loadTrack({ name: 'Other Name', file: new FakeFile('same.wav') });
    assert.equal(fileMatch.state.currentTrackIndex, 0);

    const missingTrackIndex = createHarness({ calls });
    missingTrackIndex.manager.prepareTrackBuffer = async () => ({ duration: 7 });
    missingTrackIndex.manager.loadMetadata = () => {};
    await missingTrackIndex.manager.loadTrack({ name: 'Missing Index', path: '/missing-index.wav' });
    assert.equal(missingTrackIndex.state.currentTrackIndex, 0);

    const realPrepare = createHarness({ calls });
    assert.equal((await realPrepare.manager.prepareTrackBuffer({ name: 'Real', file: new FakeFile('real.wav') })).duration, 20);

    const badFetch = createHarness({ calls });
    await withAudioContextGlobals({ fetchResponse: { ok: false, statusText: 'Nope', buffer: new ArrayBuffer(0) } }, async () => {
      await assert.rejects(() => badFetch.manager.loadTrackData({ name: 'Fetch Bad', path: 'https://example.test/bad.wav' }));
    });

    const unknownElectron = createHarness({ calls });
    window.electronAPI = { async readFile() { return { success: false }; } };
    window.electronIntegration = { isElectron: true };
    await assert.rejects(() => unknownElectron.manager.loadElectronFileTrackData('C:\\unknown.wav'));

    const noPlaybackNext = createHarness({ calls, noPlaybackManager: true });
    await noPlaybackNext.manager.prepareNextTrackBufferWithRepeatMode();
    const defaultRepeatNext = createHarness({ calls, currentTrackIndex: 0, state: { repeatMode: undefined } });
    defaultRepeatNext.manager.prepareNextTrackBufferForTrack = async track => calls.push(['defaultRepeatNext', track.name]);
    await defaultRepeatNext.manager.prepareNextTrackBufferWithRepeatMode();

    const fallbackNext = createHarness({ calls, noStateManager: true });
    let stateAccess = 0;
    const fakeStateManager = {
      getCurrentTrackIndex: () => 1,
      getStateSnapshot: () => ({ repeatMode: 'ALL' })
    };
    Object.defineProperty(fallbackNext.audioPlayer, 'stateManager', {
      configurable: true,
      get() {
        stateAccess++;
        return stateAccess === 1 ? null : fakeStateManager;
      }
    });
    assert.equal(fallbackNext.manager.getNextTrack().name, 'One');

    const fallbackNextOff = createHarness({ calls, noStateManager: true });
    let offAccess = 0;
    const offStateManager = {
      getCurrentTrackIndex: () => 1,
      getStateSnapshot: () => ({ repeatMode: undefined })
    };
    Object.defineProperty(fallbackNextOff.audioPlayer, 'stateManager', {
      configurable: true,
      get() {
        offAccess++;
        return offAccess === 1 ? null : offStateManager;
      }
    });
    assert.equal(fallbackNextOff.manager.getNextTrack(), null);

    const fallbackNextNullSlot = createHarness({
      calls,
      noStateManager: true,
      playlist: [{ name: 'Only', path: '/only.wav' }, undefined]
    });
    let nullSlotAccess = 0;
    const nullSlotStateManager = {
      getCurrentTrackIndex: () => 0,
      getStateSnapshot: () => ({ repeatMode: 'OFF' })
    };
    Object.defineProperty(fallbackNextNullSlot.audioPlayer, 'stateManager', {
      configurable: true,
      get() {
        nullSlotAccess++;
        return nullSlotAccess === 1 ? null : nullSlotStateManager;
      }
    });
    assert.equal(fallbackNextNullSlot.manager.getNextTrack(), null);

    const noPlaylistNext = createHarness({ calls, noStateManager: true });
    Object.defineProperty(noPlaylistNext.audioPlayer, 'stateManager', {
      configurable: true,
      get() { return null; }
    });
    noPlaylistNext.audioPlayer.playbackManager = null;
    assert.equal(noPlaylistNext.manager.getNextTrack(), null);

    const transitionLastAll = createHarness({
      calls,
      playlist: [{ name: 'A', path: '/a' }, { name: 'B', path: '/b' }],
      currentTrackIndex: 0,
      repeatMode: 'ALL'
    });
    setPreparedNextBuffer(transitionLastAll.manager, transitionLastAll.playlist[1], { duration: 2 });
    transitionLastAll.manager.prepareNextTrackBufferForTrack = async track => calls.push(['transitionLastAllNext', track.name]);
    await transitionLastAll.manager.transitionToNextTrack({ name: 'B', path: '/b' });

    const transitionLastOff = createHarness({
      calls,
      playlist: [{ name: 'A', path: '/a' }, { name: 'B', path: '/b' }],
      currentTrackIndex: 0,
      repeatMode: 'OFF'
    });
    setPreparedNextBuffer(transitionLastOff.manager, transitionLastOff.playlist[1], { duration: 2 });
    transitionLastOff.manager.prepareNextTrackBufferWithRepeatMode = () => calls.push(['transitionPrepareFallback']);
    await transitionLastOff.manager.transitionToNextTrack({ name: 'B', path: '/b' });

    const transitionFile = createHarness({
      calls,
      playlist: [{ name: 'File', file: new FakeFile('next.wav') }],
      currentTrackIndex: 0
    });
    setPreparedNextBuffer(transitionFile.manager, transitionFile.playlist[0], { duration: 5 });
    await transitionFile.manager.transitionToNextTrack({ name: 'Different', file: new FakeFile('next.wav') });

    const disconnectFailures = createHarness({ calls, connectSourceThrows: true });
    disconnectFailures.manager.mediaSource = createNode(calls, 'disconnectThrowingMedia', { disconnectThrows: true });
    disconnectFailures.manager.disconnect();

    const noIoRebuild = createHarness({
      calls,
      noIoManager: true,
      currentTrackIndex: 0,
      state: {
        currentTrack: { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
        isPaused: true
      }
    });
    noIoRebuild.manager.prepareTrackBuffer = async () => ({ duration: Number.NaN });
    noIoRebuild.manager.maintainSilentSource = () => calls.push(['noIoMaintainSilent']);
    await noIoRebuild.manager.handleAudioGraphRebuilt();
    assert.equal(calls.some(call => call[0] === 'noIoMaintainSilent'), true);

    const nullSourceRebuild = createHarness({
      calls,
      noIoManager: true,
      noOriginalSource: true,
      currentTrackIndex: 0,
      state: {
        currentTrack: { name: 'One', path: '/one.wav', data: new Uint8Array([1]) },
        isStopped: true
      }
    });
    nullSourceRebuild.manager.prepareTrackBuffer = async () => ({ duration: 5 });
    await nullSourceRebuild.manager.handleAudioGraphRebuilt();
    assert.equal(nullSourceRebuild.state.currentTrackPosition, 0);

    FakeAudioElement.nextOptions.push({ readyState: 0, duration: Number.NaN });
    const directRebind = createHarness({ calls });
    const directRebinding = directRebind.manager.rebindAudioElementAfterGraphRebuild(
      { name: 'Direct', path: '/direct.wav' },
      6,
      true,
      false,
      false
    );
    await flushMicrotasks();
    const directRebindElement = FakeAudioElement.instances.at(-1);
    directRebindElement.readyState = 1;
    directRebindElement.duration = 12;
    directRebindElement.dispatch('loadedmetadata');
    assert.equal(await directRebinding, true);
    assert.equal(directRebind.audioPlayer.audioElement.currentTime, 6);
    assert.equal(directRebind.audioPlayer.audioElement.paused, false);

    FakeAudioElement.nextOptions.push({ readyState: 1, duration: 4, throwOnCurrentTimeSet: true });
    const throwingRebind = createHarness({ calls });
    await assert.rejects(
      throwingRebind.manager.rebindAudioElementAfterGraphRebuild(
        { name: 'Throwing', path: '/throwing.wav' },
        2,
        false,
        false,
        true
      ),
      /currentTime set failed/
    );
    assert.equal(throwingRebind.state.currentTrackPosition, 0);
  });
});

test('local Play and Stop preserve Browser playback and use device mixing only while Browser is selected', async () => {
  await withAudioContextGlobals({ useInputWithPlayer: false }, async () => {
    const { manager, audioManager } = createHarness();
    const browser = { selected: true, stream: {}, sourceNode: {},
      release() { throw new Error('Local playback must not release Browser capture'); } };
    audioManager.ioManager.browserInput = browser;
    manager.resumePlaybackAudioContext = async () => true;
    let backendCalls = 0;
    manager.dispatchPlaybackBackend = () => { backendCalls++; return true; };
    assert.equal(manager.getUseInputWithPlayer(), true);
    assert.equal(await manager.play(), true);
    assert.equal(backendCalls, 1);
    await manager.stop();
    assert.equal(browser.selected, true);
    assert.ok(browser.stream);
    browser.selected = false;
    assert.equal(manager.getUseInputWithPlayer(), false);
  });
});


test('MIDI uses the common candidate lifecycle, silent ownership, transport and song gain without decoding audio', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const trackBytes = [0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0, 0, 255, 47, 0];
    const bytes = Uint8Array.from([77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 1, 224,
      77, 84, 114, 107, 0, 0, 0, trackBytes.length, ...trackBytes]);
    const track = { name: 'test.mid', data: bytes };
    const { manager, state, audioContext, audioManager } = createHarness({ calls, playlist: [track], isStopped: true });
    audioContext.createBuffer = (numberOfChannels, length, sampleRate) => ({
      numberOfChannels, length, sampleRate, duration: length / sampleRate });
    const messages = [], checkpoints = [];
    let listener;
    audioManager.workletNode.port = {
      postMessage(message) { messages.push(message); },
      addEventListener(_type, callback) { listener = callback; },
      removeEventListener() {}, start() {}
    };
    audioManager.storeSfzRuntimeCheckpoints = (node, records, identity) => {
      assert.equal(node, audioManager.workletNode);
      assert.deepEqual(records, []);
      checkpoints.push(identity);
      return true;
    };
    audioManager._wasmAssetMembershipByNode = new Map([[audioManager.workletNode, new Map()]]);
    try {
      assert.equal(await manager.loadTrack(track, 0), true);
      assert.equal(state.playbackMode, 'midi');
      assert.equal(state.currentTrackDuration, .5);
      assert.equal(manager.midiSource.loop, true);
      assert.equal(manager.midiSource.buffer.numberOfChannels, 2);
      assert.equal(manager.getMidiPresentation().hasMidi, true);
      assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);
      assert.equal(await manager.play(), true);
      const initialGeneration = manager.midiGeneration;
      audioContext.currentTime += .12;
      assert.equal(manager.getCurrentPlaybackTime(), 0, 'context time cannot advance an unprocessed song');
      listener({ data: { type: 'midiPosition', generation: initialGeneration, position: .1 } });
      assert.ok(Math.abs(manager.getCurrentPlaybackTime() - .1) < 1e-6);
      manager.setPlayerVolume(25);
      manager.setPlayerMute(true);
      assert.deepEqual(messages.filter(message => message.type === 'midiGain').map(message => message.gain), [.25, 0]);
      const speedGeneration = manager.midiGeneration;
      const source = manager.midiSource;
      state.playbackSpeed = 2;
      manager.applyPlaybackSpeed();
      assert.equal(manager.midiGeneration, speedGeneration);
      assert.equal(manager.midiSource, source);
      assert.equal(messages.at(-1).type, 'midiSpeed');
      const speedPosition = manager.getCurrentPlaybackTime();
      audioContext.currentTime += .1;
      assert.equal(manager.getCurrentPlaybackTime(), speedPosition, 'speed changes do not enable clock extrapolation');
      listener({ data: { type: 'midiPosition', generation: speedGeneration - 1, position: .4 } });
      assert.equal(manager.getCurrentPlaybackTime(), speedPosition, 'stale processing reports cannot move the song');
      listener({ data: { type: 'midiPosition', generation: speedGeneration, position: .3 } });
      assert.ok(Math.abs(manager.getCurrentPlaybackTime() - speedPosition - .2) < 1e-6);
      const pausing = manager.pause();
      const pause = messages.at(-1);
      assert.equal(pause.type, 'midiPause');
      listener({ data: { type: 'midiPauseReady', generation: pause.generation, position: .32 } });
      assert.deepEqual(messages.at(-1), { type: 'midiCaptureCheckpoint', generation: pause.generation });
      assert.equal(state.isPlaying, true, 'pause waits for the worklet checkpoint');
      listener({ data: { type: 'midiCheckpoints', generation: pause.generation, position: .32, checkpoints: [] } });
      await pausing;
      assert.deepEqual(checkpoints, [{ generation: pause.generation, position: .32 }]);
      assert.equal(state.isPaused, true);
      assert.equal(manager.getCurrentPlaybackTime(), .32);
      const position = manager.getCurrentPlaybackTime();
      audioContext.currentTime += 1;
      assert.equal(manager.getCurrentPlaybackTime(), position);
      await manager.seek(.3);
      assert.equal(manager.getCurrentPlaybackTime(), .3);
      assert.equal(manager.getMidiPresentation().hasMidi, true);
      await manager.stop();
      assert.equal(manager.getCurrentPlaybackTime(), 0);
      assert.ok(manager.midiGeneration > initialGeneration);
      assert.equal(messages.at(-1).playing, false);
      assert.equal(manager.getMidiPresentation().hasMidi, true);
      assert.equal(bytes.byteLength, 35);
    } finally { manager.disconnect(); }
  });
});

test('MIDI candidate commit presents its selected sibling artwork image', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const trackBytes = [0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0, 0, 255, 47, 0];
    const bytes = Uint8Array.from([77, 84, 104, 100, 0, 0, 0, 6, 0, 0, 0, 1, 1, 224,
      77, 84, 114, 107, 0, 0, 0, trackBytes.length, ...trackBytes]);
    const track = { name: 'test.mid', data: bytes, file: new FakeFile('test.mid', bytes.buffer) };
    attachArtworkFiles([track.file], [new FakeFile('cover.jpg', new Uint8Array([1, 2, 3]).buffer)]);
    const { manager, state, audioContext, audioManager } = createHarness({ calls, playlist: [track], isStopped: true });
    audioContext.createBuffer = (numberOfChannels, length, sampleRate) => ({
      numberOfChannels, length, sampleRate, duration: length / sampleRate });
    const messages = [];
    audioManager.workletNode.port = { postMessage(message) { messages.push(message); } };
    audioManager._wasmAssetMembershipByNode = new Map([[audioManager.workletNode, new Map()]]);
    try {
      assert.equal(await manager.loadTrack(track, 0), true);
      assert.equal(state.playbackMode, 'midi');
      assert.ok(state.artworkUrl);
      assert.equal(manager.currentArtworkURL, state.artworkUrl);
      assert.deepEqual(manager.midiTimeline.picture.data, new Uint8Array([1, 2, 3]));
      assert.equal(state.currentTrackDuration, .5);
      assert.equal(manager.midiSource.loop, true);
      assert.equal(manager.midiSource.buffer.numberOfChannels, 2);
      assert.equal(manager.getMidiPresentation().hasMidi, true);
      assert.equal(calls.some(call => call[0] === 'audioContext.decodeAudioData'), false);
    } finally { manager.disconnect(); }
  });
});

test('Stop while MIDI parsing is pending invalidates the candidate before it commits', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const track = { name: 'pending.midi', data: new Uint8Array(1) };
    const { manager, state } = createHarness({ calls, playlist: [track], isStopped: true });
    let resolve;
    manager.prepareMidiTrack = () => new Promise(done => { resolve = done; });
    try {
      const loading = manager.loadTrack(track, 0);
      await flushMicrotasks();
      await manager.stop();
      resolve({ events: [], duration: 1, title: 'Late song' });
      assert.equal(await loading, false);
      assert.notEqual(state.playbackMode, 'midi');
      assert.equal(manager.midiSource, undefined);
    } finally { manager.disconnect(); }
  });
});


test('MIDI audio-context replacement keeps exact song position and resumes a new transport generation', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const trackBytes = [0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0, 0, 255, 47, 0];
    const track = { name: 'rebind.mid', data: Uint8Array.from([77, 84, 104, 100, 0, 0, 0, 6,
      0, 0, 0, 1, 1, 224, 77, 84, 114, 107, 0, 0, 0, trackBytes.length, ...trackBytes]) };
    const harness = createHarness({ calls, playlist: [track], isStopped: true });
    const { manager, audioContext, audioManager, state } = harness;
    const createBuffer = (numberOfChannels, length, sampleRate) => ({ numberOfChannels, length,
      sampleRate, duration: length / sampleRate });
    audioContext.createBuffer = createBuffer;
    audioManager.workletNode.port = { postMessage() {} };
    audioManager._wasmAssetMembershipByNode = new Map([[audioManager.workletNode, new Map()]]);
    try {
      assert.equal(await manager.loadTrack(track, 0), true);
      assert.equal(await manager.play(), true);
      audioContext.currentTime += .143;
      const position = manager.getCurrentPlaybackTime();
      const oldSource = manager.midiSource;
      const generation = manager.midiGeneration;
      const replacement = createAudioContext(calls, { currentTime: 40 });
      replacement.createBuffer = createBuffer;
      await manager.rebindCurrentPlayback({ stopCurrentFirst: true, newAudioContext: replacement });
      assert.equal(state.playbackMode, 'midi');
      assert.equal(state.isPlaying, true);
      assert.notEqual(manager.midiSource, oldSource);
      assert.ok(manager.midiGeneration > generation);
      assert.ok(Math.abs(manager.getCurrentPlaybackTime() - position) < 1e-9);
    } finally { manager.disconnect(); }
  });
});


test('MIDI graph rebuild honors transport commands received after capturing a checkpoint', async t => {
  for (const [timing, command] of [
    ['before', 'stop'], ['before', 'seek'], ['before', 'pause'], ['before', 'pause active'], ['before', 'none'],
    ['before', 'restore'], ['before', 'restore matching'],
    ['during', 'stop'], ['during', 'seek'], ['during', 'pause']
  ]) await t.test(`${command} ${timing} rebind`, async () => {
    await withAudioContextGlobals({}, async ({ calls }) => {
      const trackBytes = [0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0, 0, 255, 47, 0];
      const track = { name: 'rebind.mid', data: Uint8Array.from([77, 84, 104, 100, 0, 0, 0, 6,
        0, 0, 0, 1, 1, 224, 77, 84, 114, 107, 0, 0, 0, trackBytes.length, ...trackBytes]) };
      const { manager, audioContext, audioManager, state } = createHarness({ calls, playlist: [track], isStopped: true });
      const createBuffer = (numberOfChannels, length, sampleRate) => ({ numberOfChannels, length,
        sampleRate, duration: length / sampleRate });
      audioContext.createBuffer = createBuffer;
      const messages = [];
      let listener;
      audioManager.workletNode.port = {
        postMessage(message) {
          messages.push(message);
          if (message.preparing) queueMicrotask(() => listener({ data: { type: 'midiPrepared', generation: message.generation } }));
        },
        addEventListener(_type, callback) { listener = callback; }, removeEventListener() {}, start() {}
      };
      audioManager.storeSfzRuntimeCheckpoints = () => true;
      audioManager._wasmAssetMembershipByNode = new Map([[audioManager.workletNode, new Map()]]);
      try {
        assert.equal(await manager.loadTrack(track, 0), true);
        assert.equal(await manager.play(), true);
        const naturalTail = timing === 'before' && ['pause', 'none'].includes(command);
        if (naturalTail) {
          manager.midiNaturalTail = true;
          await manager.stop({ preserveMidiTail: true });
        }
        const position = naturalTail ? 0 : .143;
        const capture = manager.prepareMidiGraphReset();
        const generation = manager.midiGeneration;
        listener({ data: { type: 'midiPauseReady', generation, position } });
        listener({ data: { type: 'midiCheckpoints', generation, position, checkpoints: [] } });
        await capture;
        assert.equal(manager.midiCheckpointAvailable, true);
        const transportCommand = () => command === 'seek' ? manager.seek(.3)
          : manager[command === 'pause active' ? 'pause' : command]();
        let pendingCommand;
        if (timing === 'before' && ['seek', 'stop', 'pause', 'pause active'].includes(command)) {
          pendingCommand = transportCommand();
          if (command === 'seek') {
            assert.ok(manager.midiPreparation);
            assert.equal(manager.getCurrentMidiTime(), position, 'seek target is not published during preparation');
          } else await pendingCommand;
        }
        let release, entered;
        const ready = new Promise(resolve => { entered = resolve; });
        const pending = new Promise(resolve => { release = resolve; });
        const prepare = manager.prepareTrackTransitionRequest.bind(manager);
        manager.prepareTrackTransitionRequest = async (...args) => {
          const result = await prepare(...args);
          entered();
          await pending;
          return result;
        };
        const replacement = createAudioContext(calls, { currentTime: 40 });
        replacement.createBuffer = createBuffer;
        const restoreState = command.startsWith('restore')
          ? { currentTrackPosition: command === 'restore' ? .31 : position, isPlaying: false, isPaused: true, isStopped: false } : null;
        const rebind = manager.rebindCurrentPlayback({ stopCurrentFirst: true, newAudioContext: replacement, restoreState });
        await ready;
        if (timing === 'during') await transportCommand();
        const firstNewMessage = messages.length;
        release();
        await rebind;
        await pendingCommand;
        const expected = restoreState?.currentTrackPosition ?? (command === 'stop' ? 0 : command === 'seek' ? .3 : position);
        assert.equal(manager.getCurrentMidiTime(), expected);
        assert.equal(state.currentTrackPosition, expected);
        assert.equal(state.isStopped, command === 'stop' || command === 'none');
        assert.equal(state.isPlaying, command === 'seek');
        assert.equal(messages.slice(firstNewMessage).some(message => message.type === 'midiStart'), command === 'seek' || command === 'none');
        if (command === 'none') {
          assert.ok(messages.slice(firstNewMessage).some(message => message.mode === 'resume'));
          assert.equal(manager.midiNaturalTail, true);
        } else if (command === 'restore matching' || command === 'pause active') {
          assert.equal(manager.midiCheckpointAvailable, true);
          assert.equal(manager.midiCheckpointPosition, position);
          assert.equal(state.isPaused, true);
        } else if (command !== 'pause') {
          assert.equal(manager.midiCheckpointAvailable, false);
          assert.ok(messages.slice(firstNewMessage).some(message =>
            message.type === 'midiTransport' && message.mode === 'reset' && message.position === expected));
        }
      } finally { manager.disconnect(); }
    });
  });
});

test('MIDI seek freezes until every worklet prepares its history and Stop or a newer seek cancels the wait', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const { manager, state, audioManager, audioContext } = createHarness({ calls,
      state: { playbackMode: 'midi', isPlaying: true, isStopped: false } });
    const messages = [], listeners = [], preparationNodes = new Map(), preparationWaiters = new Map();
    const waitForPreparationTransport = generation => {
      if (preparationNodes.get(generation)?.size === 2) return Promise.resolve();
      return new Promise(resolve => preparationWaiters.set(generation, resolve));
    };
    const nodes = [0, 1].map(index => ({ port: {
      postMessage(message) {
        messages.push({ index, message });
        if (message.type === 'midiTransport' && message.preparing) {
          const sent = preparationNodes.get(message.generation) ?? new Set();
          sent.add(index);
          preparationNodes.set(message.generation, sent);
          if (sent.size === 2) {
            preparationWaiters.get(message.generation)?.();
            preparationWaiters.delete(message.generation);
          }
        }
      },
      addEventListener(_type, listener) { listeners[index] = listener; },
      removeEventListener() {}, start() {}
    } }));
    audioManager.workletNode = nodes[0];
    audioManager._getActiveDspWorklets = () => new Set(nodes);
    audioManager._isActiveDspWorklet = node => nodes.includes(node);
    class SoundFontPlayerPlugin {}
    audioManager._wasmAssetMembershipByNode = new Map(nodes.map((node, index) => [node,
      new Map([[index + 1, Object.assign(new SoundFontPlayerPlugin(), { id: index + 1, sf: 'ready', enabled: true })]])]));
    audioManager.getEffectiveActiveWasmAssetSnapshot = () => ({ ready: true });
    manager.midiTimeline = { events: [], duration: 100 };
    manager.midiPlaying = true;
    manager.midiPosition = 0;
    manager.midiAnchorTime = audioContext.currentTime;
    manager.midiSpeed = 1;
    manager.midiSource = createNode(calls, 'midiSource');
    manager.stagePlaybackActivation = async () => null;
    manager.ensurePipelineSourceConnected = () => true;
    manager.setPrivatePipelineSourceMuted = () => true;
    try {
      let settled = false;
      const first = manager.seekMidi(80).then(() => { settled = true; });
      const generation = manager.midiGeneration;
      assert.equal(manager.getCurrentMidiTime(), 0, 'context preparation has not installed the seek yet');
      await waitForPreparationTransport(generation);
      assert.equal(typeof listeners[0], 'function');
      assert.equal(typeof listeners[1], 'function');
      audioContext.currentTime += 2;
      assert.equal(manager.getCurrentMidiTime(), 80);
      listeners[0]({ data: { type: 'midiPrepared', generation } });
      await flushMicrotasks();
      assert.equal(settled, false);
      assert.equal(messages.some(value => value.message.type === 'midiStart'), false);
      listeners[1]({ data: { type: 'midiPrepared', generation } });
      await first;
      assert.equal(state.isPlaying, true);
      assert.equal(messages.filter(value => value.message.type === 'midiStart').length, 2);
      assert.ok(messages.filter(value => value.message.type === 'midiStart').every(({ message }) =>
        message.harmonySeek === true && message.delayFrames === Math.round(.02 * audioContext.sampleRate)));
      assert.equal(messages.some(({ message }) => message.type === 'streamBoundary' && Object.hasOwn(message, 'harmonyFrame')), false,
        'a playing seek submits its harmony reset only with the accepted MIDI start');
      assert.equal(messages.some(({ message }) => message.type === 'midiTransport' && message.preparing && message.harmonySeek), false,
        'history preparation must not reserve the harmony reset');
      assert.equal(manager.midiGeneration, generation);
      assert.equal(manager.getCurrentMidiTime(), 80);
      const oldSeek = manager.seekMidi(70);
      const oldGeneration = manager.midiGeneration;
      const latestSeek = manager.seekMidi(60);
      const latest = manager.midiGeneration;
      assert.equal(manager.getCurrentMidiTime(), 80);
      await waitForPreparationTransport(latest);
      listeners[0]({ data: { type: 'midiPrepared', generation: oldGeneration } });
      await flushMicrotasks();
      assert.equal(messages.filter(value => value.message.type === 'midiStart').length, 2);
      assert.equal(manager.getCurrentMidiTime(), 60);
      listeners[0]({ data: { type: 'midiPrepared', generation: latest } });
      await flushMicrotasks();
      assert.equal(messages.filter(value => value.message.type === 'midiStart').length, 2);
      listeners[1]({ data: { type: 'midiPrepared', generation: latest } });
      await Promise.all([oldSeek, latestSeek]);
      assert.equal(state.isPlaying, true);
      assert.equal(manager.getCurrentMidiTime(), 60);
      const canceled = manager.seekMidi(50);
      const canceledGeneration = manager.midiGeneration;
      await waitForPreparationTransport(canceledGeneration);
      await manager.stop();
      await canceled;
      for (const listener of listeners) listener({ data: { type: 'midiPrepared', generation: canceledGeneration } });
      assert.equal(manager.midiPreparation, null);
      assert.equal(manager.midiPlaying, false);
      assert.equal(manager.getCurrentMidiTime(), 0);
      assert.equal(messages.filter(value => value.message.type === 'midiStart').length, 4);
      assert.equal(messages.at(-1).message.type, 'midiTransport');
      assert.equal(messages.some(({ message }) => message.generation === oldGeneration && message.harmonySeek), false);
      assert.equal(messages.some(({ message }) => message.generation === canceledGeneration && message.harmonySeek), false);

      const stopped = messages.length;
      await manager.seekMidi(40);
      const stoppedSeek = messages.slice(stopped).filter(({ message }) => message.type === 'midiTransport');
      assert.equal(stoppedSeek.length, 2);
      assert.ok(stoppedSeek.every(({ message }) => message.harmonySeek === true && !message.playing));
      const resumed = messages.length;
      manager.startPreparedMidiTransport();
      const resumedStart = messages.slice(resumed).filter(({ message }) => message.type === 'midiStart');
      assert.equal(resumedStart.length, 2);
      assert.ok(resumedStart.every(({ message }) => !message.harmonySeek), 'ordinary resume after a stopped seek does not reserve harmony again');
    } finally { manager.disconnect(); }
  });
});


test('MIDI live preflight observes actual B availability without waiting or consulting the selected pipeline', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    class SoundFontPlayerPlugin {}
    const plugin = Object.assign(new SoundFontPlayerPlugin(), { id: 7, enabled: true, sf: 'selected' });
    const secondary = { port: {} };
    const { manager, audioManager } = createHarness({ calls });
    audioManager.getCurrentPipeline = () => [];
    audioManager._getActiveDspWorklets = () => [secondary];
    audioManager._isActiveDspWorklet = node => node === secondary;
    audioManager._wasmAssetMembershipByNode = new Map([[secondary, new Map([[plugin.id, plugin]])]]);
    let ready = false;
    audioManager.getEffectiveActiveWasmAssetSnapshot = (candidate, slots, options) => {
      assert.equal(candidate, plugin);
      assert.deepEqual(slots, [0]);
      assert.equal(options.primaryWorklet, secondary);
      return { ready };
    };
    audioManager.waitForEffectiveActiveWasmAssets = () => assert.fail('Missing live sound cannot block MIDI');
    try {
      assert.equal(await manager.prepareMidiInstruments(), true);
      assert.equal(manager.midiHasInstruments, false);
      ready = true;
      assert.equal(await manager.prepareMidiInstruments(), true);
      assert.equal(manager.midiHasInstruments, true);
    } finally { manager.disconnect(); }
  });
});


test('MIDI establishes fresh full processing before preparing held-note history for resume', async () => {
  await withAudioContextGlobals({}, async ({ calls }) => {
    const { manager, audioManager } = createHarness({ calls,
      state: { playbackMode: 'midi', isPaused: true, isStopped: false } });
    let listener;
    const order = [];
    audioManager.workletNode.port = { start() {}, removeEventListener() {},
      addEventListener(_type, callback) { listener = callback; },
      postMessage(message) { if (message.type === 'midiTransport' && message.preparing) order.push('prepare'); }
    };
    manager.midiTimeline = { events: [], duration: 100 };
    manager.midiSource = createNode(calls, 'midiSource');
    manager.midiPosition = 80;
    manager.midiGeneration = 1;
    class SoundFontPlayerPlugin {}
    const plugin = Object.assign(new SoundFontPlayerPlugin(), { id: 7, sf: 'ready', enabled: true });
    audioManager._getActiveDspWorklets = () => [audioManager.workletNode];
    audioManager._isActiveDspWorklet = node => node === audioManager.workletNode;
    audioManager._wasmAssetMembershipByNode = new Map([[audioManager.workletNode, new Map([[7, plugin]])]]);
    audioManager.getEffectiveActiveWasmAssetSnapshot = () => ({ ready: true });
    manager.stagePlaybackActivation = async () => { order.push('fresh-full-process'); return null; };
    manager.ensurePipelineSourceConnected = () => true;
    manager.setPrivatePipelineSourceMuted = () => true;
    try {
      const resumed = manager.playMidi();
      await flushMicrotasks();
      assert.deepEqual(order, ['fresh-full-process', 'prepare']);
      const generation = manager.midiGeneration;
      listener({ data: { type: 'midiPrepared', generation: generation - 1 } });
      assert.equal(manager.midiPlaying, false, 'an old initial-play acknowledgement cannot start the replacement');
      listener({ data: { type: 'midiPrepared', generation: manager.midiGeneration } });
      assert.equal(await resumed, true);
      await flushMicrotasks();
      assert.equal(manager.midiPlaying, true);
      assert.equal(manager.getCurrentMidiTime(), 80);
    } finally { manager.disconnect(); }
  });
});
