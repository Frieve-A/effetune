import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { setIOSAudioInput } from '../../js/ios/audio-session.js';
import { IOSBridge, IOS_ORIGIN, isIOSHost } from '../../js/ios/bridge.js';
import { IOSPluginHost } from '../../js/ios/plugin-host.js';
import { IOSAudioEngine } from '../../js/ios/audio-engine.js';
import { IOSAudioManager } from '../../js/ios/audio-manager.js';
import { setWebPowerSettingsApplyHandler } from '../../js/electron/webSettingsStorage.js';
import { openDsdRangeSource } from '../../js/ui/audio-player/dsd-source.js';
import { AudioContextManager } from '../../js/ui/audio-player/audio-context-manager.js';
import { exportAndroidFile } from '../../js/android/file-downloads.js';
import { AndroidLibraryFilesystem } from '../../js/android/library-filesystem.js';
import { AndroidDocumentFile, forwardAndroidDocumentRequest } from '../../js/android/library-io.js';
import { requestAndroidMidiAccess } from '../../js/android/midi.js';
import { registerServiceWorker } from '../../js/app-bootstrap.js';
import { choosePlaybackMode, normalizePlaybackSourceDescriptor } from '../../js/ui/audio-player/playback-source-policy.js';
import { snapshotPlaybackSessionQueue } from '../../js/ui/audio-player/playback-session.js';
import { createPluginProcessorHost, runRenderRequest } from '../../js/pipeline-analyzer/analysis-worker.js';
import { buildPipelineProcessingSnapshot } from '../../js/pipeline-analyzer/pipeline-snapshot.js';
import { PipelineWorkletSync } from '../../js/ui/pipeline/pipeline-worklet-sync.js';
import { linkSampleProviders } from '../../js/pipeline-analyzer/render-request.js';
import { createSf2RuntimeFixture } from '../helpers/sf2-runtime-fixture.mjs';
import { loadAudioWorkletArtifacts } from '../helpers/audio-worklet-artifacts.mjs';
import { instantiateDspBinding } from '../../js/audio/dsp-engine-binding.js';
import { DSP_PARAM_PACKERS } from '../../js/audio/dsp-params.generated.js';
import { materializeAcceptanceAsset } from '../helpers/sfz-native-acceptance.mjs';
import { getBrowserAPI } from '../../js/browser/platform.js';
import { BrowserMidiSource } from '../../js/browser/browser-midi-source.js';
import { audioManagerLiveMidiMethods } from '../../js/audio/audio-manager-live-midi.js';
import { withGlobals } from '../helpers/global-test-utils.mjs';
import { createFakeDocument } from '../helpers/fake-dom.mjs';
import { bindNumberInput } from '../../js/ui/range-fill.js';
import { enableStandardSelect } from '../../js/ui/standard-select.js';

const URI = 'content://effetune-ios/tree/08B7CE3A-C810-497D-B06B-E8E759653F3E/document/YQ==';
const MUSIC = { uri: URI, size: 700 * 1024 * 1024, name: 'Music.m4a', mimeType: 'audio/mp4' };

function makeWindow(handler = () => ({})) {
    return Object.assign(new EventTarget(), {
        location: new URL(`${IOS_ORIGIN}/effetune.html`),
        webkit: { messageHandlers: { effetuneIOS: { postMessage: ({ command, payload }) => handler(command, payload) } } }
    });
}

function sendEvent(windowRef, event, data) {
    windowRef.dispatchEvent(new CustomEvent('effetune-ios', { detail: { event, data } }));
}

test('mobile select taps focus only outside the iOS host and pans or cancellations leave focus alone', async () => {
    for (const iosHost of [false, true]) {
        const doc = createFakeDocument();
        doc.defaultView = iosHost ? makeWindow() : new EventTarget();
        doc.defaultView.MutationObserver = class {};
        doc.body.classList.contains = name => name === 'layout-mobile';
        doc.body.getBoundingClientRect = () => ({});
        doc.activeElement = doc.body;
        const select = doc.createElement('select');
        select.dataset = {};
        select.closest = name => name === 'select' ? select : null;
        doc.body.appendChild(select);
        enableStandardSelect(select);
        const pointer = async (type, x = 0) => {
            const event = {
                target: select, button: 0, pointerType: 'touch', pointerId: 1, clientX: x, clientY: 0,
                defaultPrevented: false,
                preventDefault() { this.defaultPrevented = true; }
            };
            await doc.dispatchEvent(`pointer${type}`, event);
            return event.defaultPrevented;
        };

        assert.equal(await pointer('down'), true);
        assert.equal(await pointer('move', 20), false);
        assert.equal(await pointer('up'), false);
        assert.equal(doc.activeElement, doc.body);

        assert.equal(await pointer('down'), true);
        assert.equal(await pointer('cancel'), false);
        assert.equal(await pointer('up'), false);
        assert.equal(doc.activeElement, doc.body);

        assert.equal(await pointer('down'), true);
        assert.equal(doc.activeElement, doc.body);
        assert.equal(await pointer('up'), true);
        assert.equal(doc.activeElement, iosHost ? doc.body : select);
    }
});

test('Core Audio opens the selected microphone and binds only the latest network port when DSP becomes ready', { timeout: 3000 }, async t => {
    const messages = [];
    const ack = Promise.withResolvers();
    let permissionRequests = 0;
    let sessionId;
    const win = makeWindow((command, payload) => {
        if (command === 'engine.start') {
            assert.equal(payload.backend, 'coreaudio');
            sessionId = payload.id;
        }
        if (command === 'engine.microphonePermission') {
            permissionRequests++;
            return { granted: true };
        }
        if (command === 'engine.send') {
            assert.equal(payload.id, sessionId);
            const message = payload.message;
            messages.push(message);
            if (message.type === 'openSession') emit({ type: 'sessionState', state: 'open',
                inputChannels: 1, outputChannels: 2, width: 2, sampleRate: 48000 });
            if (message.type === 'startStream') emit({ type: 'sessionState', state: 'running' });
            if (message.type === 'stopStream') emit({ type: 'sessionState', state: 'stopped' });
            if (message.type === 'setOutputDelay') {
                const { branch, endpointEpoch, requestId, samples } = message;
                emit({ type: 'outputDelaySet', branch, endpointEpoch, requestId, samples });
            }
            if (message.type === 'pcm-ack') ack.resolve(message);
        }
        return {};
    });
    const emit = (message, kind = 'control', attachment) =>
        sendEvent(win, 'engine.frame', { id: sessionId, message, kind, attachment });
    class FeedTap {
        port = { postMessage() {} };
        connect() {}
    }
    const audioSession = { type: 'auto' };
    await withGlobals({ window: win, navigator: { audioSession }, AudioWorkletNode: FeedTap }, async () => {
        const engine = new IOSAudioEngine(new IOSBridge(win));
        const manager = new IOSAudioManager(undefined, { engine });
        t.after(() => setWebPowerSettingsApplyHandler(null));
        t.after(() => engine.stop());
        manager.contextManager.initAudioContext = async function () {
            this.audioContext = { sampleRate: 48000, state: 'suspended', audioWorklet: { async addModule() {} },
                createMediaStreamDestination: () => ({}) };
        };
        const preferences = { inputDeviceId: 'usb-mic', iosAudioDriver: 'coreaudio' };
        assert.equal(manager.processingContextState, 'unavailable');
        assert.equal(await manager.initAudio(preferences), '');
        assert.equal(audioSession.type, 'ambient');
        assert.equal(permissionRequests, 1);
        assert.equal(manager.preferences.iosAudioDriver, preferences.iosAudioDriver);
        assert.equal(messages.find(message => message.type === 'openSession').inputDeviceId, 'usb-mic');
        assert.equal(manager.ioManager.getInputSnapshot().state, 'live');
        assert.equal(await manager.contextManager.resumeForPowerPolicy(), true);
        assert.equal(manager.processingContextState, 'running');
        assert.equal(await manager.contextManager.suspendForPowerPolicy(), true);
        assert.equal(manager.processingContextState, 'suspended');

        const first = new MessageChannel(), replacement = new MessageChannel();
        t.after(() => { first.port2.close(); replacement.port2.close(); });
        const retired = once(first.port2, 'close');
        first.port2.ref();
        manager.setNetworkOutputPort(first.port1);
        manager.setNetworkOutputPort(replacement.port1);
        await retired;
        assert.equal(messages.some(message => message.type === 'setNetworkOutputPort'), false);
        assert.equal(manager.supportsNativeAudioUnits, false);
        const attached = manager.waitFor('dspReady', () => true);
        emit({ type: 'dspReady', endpointEpoch: 73, iosAudioUnits: true, kernels: [] });
        await attached;
        assert.equal(manager.supportsNativeAudioUnits, true);
        const packet = once(replacement.port2, 'message');
        const timing = { sourceEpoch: 8, sourceFrame: 1024 };
        const samples = new Int16Array(4096);
        samples.set([1234, -5678]);
        emit({ type: 'pcm', ...timing }, 'network', Buffer.from(samples.buffer).toString('base64'));
        const [received] = await packet;
        assert.deepEqual(received, { type: 'pcm', ...timing, data: samples.buffer });
        replacement.port2.postMessage({ type: 'pcm-ack', ...timing });
        assert.deepEqual(await ack.promise, { type: 'pcm-ack', ...timing, endpointEpoch: 73 });
        assert.deepEqual(messages.filter(message => message.type === 'setNetworkOutputPort'),
            [{ type: 'setNetworkOutputPort', attached: true, endpointEpoch: 73 }]);
        const closed = once(replacement.port2, 'close');
        replacement.port2.ref();
        await engine.stop();
        await closed;
    });
});

test('leaving an iOS audio page while the host is starting retires the same engine after startup', { timeout: 1000 }, async () => {
    let startEngine;
    let stopEngine;
    let releaseStartup;
    const started = new Promise(resolve => { startEngine = resolve; });
    const stopped = new Promise(resolve => { stopEngine = resolve; });
    const events = [];
    const engine = new IOSAudioEngine({ on: () => () => {}, async request(command, { id }) {
        events.push([command, id]);
        if (command === 'engine.start') {
            await new Promise(resolve => { releaseStartup = resolve; startEngine(id); });
        } else if (command === 'engine.stop') stopEngine(id);
        return {};
    } });
    const lifetime = new AbortController();
    const ready = engine.connect('coreaudio', { signal: lifetime.signal });
    const id = await started;
    lifetime.abort();
    assert.deepEqual(events, [['engine.start', id]]);
    releaseStartup();
    await assert.rejects(ready, { name: 'AbortError' });
    assert.equal(await stopped, id);
    assert.deepEqual(events, [['engine.start', id], ['engine.stop', id]]);
});

test('iOS retries a denied local media range once after restoring the bundle session', async () => {
    const commands = [];
    const ranges = [];
    const window = makeWindow(command => { commands.push(command); });
    const fetch = async (_, { headers }) => {
        ranges.push(headers.Range);
        if (ranges.length !== 2) return new Response(null, { status: 403 });
        assert.deepEqual(commands, ['bundle.restoreSession']);
        return new Response(new Uint8Array(1), { status: 206, headers: { 'Content-Range': 'bytes 0-0/32' } });
    };
    await withGlobals({ window, fetch }, async () => {
        const source = await openDsdRangeSource({ mediaSource: new AndroidDocumentFile(MUSIC).mediaSource });
        try {
            await assert.rejects(source.read(1, 2), { code: 'DSD_RANGE' });
            assert.deepEqual(ranges, ['bytes=0-0', 'bytes=0-0', 'bytes=1-2', 'bytes=1-2']);
            await assert.rejects(openDsdRangeSource({ path: 'https://example.test/music.dsf' }), { code: 'DSD_RANGE' });
            assert.deepEqual(commands, ['bundle.restoreSession', 'bundle.restoreSession']);
            assert.equal(ranges.length, 5);
        } finally { await source.dispose(); }
    });
});

test('Core Audio plays decoded iOS Files and paired media over the native file stream with gapless off', async () => {
    const prepared = [];
    const requests = [];
    const stages = new Map();
    const releases = new Set();
    const manager = Object.assign(Object.create(AudioContextManager.prototype), {
        audioManager: { isIOSCoreAudio: true, filePlayback: { available: true } },
        audioPlayer: { audioContext: { sampleRate: 48000, state: 'running' } },
        canonicalRollingSourceSnapshots: new WeakMap(),
        isGaplessPlaybackEnabled: () => false,
        hasPendingRollingCleanup: () => false,
        isMidiTrack: () => false,
        disposeRollingTransport: async () => {},
        createRollingPcmTransport(role, owner, reacquire, channels, direct) {
            assert.equal(direct, true);
            const transport = { async prepare(snapshot) {
                prepared.push(snapshot);
                const lifetime = new AbortController();
                const ready = snapshot.createRangeReader(lifetime.signal);
                if (snapshot.track.name === 'Canceled download') queueMicrotask(() => lifetime.abort());
                const reader = await ready;
                assert.equal(reader.size, ['UPnP track', 'Subsonic track', 'Chunked track'].includes(snapshot.track.name) ? 8192 : 4096);
                if (snapshot.track.name === 'Chunked track') {
                    const seekReader = await snapshot.createRangeReader();
                    const stage = stages.get('whole-file:null');
                    assert.equal(seekReader.size, reader.size);
                    await reader.dispose();
                    assert.equal(releases.has(stage), false, 'an overlapping seek keeps the staged media');
                    await seekReader.dispose();
                    assert.equal(releases.has(stage), true);
                } else await reader.dispose();
                return { sampleRate: 48000, channelCount: 2, durationSec: 1,
                    codec: snapshot.track.name.endsWith('.wav') ? 'pcm-s16' : 'mp3', decoderConfigVerified: true };
            } };
            return transport;
        }
    });
    const fetch = async (url, { headers, keepalive, signal }) => {
        const source = new URL(url);
        const pcm = source.searchParams.get('pcm');
        const id = source.searchParams.get('id');
        const stage = source.searchParams.get('stage');
        if (source.searchParams.has('release')) {
            assert.ok(keepalive);
            releases.add(stage);
            return new Response(null, { status: 204 });
        }
        if (source.pathname !== '/media') {
            assert.match(stage, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
            const key = `${id}:${source.searchParams.get('format')}`;
            if (stages.has(key)) assert.equal(stage, stages.get(key));
            else stages.set(key, stage);
        }
        requests.push([source.pathname, headers.Range, pcm]);
        if (id === 'expired') return new Response(null, { status: 404 });
        if (id === 'canceled') return new Promise((resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        const wide = ['server-flac', 'flac-with-tag'].includes(id);
        const data = new TextEncoder().encode(id === 'server-flac' ? 'fLaC' : id === 'flac-with-tag' ? 'ID3\0' : 'RIFF');
        const [start, end] = headers.Range.slice(6).split('-').map(Number);
        return new Response(data.subarray(start, end + 1), { status: 206, headers: {
            'Content-Range': `bytes ${start}-${end}/${(pcm && wide) || id === 'whole-file' ? 8192 : 4096}`,
            'Content-Type': id === 'flac-with-tag' && !pcm ? 'audio/flac' : 'application/octet-stream'
        } });
    };
    await withGlobals({ window: makeWindow(), fetch, Worker: class {} }, async () => {
        const file = new AndroidDocumentFile({ ...MUSIC, name: 'stereo.wav', size: 4096 });
        const filesTrack = { file, name: file.name };
        const flacFile = new AndroidDocumentFile({ ...MUSIC, name: 'stereo.flac', size: 4096 });
        const cue = { file: flacFile, name: 'Track 2', startFrame: 75, endFrame: 150, durationSec: 1 };
        const upnpFlac = { name: 'UPnP track', mediaSource: `${IOS_ORIGIN}/upnp-media?id=server-flac` };
        const subsonicFlac = { name: 'Subsonic track', mediaSource: `${IOS_ORIGIN}/subsonic/stream?source=grant&id=flac-with-tag&format=raw` };
        const transcoded = { name: 'transcoded.flac', mediaSource: `${IOS_ORIGIN}/subsonic/stream?source=grant&id=track&format=raw` };
        const explicitTranscode = { name: 'stream.flac', mediaSource: `${IOS_ORIGIN}/subsonic/stream?source=grant&id=track&format=mp3` };
        const chunked = { name: 'Chunked track', mediaSource: `${IOS_ORIGIN}/upnp-media?id=whole-file` };
        for (const track of [filesTrack, cue, upnpFlac, subsonicFlac, transcoded, explicitTranscode, chunked]) {
            const descriptor = manager.createPlaybackSourceDescriptor(track);
            const record = await manager.preparePlaybackDecisionRecord(track, descriptor);
            assert.equal(record.committedMode, 'rolling');
            assert.equal(record.iosDirectFile, true);
        }
        for (const [id, name] of [['expired', 'Expired grant'], ['canceled', 'Canceled download']]) {
            const track = { name, mediaSource: `${IOS_ORIGIN}/upnp-media?id=${id}` };
            const descriptor = manager.createPlaybackSourceDescriptor(track);
            const record = await manager.preparePlaybackDecisionRecord(track, descriptor);
            assert.equal(record.committedMode, 'unavailable');
            assert.equal(record.decision.allowMediaFallback, false);
        }
        manager.rollingLegacyFallbackLock = true;
        assert.equal(manager.createPlaybackDecisionRecord(chunked, manager.createPlaybackSourceDescriptor(chunked)).iosDirectFile, true);
    });
    assert.equal(prepared[0].blob, null, 'a Files grant is supplied through Range and is never cloned as a Blob');
    assert.deepEqual(prepared[1].playbackRegion, { startFrame: 75, endFrame: 150, durationSec: 1 });
    assert.deepEqual(requests, [['/media', 'bytes=0-0', null], ['/media', 'bytes=0-0', '1'],
        ['/upnp-media', 'bytes=0-0', null], ['/upnp-media', 'bytes=0-3', null], ['/upnp-media', 'bytes=0-0', '1'],
        ['/subsonic/stream', 'bytes=0-0', null], ['/subsonic/stream', 'bytes=0-3', null], ['/subsonic/stream', 'bytes=0-0', '1'],
        ['/subsonic/stream', 'bytes=0-0', null], ['/subsonic/stream', 'bytes=0-3', null], ['/subsonic/stream', 'bytes=0-0', null],
        ['/upnp-media', 'bytes=0-0', null], ['/upnp-media', 'bytes=0-3', null],
        ['/upnp-media', 'bytes=0-0', null], ['/upnp-media', 'bytes=0-3', null],
        ['/upnp-media', 'bytes=0-0', null], ['/upnp-media', 'bytes=0-0', null]]);
    assert.deepEqual(releases, new Set(stages.values()));
});

test('native file volume and transition gates remain bookkeeping sources for Core Audio', () => {
    const makeNode = () => ({ gain: { value: 1 }, connect() {} });
    const connected = [];
    const manager = Object.assign(Object.create(AudioContextManager.prototype), {
        audioManager: { connectSourceToPipeline(node) { connected.push(node); return true; } },
        audioPlayer: { audioContext: { createGain: makeNode } },
        privatePipelineSourceGates: new WeakMap(), playerVolumeGains: new WeakMap(),
        playbackStereoFloors: new WeakMap(), playerVolumeTracks: new WeakMap(), playerVolumeNodes: new Set(),
        getCurrentState: () => ({}), getPlayerGain: () => 1
    });
    const nativeSource = Object.assign(makeNode(), { nativeFileSource: true });
    assert.equal(manager.preparePlaybackSource(nativeSource).nativeFileSource, true);
    assert.equal(manager.connectPrivatePipelineSource(nativeSource), true);
    assert.equal(connected[0], manager.getPipelineSourceNode(nativeSource));
    assert.equal(connected[0].nativeFileSource, true);

    const mediaSource = makeNode();
    assert.equal(manager.connectPrivatePipelineSource(mediaSource), true);
    assert.equal(connected[1].nativeFileSource, undefined);
});

test('iOS host requires the app page and bridge, and normalizes cancellation', async () => {
    const windowRef = makeWindow(command => command === 'documents.pick' ? Promise.reject('cancelled') : { ok: true });
    assert.equal(isIOSHost(windowRef), true);
    assert.equal(isIOSHost({ ...windowRef, location: new URL(`${IOS_ORIGIN}/features/room-tuning/room-tuning.html`) }), true);
    assert.equal(isIOSHost({ ...windowRef, location: new URL(`${IOS_ORIGIN}/remote.html`) }), false);
    assert.equal(isIOSHost({ ...windowRef, location: new URL('https://effetune.frieve.com/effetune.html') }), false);
    assert.equal(isIOSHost({ location: windowRef.location }), false);
    const bridge = new IOSBridge(windowRef);
    assert.deepEqual(await bridge.request('snapshot'), { ok: true });
    await assert.rejects(bridge.request('documents.pick'), { name: 'AbortError', code: 'cancelled' });
    const received = [];
    const unsubscribe = bridge.on('audio.routeChanged', data => received.push(data));
    sendEvent(windowRef, 'shared-document', { skip: true });
    sendEvent(windowRef, 'audio.routeChanged', { outputs: [] });
    unsubscribe();
    sendEvent(windowRef, 'audio.routeChanged', { skip: true });
    assert.deepEqual(received, [{ outputs: [] }]);

    let registered = false;
    windowRef.navigator = { serviceWorker: { register() { registered = true; } } };
    registerServiceWorker(windowRef);
    assert.equal(windowRef.webUpdateManager, undefined);
    assert.equal(registered, false);
});

test('iOS AU catalog listeners receive a complete updated catalog until unsubscribed', () => {
    const win = makeWindow();
    const host = new IOSPluginHost(win);
    const snapshots = [];
    const stop = host.onCatalogChanged(catalog => snapshots.push(catalog));
    const catalog = { classes: [{ cid: '0123456789ABCDEF01234567', format: 'au', name: 'New Audio Unit' }],
        scanning: false, failures: [] };
    sendEvent(win, 'au.catalogChanged', catalog);
    stop();
    sendEvent(win, 'au.catalogChanged', { classes: [] });
    assert.deepEqual(snapshots, [catalog]);
});

test('only the Electron browser capability opens the built-in browser', () => {
    const desktopBrowser = { prepareCapture() {} };
    assert.equal(getBrowserAPI(makeWindow()), null);
    assert.equal(getBrowserAPI({}), null);
    assert.equal(getBrowserAPI({ electronAPI: { browser: desktopBrowser } }), desktopBrowser);
});

test('iOS releases the capture category even when a preferred route became unavailable', async () => {
    const commands = [];
    const windowRef = makeWindow((command, payload) => {
        commands.push([command, payload]);
        if (payload.id === 'removed') throw 'channels';
        return {};
    });
    await assert.rejects(setIOSAudioInput('removed', windowRef), { code: 'channels' });
    await setIOSAudioInput(null, windowRef);
    await Promise.all([setIOSAudioInput('default', windowRef), setIOSAudioInput('default', windowRef)]);
    assert.deepEqual(commands, [
        ['audio.configure', { input: true }], ['audio.selectInput', { id: 'removed' }],
        ['audio.configure', { input: false }], ['audio.configure', { input: true }], ['audio.selectInput', { id: 'default' }]
    ]);
});

test('iOS document grants stream through the host, cross catalog clones and persist in playback sessions', async t => {
    const calls = [];
    t.mock.method(globalThis, 'fetch', () => { throw new Error('A small document range should use the host'); });
    const previousWindow = globalThis.window;
    globalThis.window = makeWindow((command, payload) => {
        calls.push([command, payload]);
        return { data: 'AQID', eof: true };
    });
    t.after(() => { globalThis.window = previousWindow; });
    const file = new AndroidDocumentFile(MUSIC);
    const descriptor = normalizePlaybackSourceDescriptor({ file });
    assert.equal(choosePlaybackMode(descriptor).mode, 'media');
    const source = new URL(descriptor.mediaSource);
    assert.equal(source.origin, IOS_ORIGIN);
    assert.equal(source.pathname, '/media');
    assert.equal(source.searchParams.get('uri'), URI);
    assert.deepEqual(new Uint8Array(await file.slice(2, 5).arrayBuffer()), Uint8Array.of(1, 2, 3));
    const dto = await new Promise(resolve => assert.equal(forwardAndroidDocumentRequest({ postMessage: resolve }, {
        type: 'android-document-request', command: 'documents.stat', id: 'one', payload: { uri: URI }
    }), true));
    assert.equal(dto.ok, true);
    assert.deepEqual(calls, [['documents.read', { uri: URI, offset: 2, length: 3 }], ['documents.stat', { uri: URI }]]);
    const track = { file, name: file.name, entryInstanceId: 'track' };
    const [row] = snapshotPlaybackSessionQueue({ kind: 'materialized' }, [track], [track]);
    assert.deepEqual(row.track, { path: URI, name: 'Music.m4a', fileName: 'Music.m4a', mimeType: 'audio/mp4',
        lastModified: 0, byteLength: MUSIC.size });
});

test('Core MIDI access forwards messages, sends bytes and closes renderer-owned ports', async () => {
    const commands = [];
    const windowRef = makeWindow((command, payload) => {
        commands.push({ command, ...payload });
        if (command === 'midi.list') return { inputs: [{ id: 'i' }], outputs: [{ id: 'o', type: 'output' }] };
        return {};
    });
    const midi = await requestAndroidMidiAccess(new IOSBridge(windowRef), { closeInputs: true });
    const input = midi.inputs.get('i');
    const events = [];
    input.onmidimessage = message => events.push([...message.data]);
    sendEvent(windowRef, 'midi', { id: 'i', data: [144, 60, 90] });
    midi.outputs.get('o').send([128, 60, 0]);
    midi.close();
    sendEvent(windowRef, 'midi', { id: 'i', data: [144, 61, 90] });
    assert.deepEqual(events, [[144, 60, 90]]);
    assert.deepEqual(commands, [{ command: 'midi.list' }, { command: 'midi.open', id: 'i' },
        { command: 'midi.send', id: 'o', data: 'gDwA', delayMs: 0 },
        { command: 'midi.close', id: 'i' }, { command: 'midi.close', id: 'o' }]);
});

test('AUv3 keeps a fixed latency and falls back to time-aligned dry audio when a result is late', async () => {
    const globals = { Float32Array, ArrayBuffer };
    vm.runInNewContext(await readFile(new URL('../../plugins/ios-au-renderer.js', import.meta.url), 'utf8'), globals);
    const Unit = globals.IOSAudioUnitRenderer;
    const frames = Unit.frames;
    const requests = [];
    const unit = new Unit({ port: { postMessage: data => requests.push(data) }, id: 1, generation: 1,
        channels: 2, nativeLatency: 0 });
    const fill = sample => new Float32Array(frames * 2).fill(sample);
    const first = fill(1);
    unit.process(first, frames, 0);
    assert.equal(first[0], 0);
    assert.equal(first[frames], 0);
    const nativeOutput = fill(2);
    nativeOutput.fill(3, frames);
    unit.receive(0, nativeOutput.buffer);
    unit.process(fill(4), frames, frames);
    unit.process(fill(5), frames, 2 * frames);
    const wet = fill(6);
    unit.process(wet, frames, 3 * frames);
    assert.equal(wet[0], 2);
    assert.equal(wet[frames], 3);
    const dry = fill(7);
    unit.process(dry, frames, 4 * frames);
    assert.equal(dry[0], 4);
    assert.equal(dry[frames], 4);
    unit.receive(1, fill(90).buffer);
    const afterGap = fill(8);
    unit.process(afterGap, frames, 10 * frames);
    assert.equal(afterGap[0], 0);
    assert.deepEqual(requests.map(data => data.sequence), [0, 1, 2, 8]);
    assert.equal(unit.latency, 3 * frames);
});

test('Browser live MIDI reaches the current AU worklet generation and retired arrivals do not replay', async t => {
    const cid = '0123456789ABCDEF01234567';
    const rendered = [];
    const win = makeWindow((command, payload) => {
        if (command === 'au.open') return { latency: 0 };
        if (command === 'au.render') {
            rendered.push(payload);
            return { sequence: payload.sequence, data: payload.data };
        }
        return {};
    });
    const nativeHost = new IOSPluginHost(win);
    const IOSTestAu = class AuPlugin { static format = 'au'; };
    const plugin = Object.assign(new IOSTestAu(), { id: 1, cid, kd: 'inst', _stateRev: 0, getParameters: () => ({}) });
    const onPort = { postMessage: data => nativeHost.handleWorkletMessage(node, data) };
    const worklet = await createPluginProcessorHost(48000, 2, onPort);
    const node = { port: { postMessage: data => {
        if (data.type === 'iosAudioUnitPrepared' || data.type === 'iosAudioUnitRendered') onPort.onmessage({ data });
        else worklet.send(data);
    } } };
    const manager = Object.assign(Object.create(audioManagerLiveMidiMethods), {
        _getActiveDspWorklets: () => [node],
        _isActiveDspWorklet: candidate => candidate === node,
        _wasmAssetMembershipByNode: new Map([[node, new Map([[1, plugin]])]]),
        audioContext: { state: 'running', sampleRate: 48000, get currentTime() { return worklet.processor.currentFrame / 48000; } },
        pipeline: [plugin]
    });
    Object.assign(win, { audioManager: manager, workletNode: node, effetuneIOSPluginHost: nativeHost });
    const onWorklet = worklet.handleProcessorMessage.bind(worklet);
    worklet.handleProcessorMessage = (data, transfer) => {
        if (data.type?.startsWith('midiInput')) queueMicrotask(() => manager._handleLiveMidiInputMessage(node, data));
        return onWorklet(data, transfer);
    };
    const midi = new BrowserMidiSource(manager);
    t.after(() => { midi.dispose(); nativeHost.closeWorklet(node); });
    const receive = (...packets) => midi.receive({ events: packets.map(data => ({ data, delay: 0 })) });
    const setup = async () => {
        worklet.send({ type: 'updatePlugins', plugins: [{ type: 'AuPlugin', id: 1, enabled: true,
            iosAudioUnit: true, stateRev: plugin._stateRev, parameters: { cid, kd: 'inst' } }] });
        await worklet.waitForAudioUnits();
    };
    const render = async () => {
        for (let index = 0; index < 24; index++) await worklet.processZeroBlock(2);
        await worklet.waitForAudioUnits();
    };
    const events = instance => rendered.filter(payload => payload.instance === instance).flatMap(payload => payload.midi ?? []);
    await withGlobals({ window: win }, async () => {
        await setup();
        const original = nativeHost.worklets.get(node).get(1);
        receive([0x90, 60, 100], [0x80, 60, 0], [0xf0, 0x7e, 0x7f, 9, 1, 0xf7]);
        await render();
        assert.ok(events(original.instance).some(([, status, note]) => status === 0x90 && note === 60));
        assert.ok(events(original.instance).some(([, status, note]) => status === 0x80 && note === 60));
        assert.ok(events(original.instance).some(([, status, profile]) => status === 0 && profile === 1));

        let release;
        const clock = new Promise(resolve => { release = resolve; });
        manager.waitForNativeClock = () => clock;
        receive([0x90, 65, 100], [0x80, 65, 0]);
        plugin._stateRev++;
        await setup();
        const replacement = nativeHost.worklets.get(node).get(1);
        assert.ok(replacement.generation > original.generation);
        receive([0x90, 67, 100], [0x80, 67, 0]);
        release();
        await render();
        const notes = events(replacement.instance).filter(([, status]) => status === 0x90 || status === 0x80);
        assert.ok(notes.some(([, status, note]) => status === 0x90 && note === 67));
        assert.ok(notes.some(([, status, note]) => status === 0x80 && note === 67));
        assert.ok(!notes.some(([, , note]) => note === 65));
    });
});

test('Files releases the active directory snapshot when a scan stops between pages', async () => {
    const requests = [];
    const win = makeWindow((command, payload) => {
        assert.equal(command, 'documents.list');
        requests.push(payload);
        return { entries: [MUSIC], nextOffset: payload.offset + 1, listing: 'scan' };
    });
    await withGlobals({ window: win }, async () => {
        const files = new AndroidLibraryFilesystem({ rootHandle: { androidUri: URI } });
        const iterator = files.entries();
        await iterator.next();
        await iterator.next();
        await iterator.return();
    });
    assert.deepEqual(requests.map(p => [p.offset, p.listing, p.cancel]), [
        [0, undefined, undefined], [1, 'scan', false], [2, 'scan', true]
    ]);
});

test('cancelling during the final iOS export write discards the temporary file before sharing', async () => {
    const abort = new AbortController();
    const requests = [];
    const win = makeWindow((command, payload) => {
        if (command.startsWith('documents.')) requests.push(command);
        if (command === 'documents.pick') return { uri: URI, share: true };
        if (command === 'documents.write') abort.abort();
        if (command === 'documents.discardExport') assert.equal(payload.uri, URI);
        return {};
    });
    await withGlobals({ window: win }, async () => {
        await assert.rejects(exportAndroidFile(new Blob(['backup']), 'data.zip', key => key, { signal: abort.signal }),
            { name: 'AbortError' });
    });
    assert.deepEqual(requests, ['documents.pick', 'documents.write', 'documents.discardExport']);
});

test('Core Audio exchanges AU presets through Files and ignores a selection completed after plugin removal', async () => {
    const plugin = { id: 7, displayName: 'Filter / EQ', _running: true };
    const bytes = Buffer.from('<plist version="1.0"><dict><key>name</key><string>Filtré</string></dict></plist>');
    const requests = [], exports = [];
    const pickerOpened = Promise.withResolvers(), selection = Promise.withResolvers();
    const file = { uri: URI, name: 'Filter.aupreset' };
    let delaySelection = false;
    const win = makeWindow((command, payload) => {
        if (command === 'documents.pick') {
            if (payload.kind === 'export') exports.push(payload.name);
            else if (delaySelection) { pickerOpened.resolve(); return selection.promise; }
            return file;
        }
        if (command === 'documents.read') return { data: bytes.toString('base64'), eof: true };
        if (command === 'documents.write') exports.push(Buffer.from(payload.data, 'base64'));
        return {};
    });
    win.audioManager = { isIOSCoreAudio: true, pipeline: [plugin], async request(message, replyType, accepts) {
        requests.push(message.type);
        assert.equal(message.id, plugin.id);
        assert.equal(accepts({ requestId: message.requestId + 1 }), false);
        assert.equal(accepts({ requestId: message.requestId }), true);
        if (message.type === 'pluginHostPresetImport') {
            assert.equal(replyType, 'pluginHostPresetResult');
            assert.deepEqual(Buffer.from(message.attachment), bytes);
            return { ok: true };
        }
        assert.equal(replyType, 'pluginHostPresetData');
        return { ok: true, attachment: Uint8Array.from(bytes).buffer };
    } };
    await withGlobals({ window: win }, async () => {
        const host = new IOSPluginHost(win);
        await host.runPresetAction(plugin, 'importPreset');
        await host.runPresetAction(plugin, 'exportPreset');
        delaySelection = true;
        const lateImport = host.runPresetAction(plugin, 'importPreset');
        await pickerOpened.promise;
        win.audioManager.pipeline = [];
        selection.resolve(file);
        await lateImport;
    });
    assert.deepEqual(requests, ['pluginHostPresetImport', 'pluginHostPresetExport']);
    assert.deepEqual(exports, ['Filter _ EQ.aupreset', bytes]);
});

test('AUv3 ignores old render completions while replacing an instance', async () => {
    let pendingRender;
    const commands = [];
    const notifications = [];
    const id = 1;
    const cid = '0123456789ABCDEF01234567';
    const windowRef = makeWindow((command, payload) => {
        commands.push({ command, ...payload });
        if (command === 'au.open') return { latency: 64, editor: true };
        if (command === 'au.render' && !pendingRender) return new Promise(resolve => { pendingRender = resolve; });
        return {};
    });
    const messages = [];
    const node = { port: { postMessage: data => messages.push(data) } };
    const plugin = { id, cid, constructor: { format: 'au' }, _stateRev: 0, kd: 'fx', getParameters: () => ({ st: '' }),
        _handleMessage: ({ data }) => notifications.push(data) };
    windowRef.audioManager = { pipeline: [plugin] };
    windowRef.workletNode = node;
    const manager = new IOSPluginHost(windowRef);
    const task = () => new Promise(resolve => setImmediate(resolve));
    const prepare = { type: 'iosAudioUnitPrepare', id, generation: 1, cid, channels: 2, sampleRate: 48000,
        frames: 128, bufferFrames: 384, stateRev: 0 };
    manager.handleWorkletMessage(node, prepare);
    await task();
    assert.equal(notifications.find(({ state }) => state === 'ready').latency, 448);
    manager.handleWorkletMessage(node, { type: 'iosAudioUnitRender', id, generation: 1, sequence: 0,
        buffer: new ArrayBuffer(128 * 2 * 4) });
    await task();
    manager.handleWorkletMessage(node, { ...prepare, generation: 2 });
    pendingRender({ sequence: 0, data: 'ignored' });
    await task();
    assert.deepEqual(messages.map(data => data.generation), [1, 2]);
    const [first, second] = commands.filter(({ command }) => command === 'au.open');
    assert.notEqual(first.instance, second.instance);
    assert.ok(commands.some(({ command, instance }) => command === 'au.close' && instance === first.instance));
    manager.closeWorklet(node);
    await task();
    assert.ok(commands.some(({ command, instance }) => command === 'au.close' && instance === second.instance));
});

function makeParameterEditorDocument() {
    const doc = createFakeDocument();
    const createElement = doc.createElement.bind(doc);
    doc.createElement = tag => {
        const element = createElement(tag);
        element.append = (...children) => children.forEach(child => element.appendChild(child));
        element.hasChildNodes = () => element.children.length > 0;
        if (tag === 'dialog') {
            element.showModal = () => { element.open = true; };
            element.close = () => element.dispatchEvent('close');
            element.remove = () => element.parentNode.removeChild(element);
        } else if (tag === 'input') {
            Object.defineProperty(element, 'valueAsNumber', { get: () => Number(element.value) });
        }
        return element;
    };
    doc.body.append = child => doc.body.appendChild(child);
    return doc;
}

async function makeParameterEditorPlugin(document, properties) {
    const window = {};
    const source = await readFile(new URL('../../plugins/plugin-base.js', import.meta.url), 'utf8');
    const PluginBase = vm.runInNewContext(`${source}\nPluginBase;`, {
        window, document, bindEffeTuneNumberInput: bindNumberInput
    });
    return Object.assign(Object.create(PluginBase.prototype), properties);
}

test('the Web Audio AU parameter editor saves native state after the last pending edit', async () => {
    const turn = () => new Promise(resolve => setImmediate(resolve));
    const edit = Promise.withResolvers();
    const commands = [], notices = [];
    const win = makeWindow((command, payload) => {
        commands.push([command, payload]);
        if (command === 'au.open') return { editor: true, latency: 0 };
        if (command === 'au.editor') throw new Error('no custom view');
        if (command === 'au.parameters') return { parameters: [
            { id: 'mix', name: 'Mix', unitName: '%', min: 0, max: 100, value: 25 }
        ] };
        if (command === 'au.setParameter') return edit.promise;
        if (command === 'au.state') return { state: 'Mg==' };
        return {};
    });
    win.document = makeParameterEditorDocument();
    const node = win.workletNode = { port: { postMessage() {} } };
    const host = new IOSPluginHost(win);
    const plugin = await makeParameterEditorPlugin(win.document, {
        id: 8, cid: '0123456789ABCDEF01234567', displayName: 'Filter', _stateRev: 2,
        getParameters: () => ({ st: '' }), _handleMessage: ({ data }) => notices.push(data)
    });
    host.handleWorkletMessage(node, { type: 'iosAudioUnitPrepare', id: 8, generation: 1, cid: plugin.cid,
        channels: 2, frames: 128, bufferFrames: 384, sampleRate: 48000, stateRev: 2 }, () => plugin);
    await turn();
    host.command(plugin, { type: 'pluginHostEditor', open: true });
    await turn();
    const dialog = win.document.body.lastElementChild;
    assert.equal(dialog.open, true);
    const input = win.document.allElements.find(element => element.type === 'number');
    assert.equal(Number(input.value), 25);
    input.value = '50';
    await input.dispatchEvent('input');
    await input.dispatchEvent('change');
    await dialog.children[0].lastElementChild.dispatchEvent('click');
    assert.equal(win.document.body.lastElementChild, null);
    assert.equal(commands.some(([command]) => command === 'au.state'), false);
    edit.resolve();
    await turn();
    const instance = commands[0][1].instance;
    assert.deepEqual(commands.find(([command]) => command === 'au.setParameter')[1], { instance, id: 'mix', value: 50 });
    assert.deepEqual(notices.filter(data => data.type === 'pluginHostStateBody').map(({ reason, applied, payload }) =>
        [reason, applied, [...payload]]), [['edit', 2, [50]]]);
    win.dispatchEvent(new Event('pagehide'));
    await turn();
    assert.deepEqual(commands.at(-1), ['au.close', { instance }]);
});

test('the Core Audio AU editor omits invalid parameter ranges and sends edits in normalized units', async () => {
    const win = makeWindow();
    win.document = makeParameterEditorDocument();
    const host = new IOSPluginHost(win);
    const sent = [], closed = Promise.withResolvers();
    const plugin = await makeParameterEditorPlugin(win.document, { id: 3, displayName: 'Balance' });
    const dialog = host.openCoreAudioParameterEditor(plugin, [
        { pid: 2, name: 'Pan', min: -100, max: 100, value: 0.5 },
        { pid: 3, name: 'Constant', min: 1, max: 1, value: 0 }
    ], message => sent.push(message), updates => closed.resolve(updates));
    const inputs = win.document.allElements.filter(element => element.tagName === 'INPUT');
    assert.equal(inputs.length, 2);
    const [slider, input] = inputs;
    assert.equal(Number(input.value), 0);
    input.value = '120';
    await input.dispatchEvent('input');
    input.value = '-50';
    await input.dispatchEvent('input');
    assert.equal(Number(slider.value), -50);
    assert.deepEqual(sent, []);
    await input.dispatchEvent('change');
    await dialog.close();
    await closed.promise;
    assert.deepEqual(sent, [{ type: 'pluginHostSetParam', id: 3, pid: 2, value: 0.25, end: true }]);
});

test('a timed-out AU render retires its instance and ignores its late samples', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const render = Promise.withResolvers(), started = Promise.withResolvers();
    const commands = [], messages = [], notices = [];
    const win = makeWindow((command, payload) => {
        commands.push([command, payload]);
        if (command === 'au.open') return { latency: 0 };
        if (command === 'au.render') { started.resolve(); return render.promise; }
        return {};
    });
    const host = new IOSPluginHost(win);
    const node = win.workletNode = { port: { postMessage: frame => messages.push(frame) } };
    const plugin = { id: 5, cid: '0123456789ABCDEF01234567', _stateRev: 0,
        getParameters: () => ({ st: '' }), _handleMessage: ({ data }) => notices.push(data) };
    const frame = { id: 5, generation: 3, channels: 2, frames: 128, bufferFrames: 384, sampleRate: 48000 };
    host.handleWorkletMessage(node, { ...frame, type: 'iosAudioUnitPrepare', cid: plugin.cid, stateRev: 0 }, () => plugin);
    await new Promise(resolve => setImmediate(resolve));
    host.handleWorkletMessage(node, { ...frame, type: 'iosAudioUnitRender', sequence: 0, buffer: new ArrayBuffer(1024) });
    await started.promise;
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(commands.at(-1), ['au.close', { instance: commands[0][1].instance }]);
    assert.equal(notices.at(-1).state, 'failed');
    render.resolve({ sequence: 0, data: Buffer.alloc(1024).toString('base64') });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(messages.map(message => message.type), ['iosAudioUnitPrepared', 'iosAudioUnitPrepared']);
    assert.equal(messages.at(-1).nativeLatency, undefined);
});

test('a custom AU state selects its only factory program before the shared state save', async () => {
    const cid = '0123456789ABCDEF01234567';
    const commands = [], notifications = [];
    let program = null;
    const win = makeWindow(async (command, payload) => {
        commands.push(command);
        if (command === 'au.open') return { latency: 0, editor: false, programs: ['Only factory program'], program };
        if (command === 'au.setProgram') {
            await new Promise(resolve => setImmediate(resolve));
            program = payload.program;
        }
        if (command === 'au.state') return { state: Buffer.from([program === 0 ? 1 : 0]).toString('base64'), program };
        return {};
    });
    const node = { port: { postMessage() {} } };
    const plugin = { id: 1, cid, _stateRev: 0, getParameters: () => ({ st: '' }),
        _handleMessage: ({ data }) => notifications.push(data) };
    win.workletNode = node;
    const manager = new IOSPluginHost(win);
    manager.handleWorkletMessage(node, { type: 'iosAudioUnitPrepare', id: 1, generation: 1, cid, channels: 2,
        sampleRate: 48000, frames: 2048, bufferFrames: 6144, stateRev: 0 }, () => plugin);
    await new Promise(resolve => setImmediate(resolve));
    const params = notifications.find(data => data.type === 'pluginHostParams');
    assert.deepEqual(params.programs.names, ['Only factory program']);
    assert.equal(params.params[0].value, null);
    manager.command(plugin, { type: 'pluginHostSetParam', pid: params.programs.pid, value: 0 });
    const record = manager.worklets.get(node).get(1);
    await manager.fetchState(record, { requestId: 5 });
    assert.deepEqual(commands.slice(0, 3), ['au.open', 'au.setProgram', 'au.state']);
    assert.equal(notifications.find(data => data.requestId === 5).payload[0], 1);
    assert.equal(notifications.filter(data => data.type === 'pluginHostParams').at(-1).params[0].value, 0);
    manager.closeWorklet(node);
});

test('AU instrument pause keeps the score cursor and reconstructs held notes and controllers', async t => {
    const cid = '0123456789ABCDEF01234567';
    const heard = [];
    const win = makeWindow((command, payload) => {
        if (command === 'au.open') return { latency: 0, tail: 0 };
        if (command === 'au.render') {
            heard.push(...payload.midi ?? []);
            return { sequence: payload.sequence, data: payload.data };
        }
        return {};
    });
    const unit = { id: 1, cid, stateRev: 0, state: '' };
    const links = [];
    t.after(() => links.forEach(link => link.release()));
    const initialize = async () => {
        const link = new IOSPluginHost(win).linkOffline([unit]);
        links.push(link);
        const host = await createPluginProcessorHost(48000, 2, link.port);
        host.send({ type: 'updatePlugins', plugins: [{ type: 'AuPlugin', id: 1, enabled: true,
            iosAudioUnit: true, stateRev: 0, parameters: { cid, kd: 'inst' } }] });
        await host.waitForAudioUnits();
        return host;
    };
    const timeline = { duration: 1, events: [
        { seconds: 0, status: 0xb0, data1: 64, data2: 127 },
        { seconds: 0, status: 0x90, data1: 60, data2: 80 },
        { seconds: 0.01, status: 0x80, data1: 60, data2: 0 },
        { seconds: 0.65, status: 0xb0, data1: 64, data2: 0 }
    ] };
    const host = await initialize();
    host.send({ type: 'midiTransport', generation: 1, timeline, playing: true, position: 0, delayFrames: 0 });
    const blocks = async (host, count) => {
        for (let index = 0; index < count; index++) await host.processZeroBlock(2);
    };
    await blocks(host, 28);
    host.send({ type: 'midiPause', generation: 2, delayFrames: 128 });
    await blocks(host, 20);
    const paused = host.messages.find(data => data.type === 'midiPauseReady');
    assert.ok(paused?.position > 0);
    host.send({ type: 'midiCaptureCheckpoint', generation: 2 });
    const saved = host.messages.find(data => data.type === 'midiCheckpoints');
    assert.equal(saved.position, paused.position);
    assert.deepEqual(saved.checkpoints, []);
    assert.ok(!host.messages.some(data => data.type === 'midiCheckpointError'));
    for (const target of [host, await initialize()]) {
        heard.length = 0;
        target.send({ type: 'midiTransport', mode: 'resume', generation: 3, timeline, preparing: true,
            position: paused.position, delayFrames: 0 });
        await blocks(target, 20);
        target.send({ type: 'midiStart', generation: 3, delayFrames: 0 });
        await blocks(target, 20);
        assert.ok(heard.some(([, status, a, b]) => status === 0xb0 && a === 64 && b === 127));
        assert.ok(heard.some(([, status, a, b]) => status === 0x90 && a === 60 && b === 80));
        assert.ok(target.processor.midiScheduler.instances.get(1).cursor >= 3);
    }
});

test('iOS offline measurement and score rendering use the shared worklet with native effects and instruments', async t => {
    const cid = '0123456789ABCDEF01234567';
    let active = false;
    let instrument = false;
    let noteCount = 0;
    const resets = [];
    const windowRef = makeWindow((command, payload) => {
        if (command === 'au.open') return { latency: 0, tail: 0.01, editor: false };
        if (command === 'au.render') {
            const source = new Float32Array(Uint8Array.from(Buffer.from(payload.data, 'base64')).buffer);
            if (instrument) {
                resets.push(...(payload.midi ?? []).filter(([, status]) => status === 0));
                const changes = new Map((payload.midi ?? []).filter(([, status]) => status === 0x90 || status === 0x80)
                    .map(([offset, status, , velocity]) => [offset, status === 0x90 && velocity > 0]));
                noteCount += changes.size;
                for (let frame = 0; frame < payload.frames; frame++) {
                    active = changes.get(frame) ?? active;
                    source[frame] = source[frame + payload.frames] = active ? 0.25 : 0;
                }
            } else {
                for (let index = 0; index < source.length; index++) source[index] *= 0.5;
            }
            return { sequence: payload.sequence, data: Buffer.from(source.buffer).toString('base64') };
        }
        return {};
    });
    const manager = new IOSPluginHost(windowRef);
    windowRef.effetuneIOSPluginHost = manager;
    windowRef.audioManager = { isIOSCoreAudio: true, supportsNativeAudioUnits: false };
    const sources = await Promise.all(['plugin-base.js', 'hosted-plugin.js', 'au/au_plugin.js']
        .map(path => readFile(new URL(`../../plugins/${path}`, import.meta.url), 'utf8')));
    vm.runInNewContext(sources.join('\n'), { window: windowRef, document: {}, console,
        MutationObserver: class { observe() {} disconnect() {} } });
    const plugin = new windowRef.AuPlugin();
    plugin.id = 1;
    plugin.applyCatalogEntry({ cid, kind: 'fx' });
    const workletSync = new PipelineWorkletSync({ audioManager: windowRef.audioManager });
    const takeSnapshot = () => withGlobals({ window: windowRef }, () => buildPipelineProcessingSnapshot({
        audioManager: windowRef.audioManager, workletSync, pipeline: [plugin], format: { sampleRate: 48000, channelCount: 2 }
    }));
    const live = workletSync.preparePluginData(plugin);
    assert.equal(live.iosAudioUnit, undefined);
    assert.equal(live.unavailable, true);
    const { snapshot } = await takeSnapshot();
    const link = manager.linkOffline(snapshot.iosAudioUnits);
    t.after(() => link.release());
    const input = [new Float32Array(5000).fill(0.5), new Float32Array(5000).fill(0.125)];
    const measured = await runRenderRequest({ snapshot, input, audioUnitPort: link.port });
    assert.equal(measured.reportedLatency, 2048);
    assert.ok(measured.output[0].every(value => value === 0.25));
    assert.ok(measured.output[1].every(value => value === 0.0625));
    link.release();

    instrument = true;
    plugin.applyCatalogEntry({ cid, kind: 'inst' });
    windowRef.audioManager.supportsNativeAudioUnits = true;
    const { snapshot: scoreSnapshot } = await takeSnapshot();
    const scoreLink = manager.linkOffline(scoreSnapshot.iosAudioUnits);
    t.after(() => scoreLink.release());
    const midiTimeline = { duration: 0.02, events: [
        { seconds: 0, status: 0x90, data1: 60, data2: 90 },
        { seconds: 0.01, status: 0x80, data1: 60, data2: 0 },
        { seconds: 0.0125, status: 0, data1: 0, data2: 0, systemReset: 2 },
        { seconds: 0.015, status: 0, data1: 0, data2: 0, systemReset: 3 }
    ] };
    const score = await runRenderRequest({ snapshot: scoreSnapshot, input: input.map(() => new Float32Array(5000)),
        audioUnitPort: scoreLink.port, midiTimeline, midiTail: { tailSeconds: 0, tailLimitReached: false } });
    assert.equal(noteCount, 2);
    assert.deepEqual(resets, [[600, 0, 2, 0], [720, 0, 3, 0]]);
    assert.equal(score.output[0][0], 0.25);
    assert.equal(score.output[1][479], 0.25);
    assert.equal(score.output[0][480], 0);
    assert.equal(score.output[0].length, 1440);
    assert.deepEqual(score.tail, { tailSeconds: 0.01, tailLimitReached: false });
});

test('an AUv3 chain renders an SFZ streamed instrument through the offline sample provider', { timeout: 15000 }, async t => {
    const fixture = await createSf2RuntimeFixture();
    t.after(() => fixture.close());
    const { module } = await loadAudioWorkletArtifacts('baseline');
    const control = await instantiateDspBinding(module);
    let descriptor;
    try {
        descriptor = await materializeAcceptanceAsset(control, fixture.descriptor, {
            sampleRate: 48000, channels: 2, playerKind: 'SoundFontPlayerPlugin'
        });
    } finally { control.destroyEngine(); }
    const { sampleProviderFactory } = descriptor;
    const asset = Object.fromEntries(Object.entries(descriptor).filter(([, value]) => typeof value !== 'function'));
    const sampleLink = linkSampleProviders(new Map([[7, sampleProviderFactory]]));
    t.after(sampleLink.release);
    const cid = '0123456789ABCDEF01234567';
    const windowRef = makeWindow((command, payload) => {
        if (command === 'au.open') return { latency: 0, tail: 0 };
        if (command === 'au.render') return { sequence: payload.sequence, data: payload.data };
        return {};
    });
    const units = [{ id: 8, cid, stateRev: 0, state: '' }];
    const auLink = new IOSPluginHost(windowRef).linkOffline(units);
    t.after(auLink.release);
    const type = 'SoundFontPlayerPlugin';
    const parameters = { enabled: true, sf: 'a'.repeat(24), mc: 0, pl: 64, og: 0, pm: -1, mco: 0,
        ...Object.fromEntries(Array.from({ length: 16 }, (_, channel) => [`sp${channel}`, -1])) };
    const packer = DSP_PARAM_PACKERS.get(type);
    const result = await runRenderRequest({
        snapshot: {
            sampleRate: 48000, channelCount: 2, processors: [], iosAudioUnits: units,
            dsp: { module, enabledTypes: ['SoundFontPlayerPlugin'] }, requiredWasmPluginIds: [7],
            assets: [{ ...asset, pluginId: 7, slot: 0, operationRevision: 1 }], streamedPluginIds: [7],
            plugins: [
                { type, id: 7, enabled: true, parameters, channel: 'A', inputBus: 0, outputBus: 0,
                    wasmParams: packer.pack(parameters), wasmParamsHash: packer.hash },
                { type: 'AuPlugin', id: 8, enabled: true, iosAudioUnit: true, stateRev: 0, parameters: { cid, kd: 'fx' } }
            ]
        },
        input: [new Float32Array(24000), new Float32Array(24000)],
        audioUnitPort: auLink.port, samplePort: sampleLink.port,
        midiTimeline: { duration: 0.5, events: [
            { seconds: 0, status: 0x90, data1: 96, data2: 127 },
            { seconds: 0.45, status: 0x80, data1: 96, data2: 0 }
        ] }
    });
    assert.ok(result.output[0].slice(0, 4800).some(value => Math.abs(value) > 0.01), 'the first streamed note starts at the score origin');
    assert.ok(result.output[0].slice(12000, 20000).some(value => Math.abs(value) > 0.01), 'sample supply continues during export');
});
