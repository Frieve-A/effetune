import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFirPlugin } from '../helpers/fir-plugin-test-utils.mjs';
import { audioManagerWasmAssetMethods } from '../../js/audio/audio-manager-wasm-assets.js';
import { references } from '../../js/user-data-backup/portable.js';
import { createProject } from '../../features/room-tuning/model.js';
import { ProjectStore } from '../../features/room-tuning/storage.js';

const libraryIds = ['a'.repeat(24), 'b'.repeat(24), 'c'.repeat(24)];
const room = (index, layout = 'current') => ({ ir: libraryIds[index], roomName: `Room ${index + 1}`, layout });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

async function makeLivePlugin(t) {
    const messages = [];
    const listeners = new Set();
    const port = {
        postMessage(message) { messages.push(message); },
        addEventListener(_type, listener) { listeners.add(listener); },
        removeEventListener(_type, listener) { listeners.delete(listener); }
    };
    const window = { workletNode: { port } };
    const Plugin = await loadFirPlugin('reverb/room_tuning_reverb', 'RoomTuningReverbPlugin', {
        window, Map, console: { warn() {} }
    });
    const plugin = new Plugin();
    plugin.id = 1;
    t.after(() => plugin.cleanup());
    const descriptor = (room, format) => {
        const payload = Uint32Array.of(format.sampleRate, format.outputChannelCount, room.ir.charCodeAt(0)).buffer;
        return {
            payload,
            footprintBytes: payload.byteLength,
            externalAssetSignature: JSON.stringify([room.ir, format.sampleRate, format.outputChannelCount, format.channel]),
            externalAssetParameters: { ir: room.ir, roomName: room.roomName, roomLayout: room.layout }
        };
    };
    plugin._prepareRoom = async (room, format) => ({ descriptor: descriptor(room, format), truncated: false });
    const receive = (type, operationRevision, details) => {
        for (const listener of listeners) {
            listener({ target: port, data: { type, pluginId: plugin.id, slot: 0, operationRevision, ...details } });
        }
    };
    const revision = () => plugin.getWasmAssetOperationRevision(0);
    const active = (operationRevision = revision()) => receive('assetState', operationRevision, { state: 3 });
    const reject = (retainedOperationRevision, operationRevision = revision()) => receive('assetLoadRejected',
        operationRevision, { reason: 'memory', residentRetained: retainedOperationRevision !== undefined,
            retainedOperationRevision, retainedAssetState: 3 });
    const replay = () => {
        assert.equal(plugin.replayWasmAssetsTo(window.workletNode, { trackState: true })[0], 0);
        return messages.findLast(message => message.type === 'setPluginAsset').replayEpoch;
    };
    return { plugin, messages, receive, revision, active, reject, replay };
}

async function stage(plugin, target) {
    return plugin._stageRoom(target, plugin._beginRoomOperation());
}

test('descriptor waiters settle before active confirmation, then failed replacements retain or recover the old sound', async t => {
    const { plugin, receive, active, revision, reject } = await makeLivePlugin(t);
    const staged = stage(plugin, room(0));
    assert.equal(plugin.ir, '');
    assert.equal(plugin.appliedRoom, null);
    assert.equal(plugin.externalAssetInfo.pending, true);
    const manager = { ...audioManagerWasmAssetMethods, _audioGraphGeneration: 1 };
    const descriptorWaiter = manager._waitForPendingExternalAssetDescriptors([plugin], Date.now() + 1000);
    assert.equal(await staged, true);
    assert.equal(await descriptorWaiter, true);
    assert.equal(plugin.externalAssetInfo.pending, false);
    assert.equal(plugin.externalAssetInfo.assetSignature, plugin.getWasmAssets().get(0).externalAssetSignature);
    assert.equal(plugin.appliedRoom, null);
    const originalRevision = revision();
    active();
    assert.equal(plugin.ir, libraryIds[0]);
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');

    await stage(plugin, room(1, 'plan'));
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');
    assert.ok(plugin.externalAssetInfo.protectedIds.includes(libraryIds[1]));
    reject(originalRevision);
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');
    assert.equal(plugin.ir, libraryIds[0]);
    assert.equal(plugin.roomIrStatus.error, 'activate');

    await stage(plugin, room(1));
    reject();
    assert.equal(plugin.appliedRoom, null);
    assert.equal(plugin.ir, libraryIds[0]);
    await nextTurn();
    const recoveryRevision = revision();
    receive('assetState', recoveryRevision - 1, { state: 0 });
    active();
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');
    assert.equal(plugin.roomIrStatus.error, 'activate');

    await stage(plugin, room(2));
    reject();
    await nextTurn();
    receive('assetState', revision() - 1, { state: 0 });
    reject();
    assert.equal(plugin.appliedRoom, null);
    assert.equal(plugin.ir, libraryIds[0]);
    assert.equal(plugin.roomIrStatus.error, 'recover');
    assert.equal(plugin.getWasmAssets().size, 0);
});

const serialized = target => ({ ...target, roomLayout: target.layout });

test('an explicit restore cancels a competing request and can reopen the same missing original', async t => {
    const { plugin, active, messages } = await makeLivePlugin(t);
    const prepare = plugin._prepareRoom;
    plugin.audioHostActive = false;
    plugin.setSerializedParameters(serialized(room(0)));
    assert.equal(plugin.getWasmAssets().size, 0);
    plugin.audioHostActive = true;
    plugin.getParameters({ sampleRate: 48000, outputChannelCount: 2, commitSampleRate: true });
    await nextTurn();
    active();
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');
    const updateCount = messages.filter(message => message.type === 'setPluginAsset').length;
    const delayed = Promise.withResolvers();
    plugin._prepareRoom = (target, format) => target.ir === libraryIds[1] ? delayed.promise : prepare(target, format);
    plugin.setSerializedParameters(serialized(room(1)));
    assert.equal(plugin.externalAssetInfo.pending, true);
    plugin.setSerializedParameters(serialized(room(0)));
    delayed.resolve({ descriptor: (await prepare(room(1), { sampleRate: 48000, outputChannelCount: 2 })).descriptor });
    await nextTurn();
    assert.equal(plugin.externalAssetInfo.pending, false);
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');
    plugin.setParameters({ dw: -10 });
    assert.equal(messages.filter(message => message.type === 'setPluginAsset').length, updateCount);

    const missing = await makeLivePlugin(t);
    const restoredPrepare = missing.plugin._prepareRoom;
    missing.plugin._prepareRoom = async () => { throw Object.assign(new Error(), { roomIrError: 'missing' }); };
    missing.plugin.setSerializedParameters(serialized(room(0)));
    const manager = { ...audioManagerWasmAssetMethods, _audioGraphGeneration: 1 };
    assert.equal(await manager._waitForPendingExternalAssetDescriptors([missing.plugin], Date.now() + 1000), false);
    assert.equal(missing.plugin.externalAssetInfo.pending, false);
    assert.ok(missing.messages.some(message => message.type === 'clearPluginAsset'));
    assert.equal(missing.messages.at(-1).plugin.assetPending, false);
    missing.receive('assetState', missing.revision(), { state: 0 });
    missing.plugin._prepareRoom = restoredPrepare;
    missing.plugin.setSerializedParameters(serialized(room(0)));
    await nextTurn();
    missing.active();
    assert.equal(missing.plugin.appliedRoom.roomName, 'Room 1');
});

test('an unapplied in-flight replacement stays protected, and failed preparation recovers the committed IR in the new format', async t => {
    const { plugin, active, revision, receive } = await makeLivePlugin(t);
    await stage(plugin, room(0));
    active();
    await stage(plugin, room(1));
    const inFlight = revision();
    const prepare = plugin._prepareRoom;
    plugin._prepareRoom = async (target, format) => {
        if (target.ir !== libraryIds[0]) throw new Error('Cannot prepare replacement at the new rate');
        return prepare(target, format);
    };
    plugin.getParameters({ sampleRate: 96000, commitSampleRate: true });
    assert.equal(plugin.appliedRoom, null);
    assert.ok(plugin.externalAssetInfo.protectedIds.includes(libraryIds[1]));
    active(inFlight);
    assert.equal(plugin.appliedRoom, null);
    await nextTurn();
    const cleared = revision() - 1;
    receive('assetState', cleared, { state: 0 });
    active();
    assert.equal(plugin.ir, libraryIds[0]);
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');
    assert.equal(plugin.roomIrStatus.error, 'prepare');
    assert.equal(new Uint32Array(plugin.getWasmAssets().get(0).payload)[0], 96000);
    assert.ok(!plugin.externalAssetInfo.protectedIds.includes(libraryIds[1]));
});

test('a superseded asset can become resident without becoming the saved room', async t => {
    const { plugin, active, revision, receive, messages } = await makeLivePlugin(t);
    await stage(plugin, room(0));
    active();
    await stage(plugin, room(1));
    const superseded = revision();
    const prepare = plugin._prepareRoom;
    const replacement = Promise.withResolvers();
    plugin._prepareRoom = (target, format) => target.ir === libraryIds[2] ? replacement.promise : prepare(target, format);
    plugin.setSerializedParameters(serialized(room(2)));
    const retainedRequest = revision();
    active(superseded);
    assert.equal(plugin.ir, libraryIds[0]);
    assert.equal(plugin.appliedRoom.roomName, 'Room 2');
    replacement.reject(new Error('Cannot prepare the replacement'));
    await nextTurn();
    assert.equal(plugin.appliedRoom, null);
    assert.ok(plugin.externalAssetInfo.protectedIds.includes(libraryIds[1]));
    receive('assetState', retainedRequest, { state: 2 });
    const lastAssetMessage = messages.findLast(message => message.type.endsWith('PluginAsset'));
    if (lastAssetMessage.type === 'clearPluginAsset') {
        receive('assetState', lastAssetMessage.operationRevision, { state: 0 });
    }
    active();
    assert.equal(plugin.appliedRoom.roomName, 'Room 1');
    assert.equal(plugin.roomIrStatus.error, 'prepare');
    assert.ok(!plugin.externalAssetInfo.protectedIds.includes(libraryIds[1]));
});

test('routing changes from the dialog and parameter API prepare exactly once when returning to stereo', async t => {
    const { plugin, receive, active, revision } = await makeLivePlugin(t);
    const prepare = plugin._prepareRoom;
    const preparedRoutes = [];
    plugin._prepareRoom = (room, format) => {
        preparedRoutes.push(format.channel);
        return prepare(room, format);
    };
    plugin.setSerializedParameters({ ...serialized(room(0)), ch: 'L' });
    assert.equal(plugin.ir, libraryIds[0]);
    assert.deepEqual(preparedRoutes, []);
    const initialClear = revision();

    // The routing dialog writes the model before calling updateParameters().
    plugin.channel = null;
    plugin.updateParameters();
    await nextTurn();
    assert.deepEqual(preparedRoutes, [null]);
    receive('assetState', initialClear, { state: 0 });
    active();
    assert.equal(plugin.appliedRoom?.ir, libraryIds[0]);

    plugin.setParameters({ channel: 'L' });
    const secondClear = revision();
    plugin.setParameters({ ...serialized(room(0)), channel: null });
    await nextTurn();
    assert.deepEqual(preparedRoutes, [null, null]);
    receive('assetState', secondClear, { state: 0 });
    active();
    assert.equal(plugin.appliedRoom?.ir, libraryIds[0]);
    plugin.setParameters({ dw: -19, dl: -7, pd: 20 });
    await nextTurn();
    assert.deepEqual(preparedRoutes, [null, null]);
});

test('a retained IR completes a same-format replay and can be prepared again after replay rejection', async t => {
    const { plugin, receive, active, revision, reject, replay } = await makeLivePlugin(t);
    await stage(plugin, room(0));
    active();
    const retained = revision();
    await stage(plugin, room(1));
    reject(retained);
    assert.equal(plugin.appliedRoom?.ir, libraryIds[0]);

    const epoch = replay();
    assert.equal(plugin.roomIrStatus.state, 'preparing');
    receive('assetState', retained, { state: 3, replayEpoch: epoch });
    assert.equal(plugin.roomIrStatus.state, 'ready');
    assert.equal(plugin.appliedRoom?.ir, libraryIds[0]);

    await stage(plugin, room(1));
    reject(retained);
    const rejectedEpoch = replay();
    receive('assetLoadRejected', retained, { reason: 'memory', replayFailure: true, replayEpoch: rejectedEpoch });
    assert.equal(plugin.roomIrStatus.error, 'activate');
    assert.equal(plugin.appliedRoom, null);
    assert.equal(plugin.ir, libraryIds[0]);
    assert.equal(plugin.getWasmAssets().size, 0);
    const clear = revision();

    plugin.setSerializedParameters(serialized(room(0)));
    await nextTurn();
    receive('assetState', clear, { state: 0 });
    active();
    assert.equal(plugin.appliedRoom?.ir, libraryIds[0]);
    assert.equal(plugin.roomIrStatus.state, 'ready');
});

test('the preparing resident replaces the old applied status and is protected until clear acknowledgement', async t => {
    const { plugin, receive, active, revision } = await makeLivePlugin(t);
    await stage(plugin, room(0));
    active();
    await stage(plugin, room(1));
    receive('assetState', revision(), { state: 2 });
    assert.equal(plugin.appliedRoom, null);
    assert.equal(plugin.roomIrStatus.state, 'preparing');
    assert.equal(plugin.ir, libraryIds[0]);

    plugin.setParameters({ channel: 'L' });
    assert.ok(plugin.externalAssetInfo.protectedIds.includes(libraryIds[1]));
    receive('assetState', revision(), { state: 0 });
    assert.ok(!plugin.externalAssetInfo.protectedIds.includes(libraryIds[1]));
    assert.equal(plugin.ir, libraryIds[0]);
});

function roomGenerationFixture(t, importFiles = async () => ({ imported: [{ irId: libraryIds[0] }] })) {
    const values = new Map();
    const localStorage = { setItem: (key, value) => values.set(key, value), getItem: key => values.get(key) };
    const store = new ProjectStore(localStorage);
    const project = store.save(createProject());
    const window = { localStorage, irLibraryService: { importFiles } };
    const requests = [];
    const workers = [];
    let waitForSynthesis = null;
    class WorkerDouble {
        constructor() { workers.push(this); }
        postMessage({ type, id }) {
            requests.push(type);
            if (type === 'generateIr' && waitForSynthesis) {
                waitForSynthesis();
                waitForSynthesis = null;
                return;
            }
            const value = type === 'solve' ? { grid: {} } : type === 'generateIr'
                ? { sampleRate: 48000, channels: [Float32Array.of(0, 1), Float32Array.of(0, 0.5)] } : undefined;
            queueMicrotask(() => this.onmessage({ data: { id, type: 'result', value } }));
        }
        terminate() { this.closed = true; }
    }
    for (const [key, value] of [['Worker', WorkerDouble], ['window', window]]) {
        const original = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => {
            if (original) Object.defineProperty(globalThis, key, original);
            else delete globalThis[key];
        });
    }
    const pauseNextSynthesis = () => new Promise(resolve => { waitForSynthesis = resolve; });
    return { store, project, workers, requests, pauseNextSynthesis };
}

test('sequential generation reuses the Room Engine modal table and interrupted or idle workers are released', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { project, requests, workers, pauseNextSynthesis } = roomGenerationFixture(t);
    const { plugin, active } = await makeLivePlugin(t);
    assert.equal(workers.length, 0);
    assert.equal(await plugin.generateRoomIr(project.id, 'current'), true);
    active();
    assert.equal(await plugin.generateRoomIr(project.id, 'current'), true);
    active();
    assert.deepEqual(requests, ['solve', 'install', 'generateIr', 'generateIr']);
    assert.equal(workers.length, 2);

    const started = pauseNextSynthesis();
    const interrupted = plugin.generateRoomIr(project.id, 'current');
    await started;
    assert.equal(await plugin.generateRoomIr(project.id, 'current'), true);
    assert.equal(await interrupted, false);
    assert.equal(workers[0].closed, true);
    assert.deepEqual(requests.slice(4), ['generateIr', 'solve', 'install', 'generateIr']);
    assert.equal(workers[2].closed, undefined);

    t.mock.timers.tick(60_000);
    assert.ok(workers.every(worker => worker.closed));
});

test('Current and Plan are generated once, switch from prepared audio, and retain their IRs until the room changes', async t => {
    const ids = [...libraryIds, 'd'.repeat(24)];
    let saved = 0;
    const { store, project, requests } = roomGenerationFixture(t, async () => ({ imported: [{ irId: ids[saved++] }] }));
    const { plugin, active, revision, reject, receive } = await makeLivePlugin(t);
    const prepare = plugin._prepareRoom;
    const prepared = [];
    plugin._prepareRoom = (room, format, isCurrent) => {
        prepared.push([room.ir, format.sampleRate]);
        return prepare(room, format, isCurrent);
    };

    assert.equal(await plugin.selectRoomLayout(project.id, 'current'), true);
    active();
    assert.equal(await plugin.selectRoomLayout(project.id, 'plan'), true);
    active();
    assert.equal(plugin.roomLayout, 'plan');
    assert.ok(plugin.externalAssetInfo.protectedIds.includes(ids[0]));

    const planRevision = revision();
    const toCurrent = plugin.selectRoomLayout(project.id, 'current');
    assert.ok(revision() > planRevision);
    assert.equal(plugin.getWasmAssets().get(0).externalAssetParameters.ir, ids[0]);
    assert.equal(plugin.ir, ids[1]);
    assert.equal(await toCurrent, true);
    active();
    assert.equal(plugin.roomLayout, 'current');
    const currentRevision = revision();
    const toPlan = plugin.selectRoomLayout(project.id, 'plan');
    assert.ok(revision() > currentRevision);
    assert.equal(await toPlan, true);
    active();
    assert.equal(plugin.roomLayout, 'plan');
    assert.equal(saved, 2);
    assert.equal(requests.filter(type => type === 'generateIr').length, 2);
    assert.deepEqual(prepared, [[ids[0], 48000], [ids[1], 48000]]);

    const retainedPlan = revision();
    assert.equal(await plugin.selectRoomLayout(project.id, 'plan', { force: true }), true);
    reject(retainedPlan);
    assert.equal(plugin.ir, ids[1]);
    assert.equal(plugin.roomIrStatus.error, 'activate');
    assert.equal(await plugin.selectRoomLayout(project.id, 'current'), true);
    active();
    assert.equal(await plugin.selectRoomLayout(project.id, 'plan'), true);
    active();
    assert.equal(plugin.ir, ids[1]);
    assert.equal(saved, 3);

    plugin.getParameters({ sampleRate: 96000, commitSampleRate: true });
    const clear = revision();
    await nextTurn();
    receive('assetState', clear, { state: 0 });
    active();
    assert.equal(await plugin.selectRoomLayout(project.id, 'current'), true);
    active();
    assert.deepEqual(prepared.slice(-2), [[ids[1], 96000], [ids[0], 96000]]);
    assert.equal(saved, 3);

    const other = store.save(createProject({ name: project.name }));
    const switching = plugin.selectRoomLayout(other.id, 'current');
    assert.ok(!plugin.externalAssetInfo.protectedIds.includes(ids[1]));
    assert.equal(plugin.ir, ids[0]);
    assert.equal(await switching, true);
    active();
    assert.equal(plugin.ir, ids[3]);
    assert.equal(saved, 4);
});

test('rapid selection keeps a prepared IR before confirmation and an explicit restore clears both comparison entries', async t => {
    const ids = [...libraryIds, 'd'.repeat(24)];
    let saved = 0;
    const { project, pauseNextSynthesis } = roomGenerationFixture(t, async () => ({ imported: [{ irId: ids[saved++] }] }));
    const { plugin, active, revision, receive } = await makeLivePlugin(t);
    assert.equal(await plugin.selectRoomLayout(project.id, 'current'), true);
    const unconfirmed = revision();
    const started = pauseNextSynthesis();
    const interrupted = plugin.selectRoomLayout(project.id, 'plan');
    await started;
    const returned = plugin.selectRoomLayout(project.id, 'current');
    assert.equal(plugin.getWasmAssets().get(0).externalAssetParameters.ir, ids[0]);
    assert.equal(await returned, true);
    assert.equal(await interrupted, false);
    active(unconfirmed);
    assert.equal(plugin.ir, '');
    receive('assetState', revision() - 1, { state: 0 });
    active();
    assert.equal(plugin.ir, ids[0]);
    assert.equal(saved, 1);

    assert.equal(await plugin.selectRoomLayout(project.id, 'plan'), true);
    active();
    assert.ok(plugin.externalAssetInfo.protectedIds.includes(ids[0]));
    plugin.setSerializedParameters({ ir: ids[1], roomName: project.name, roomLayout: 'plan' });
    assert.ok(!plugin.externalAssetInfo.protectedIds.includes(ids[0]));
    assert.equal(plugin.ir, ids[1]);
    assert.equal(await plugin.selectRoomLayout(project.id, 'current'), true);
    active();
    assert.equal(plugin.ir, ids[2]);
    const clearsSelection = plugin.selectRoomLayout('', 'current');
    assert.equal(await clearsSelection, false);
    assert.equal(plugin.ir, ids[2]);
    assert.equal(await plugin.selectRoomLayout(project.id, 'current'), true);
    active();
    assert.equal(plugin.ir, ids[3]);
    assert.equal(saved, 4);
});

test('a selection waits for stereo and reuses the same prepared IR when stereo returns again', { timeout: 2000 }, async t => {
    let saved = 0;
    const { project } = roomGenerationFixture(t, async () => {
        saved++;
        return { imported: [{ irId: libraryIds[0] }] };
    });
    const { plugin, active, revision, receive } = await makeLivePlugin(t);
    const firstStereoAsset = Promise.withResolvers();
    const unsubscribe = plugin.addWasmAssetChangeListener(() => {
        if (plugin.getWasmAssets().has(0)) firstStereoAsset.resolve();
    });
    t.after(unsubscribe);

    plugin.setParameters({ channel: 'L' });
    assert.equal(await plugin.selectRoomLayout(project.id, 'plan'), false);
    assert.equal(saved, 0);
    assert.equal(plugin.getWasmAssets().size, 0);
    plugin.setParameters({ channel: null });
    await firstStereoAsset.promise;
    active();
    assert.equal(plugin.appliedRoom.layout, 'plan');
    assert.equal(saved, 1);

    plugin.setParameters({ channel: 'L' });
    const cleared = revision();
    plugin.setParameters({ channel: null });
    assert.ok(revision() > cleared);
    receive('assetState', cleared, { state: 0 });
    active();
    assert.equal(plugin.appliedRoom.layout, 'plan');
    assert.equal(saved, 1);
});

test('the editor restores an IR without a playback acknowledgement', async t => {
    const Plugin = await loadFirPlugin('reverb/room_tuning_reverb', 'RoomTuningReverbPlugin');
    const plugin = new Plugin();
    t.after(() => plugin.cleanup());
    plugin.audioHostActive = false;
    plugin.setParameters({ ir: libraryIds[0], roomName: 'Restored Room', roomLayout: 'plan', dw: -8 });
    assert.equal(plugin.ir, libraryIds[0]);
    assert.equal(plugin.appliedRoom, null);
    assert.equal(plugin.getWasmAssets().size, 0);
    assert.equal(plugin.getParameters().roomLayout, 'plan');
    assert.equal(plugin.getParameters().dw, -8);
});

test('the portable preset references the original independently of its displayed room', () => {
    const params = { nm: 'Room Tuning Reverb', ir: libraryIds[0], roomName: 'Old Name', roomLayout: 'plan' };
    const [reference] = references({ kind: 'pipeline', data: { plugins: [params] } });
    assert.equal(reference.id, libraryIds[0]);
    assert.equal(reference.kind, 'ir');
    reference.target[reference.property] = libraryIds[1];
    assert.deepEqual(params, {
        nm: 'Room Tuning Reverb', ir: libraryIds[1], roomName: 'Old Name', roomLayout: 'plan'
    });
});
