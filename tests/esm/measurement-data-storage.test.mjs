import assert from 'node:assert/strict';
import test from 'node:test';

import {
    DataStorage,
    MeasurementExportError,
    MeasurementImportError,
    MeasurementLoadError,
    validateMeasurementBackup
} from '../../features/measurement/dataStorage.js';
import { getAnalysisCapabilities, measurementKind, recalculateAverages } from '../../features/measurement/measurement-model.js';
import { createSpeakerModel } from '../helpers/speaker-model-fixture.mjs';

function harmonicAnalysis() {
    return {
        version: 2, method: 'ess', sampleRate: 48000,
        excitation: { startFrequency: 20, endFrequency: 20000, durationSeconds: 2,
            levelDb: -12, sweepSamples: 96000 },
        reference: 'unit-input', calibration: 'uncorrected-system',
        quality: { valid: true, reasons: [] },
        orders: [1, 2, 3].map(order => ({ order, data: Float32Array.from([0, 1 / order, 0]),
            referenceData: Float32Array.from([0, 1, 0]),
            ...(order > 1 ? { harmonicReferenceData: Float32Array.from([0, 1, 0]) } : {}),
            onsetIndex: 1, validMinFrequency: 20, validMaxFrequency: 20000 / order }))
    };
}

test('harmonic time responses round trip within the linear IR record and remain optional', async () => {
    const { storage: source } = createStorage();
    source.measurements = [exportableMeasurement()];
    const record = { ...impulseRecord('measurement-source', 0), acquisitionMethod: 'ess',
        harmonicAnalysis: harmonicAnalysis() };
    source.getImpulseResponses = async () => [record];
    const json = await source.exportMeasurementToJSON('measurement-source');
    const exported = JSON.parse(json).impulseResponses[0].harmonicAnalysis;
    assert.equal(typeof exported.orders[0].data, 'string');
    assert.equal(typeof exported.orders[0].referenceData, 'string');
    assert.equal(exported.orders[0].harmonicReferenceData, undefined);
    assert.equal(typeof exported.orders[1].harmonicReferenceData, 'string');
    const { storage: target, database } = createStorage();
    target.generateId = () => 'harmonic-import';
    await target.importMeasurementFromJSON(json);
    const imported = database.impulseResponses.get(JSON.stringify(['harmonic-import', 0]));
    assert.deepEqual(imported.harmonicAnalysis, record.harmonicAnalysis);
    assert.deepEqual(imported.data, record.data);
    assert.equal(getAnalysisCapabilities(imported).distortion, true);
    assert.equal(database.impulseResponses.size, 1);
    assert.equal(JSON.parse(await source.exportMeasurementToJSON('measurement-source', false)).impulseResponses, undefined);
});

test('invalid optional harmonic analysis never removes a usable imported linear IR', async () => {
    const { storage, database } = createStorage();
    storage.generateId = () => 'invalid-harmonic';
    const valid = harmonicAnalysis();
    valid.orders = valid.orders.map(order => ({
        ...order,
        data: storage.encodeFloat32Array(order.data),
        referenceData: storage.encodeFloat32Array(order.referenceData),
        ...(order.order > 1 ? { harmonicReferenceData: storage.encodeFloat32Array(order.harmonicReferenceData) } : {})
    }));
    const missingReference = structuredClone(valid);
    delete missingReference.orders[0].referenceData;
    const missingHarmonicReference = structuredClone(valid);
    delete missingHarmonicReference.orders[1].harmonicReferenceData;
    const nonfiniteReference = structuredClone(valid);
    nonfiniteReference.orders[1].referenceData = storage.encodeFloat32Array(Float32Array.of(0, NaN, 0));
    const mismatchedReference = structuredClone(valid);
    mismatchedReference.orders[2].harmonicReferenceData = storage.encodeFloat32Array(Float32Array.of(0, 1));
    for (const invalid of [{ orders: null }, { ...valid, version: 1 }, missingReference,
        missingHarmonicReference, nonfiniteReference, mismatchedReference]) {
        const measurement = exportableMeasurement();
        measurement.impulseResponses = [{ ...impulseRecord(measurement.id, 0),
            data: storage.encodeFloat32Array(Float32Array.from([0, 1, 0])), harmonicAnalysis: invalid }];
        await storage.importMeasurementFromJSON(JSON.stringify(measurement));
        const record = database.impulseResponses.get(JSON.stringify(['invalid-harmonic', 0]));
        assert.equal(record.data[1], 1);
        assert.equal(record.harmonicAnalysis, undefined);
        assert.equal(getAnalysisCapabilities(record).distortion, false);
    }
});

test('quota preflight includes compact harmonic samples and transaction failure keeps both payloads atomic', async () => {
    const { storage, database } = createStorage();
    const measurement = exportableMeasurement();
    const record = { ...impulseRecord(measurement.id, 0), harmonicAnalysis: harmonicAnalysis() };
    // The linear and measured order arrays fit; their required reference arrays do not.
    storage.getStorageEstimate = async () => ({ usage: 20, quota: 100 });
    assert.equal(await storage.putMeasurement(measurement, [record]), false);
    assert.equal(database.measurements.size, 0);
    storage.getStorageEstimate = async () => null;
    database.failNextIrTransaction = true;
    assert.equal(await storage.putMeasurement(measurement, [record]), false);
    assert.equal(database.impulseResponses.size, 0);
    assert.equal(await storage.putMeasurement(measurement, [record]), true);
    assert.deepEqual(database.impulseResponses.get(JSON.stringify([measurement.id, 0])).harmonicAnalysis,
        record.harmonicAnalysis);
});

function clone(value) {
    return structuredClone(value);
}

class AtomicDatabase {
    constructor() {
        this.measurements = new Map();
        this.impulseResponses = new Map();
        this.failNextTransaction = false;
        this.failNextIrTransaction = false;
        this.failNextError = null;
    }

    transaction(storeNames) {
        const names = new Set(Array.isArray(storeNames) ? storeNames : [storeNames]);
        const operations = [];
        const transaction = {
            objectStore: name => {
                if (!names.has(name)) throw new Error(`Store is outside transaction: ${name}`);
                return {
                    put: value => operations.push({ type: 'put', store: name, value: clone(value) }),
                    add: value => operations.push({ type: 'add', store: name, value: clone(value) }),
                    getAll: () => ({ result: [...(name === 'measurements' ? this.measurements : this.impulseResponses).values()].map(clone) }),
                    delete: key => operations.push({ type: 'delete', store: name, key: clone(key) })
                };
            }
        };
        queueMicrotask(() => {
            const fail = this.failNextTransaction ||
                (this.failNextIrTransaction && operations.some(operation =>
                    operation.store === 'impulseResponses'));
            this.failNextTransaction = false;
            if (this.failNextIrTransaction && operations.some(operation =>
                operation.store === 'impulseResponses')) this.failNextIrTransaction = false;
            if (fail) {
                const error = this.failNextError || new Error('Simulated IndexedDB transaction failure');
                this.failNextError = null;
                transaction.onerror?.({ target: { error } });
                transaction.onabort?.({ target: { error } });
                return;
            }
            const measurements = new Map(this.measurements);
            const impulseResponses = new Map(this.impulseResponses);
            for (const operation of operations) {
                const records = operation.store === 'measurements' ? measurements : impulseResponses;
                if (operation.type === 'put' || operation.type === 'add') {
                    const key = operation.store === 'measurements'
                        ? operation.value.id
                        : JSON.stringify([operation.value.measurementId, operation.value.pointId]);
                    if (operation.type === 'add' && records.has(key)) {
                        transaction.onabort?.({ target: { error: new Error('ConstraintError') } });
                        return;
                    }
                    records.set(key, clone(operation.value));
                } else {
                    const key = operation.store === 'measurements'
                        ? operation.key
                        : JSON.stringify(operation.key);
                    if (operation.store === 'impulseResponses' && operation.key?.lower) {
                        for (const recordKey of records.keys()) {
                            if (JSON.parse(recordKey)[0] === operation.key.lower[0]) {
                                records.delete(recordKey);
                            }
                        }
                    } else {
                        records.delete(key);
                    }
                }
            }
            this.measurements = measurements;
            this.impulseResponses = impulseResponses;
            transaction.oncomplete?.();
        });
        return transaction;
    }
}

function createStorage(database = new AtomicDatabase()) {
    const storage = new DataStorage();
    storage.openDatabase = async () => database;
    storage.dispatchEvent = () => {};
    storage.requestPersistentStorage = async () => {};
    storage.getStorageEstimate = async () => null;
    return { storage, database };
}

function impulseRecord(measurementId, pointId, value = 1) {
    return {
        measurementId,
        pointId,
        sampleRate: 48000,
        onsetIndex: 1,
        refScale: 1,
        data: Float32Array.from([0, value, 0])
    };
}

test('backup reads metadata and all IR in one readonly transaction without cleanup or backfill', async () => {
    const { storage, database } = createStorage();
    const measurement = { id: 'saved', name: 'Room', points: [{ pointId: 1,
        frequencyResponse: [[100, 0]], ir: { stored: true } }] };
    database.measurements.set(measurement.id, measurement);
    database.impulseResponses.set(JSON.stringify(['saved', 1]), impulseRecord('saved', 1));
    const transaction = database.transaction.bind(database);
    const transactions = [];
    database.transaction = (stores, mode) => { transactions.push([stores, mode]); return transaction(stores, mode); };
    storage.initialize = () => { throw new Error('Initialization must not run'); };
    assert.equal((await storage.readBackupSnapshot())[0].impulseResponses[0].data[1], 1);
    assert.deepEqual(transactions, [[['measurements', 'impulseResponses'], 'readonly']]);
    assert.deepEqual(storage.measurements, []);
    database.impulseResponses.clear();
    await assert.rejects(storage.readBackupSnapshot(), MeasurementExportError);
});

test('backup database opening defers legacy migration until ordinary storage access', async () => {
    const storage = new DataStorage({ backupBridge: null });
    const database = new AtomicDatabase();
    let migrated = 0;
    storage.db = database;
    storage.migrateFromLocalStorage = async () => { migrated++; };
    assert.equal(await storage.openDatabase({ migrate: false }), database);
    assert.equal(migrated, 0);
    assert.equal(await storage.openDatabase(), database);
    assert.equal(migrated, 1);
    await storage.openDatabase();
    assert.equal(migrated, 1);
});

test('backup append commits parent and IR once and preserves existing data on collision or failure', async () => {
    const { storage, database } = createStorage();
    const measurement = { id: 'new', name: 'Room', points: [{ pointId: 1,
        frequencyResponse: [[100, 0]], ir: { stored: true } }] };
    const records = [impulseRecord('new', 1)];
    database.failNextIrTransaction = true;
    await assert.rejects(storage.appendBackupMeasurement(measurement, records));
    assert.equal(database.measurements.size, 0);
    assert.equal(storage.measurements.length, 0);
    await storage.appendBackupMeasurement(measurement, records);
    assert.equal(database.impulseResponses.size, 1);
    await assert.rejects(storage.appendBackupMeasurement({ ...measurement, name: 'Overwrite' }, records));
    assert.equal(database.measurements.get('new').name, 'Room');
    assert.equal(storage.measurements.length, 1);
});

test('measurement parent, IR additions, and point deletions commit atomically', async () => {
    const { storage, database } = createStorage();
    database.impulseResponses.set(JSON.stringify(['measurement-1', 1]),
        impulseRecord('measurement-1', 1));
    const measurement = {
        id: 'measurement-1',
        points: [{ pointId: 2, ir: { stored: true } }],
        _deletedPointIds: [1],
        _originalPoints: [{ pointId: 1 }]
    };
    assert.equal(await storage.putMeasurement(
        measurement,
        [impulseRecord('measurement-1', 2, 0.5)]
    ), true);
    const stored = database.measurements.get('measurement-1');
    assert.equal(stored._deletedPointIds, undefined);
    assert.equal(stored._originalPoints, undefined);
    assert.equal(database.impulseResponses.has(JSON.stringify(['measurement-1', 1])), false);
    assert.equal(database.impulseResponses.get(JSON.stringify(['measurement-1', 2])).data[1], 0.5);
});

test('IR transaction failure leaves candidate metadata and storage unchanged', async () => {
    const { storage, database } = createStorage();
    database.failNextIrTransaction = true;
    const measurement = {
        id: 'measurement-2',
        points: [{ pointId: 1, ir: { stored: true, length: 3 } }]
    };
    assert.equal(await storage.putMeasurement(
        measurement,
        [impulseRecord('measurement-2', 1)]
    ), false);
    assert.equal(storage.irPersistenceAvailable, true);
    assert.equal(measurement.points[0].ir.stored, true);
    assert.equal(database.measurements.has('measurement-2'), false);
    assert.equal(database.impulseResponses.size, 0);
});

test('quota refusal leaves parent and IR storage unchanged', async () => {
    const { storage, database } = createStorage();
    storage.getStorageEstimate = async () => ({ usage: 80, quota: 100 });
    const measurement = {
        id: 'measurement-3',
        points: [{ pointId: 1, ir: { stored: true } }]
    };
    assert.equal(await storage.putMeasurement(
        measurement,
        [impulseRecord('measurement-3', 1)]
    ), false);
    assert.equal(database.measurements.size, 0);
    assert.equal(database.impulseResponses.size, 0);
    assert.equal(measurement.points[0].ir.stored, true);
});

test('standalone point deletion restores memory when its transaction fails', async () => {
    const { storage, database } = createStorage();
    const measurement = {
        id: 'measurement-4',
        points: [{ pointId: 1 }, { pointId: 2 }]
    };
    storage.measurements = [measurement];
    database.measurements.set(measurement.id, clone(measurement));
    database.impulseResponses.set(JSON.stringify([measurement.id, 1]),
        impulseRecord(measurement.id, 1));
    database.failNextTransaction = true;
    assert.equal(await storage.deletePoint(measurement.id, 1), false);
    assert.deepEqual(measurement.points.map(point => point.pointId), [1, 2]);
    assert.deepEqual(database.measurements.get(measurement.id).points.map(point => point.pointId), [1, 2]);
    assert.equal(database.impulseResponses.has(JSON.stringify([measurement.id, 1])), true);
});

test('addMeasurement rolls its in-memory insertion back when persistence is refused', async () => {
    const { storage } = createStorage();
    storage.putMeasurement = async () => false;
    await assert.rejects(
        storage.addMeasurement({ id: 'measurement-5', name: 'Unsaved', points: [] }),
        /could not be saved/
    );
    assert.equal(storage.getMeasurementById('measurement-5'), null);
});

test('additional-point IDB failure keeps the previously committed measurement current', async () => {
    const { storage, database } = createStorage();
    const committed = {
        id: 'measurement-existing',
        name: 'Existing',
        points: [{ pointId: 0, frequencyResponse: [[100, 1]] }]
    };
    storage.measurements = [committed];
    database.measurements.set(committed.id, clone(committed));
    database.failNextIrTransaction = true;

    await assert.rejects(storage.addMeasurement({
        ...committed,
        points: [...committed.points, { pointId: 1, frequencyResponse: [[100, 3]] }]
    }, [impulseRecord(committed.id, 1)]), /could not be saved/);

    assert.strictEqual(storage.getMeasurementById(committed.id), committed);
    assert.deepEqual(storage.getMeasurementById(committed.id).points, committed.points);
    assert.deepEqual(database.measurements.get(committed.id), committed);
    assert.equal(database.impulseResponses.size, 0);
});

function exportableMeasurement() {
    return {
        id: 'measurement-source',
        name: 'Source',
        timestamp: '2026-07-21T00:00:00.000Z',
        points: [{
            pointId: 0,
            frequencyResponse: [[100, 1]],
            ir: { stored: true, length: 3, sampleRate: 48000, onsetIndex: 1 }
        }],
        nextPointId: 1,
        averageFrequencyResponse: [[100, 1]]
    };
}

test('IR-OFF export imports as metadata-only with no IR badge or binary availability', async () => {
    const { storage: source } = createStorage();
    source.measurements = [exportableMeasurement()];
    const json = await source.exportMeasurementToJSON('measurement-source', false);

    const { storage: target, database } = createStorage();
    target.generateId = () => 'measurement-imported-off';
    assert.equal(await target.importMeasurementFromJSON(json), 'measurement-imported-off');

    const imported = target.getMeasurementById('measurement-imported-off');
    assert.equal(imported.points[0].ir, undefined);
    assert.equal(imported.points.every(point => point.ir?.stored), false);
    assert.equal(database.impulseResponses.size, 0);
});

function speakerDistortionRecord() {
    const speakerModel = createSpeakerModel();
    speakerModel.lastCheck = { at: Date.UTC(2026, 10, 14), outcome: 'lower', dv: -1.5 };
    // A NaN with a non-default payload must keep its bits.
    new Uint32Array(speakerModel.channels[0].power.short.L[1].buffer)[3] = 0x7fc00123;
    return {
        id: 'speaker-source',
        name: 'Speaker',
        timestamp: '2026-11-13T09:30:00.000Z',
        savedAt: Date.UTC(2026, 10, 13, 9, 31),
        points: [],
        nextPointId: 0,
        speakerModel
    };
}

const bytesOf = array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

function vibrationRecord() {
    return {
        id: 'vibration-source',
        name: 'Speaker cabinet',
        points: [],
        vibration: {
            frequencies: [20, 25, 31.5],
            amplitudes: [0.025, 0, 0],
            limits: [0.005, 0.006, 0],
            states: ['measured', 'below', 'unavailable'],
            source: 'android',
            sampleRate: 400,
            repeatabilityDb: 0.9,
            aligned: true
        }
    };
}

test('vibration measurements are stored and exported without acoustic response data', async () => {
    const { storage: source, database } = createStorage();
    const record = vibrationRecord();
    assert.equal(measurementKind(exportableMeasurement()), 'frequency');
    assert.equal(measurementKind(speakerDistortionRecord()), 'distortion');
    assert.equal(measurementKind(record), 'vibration');
    assert.equal(recalculateAverages(record).averageFrequencyResponse, undefined);
    await source.addMeasurement(record);
    assert.deepEqual(database.measurements.get(record.id).vibration, record.vibration);
    const [bundle] = await source.readBackupSnapshot();
    assert.deepEqual(bundle.measurement.vibration, record.vibration);
    assert.deepEqual(bundle.impulseResponses, []);

    const json = await source.exportMeasurementToJSON(record.id);
    const { storage: target } = createStorage();
    const id = await target.importMeasurementFromJSON(json);
    assert.deepEqual(target.getMeasurementById(id).vibration, record.vibration);
    assert.deepEqual(target.getMeasurementById(id).points, []);
});

test('a constant vibration recording can be restored with no numeric detection limit', async () => {
    const { storage } = createStorage();
    const record = vibrationRecord();
    Object.assign(record.vibration, {
        states: ['below', 'below', 'below'], limits: [0, 0, 0], amplitudes: [0, 0, 0],
        repeatabilityDb: null, aligned: false
    });
    const id = await storage.importMeasurementFromJSON(JSON.stringify(record));
    assert.deepEqual(storage.getMeasurementById(id).vibration, record.vibration);
    assert.doesNotThrow(() => validateMeasurementBackup(record, []));
});

test('malformed vibration data is rejected in JSON imports and backups', async () => {
    const { storage, database } = createStorage();
    const record = vibrationRecord();
    for (const vibration of [
        null,
        { ...record.vibration, amplitudes: [0.025] },
        { ...record.vibration, limits: [Infinity, 0.006, 0] },
        { ...record.vibration, limits: [0, 0.006, 0] },
        { ...record.vibration, limits: [0.005, 0, 0] },
        { ...record.vibration, frequencies: [25, 20, 31.5] },
        { ...record.vibration, states: ['unknown', 'below', 'unavailable'] },
        { ...record.vibration, source: 'desktop' },
        { ...record.vibration, aligned: undefined }
    ]) {
        const invalid = { ...record, vibration };
        assert.equal(await storage.importMeasurementFromJSON(JSON.stringify(invalid)), null);
        assert.throws(() => validateMeasurementBackup(invalid, []), MeasurementExportError);
    }
    assert.equal(database.measurements.size, 0);
});

test('speakerModel and savedAt round trip bit-exactly through JSON export and import without points', async () => {
    const { storage: source } = createStorage();
    const record = speakerDistortionRecord();
    source.measurements = [record];
    const json = await source.exportMeasurementToJSON('speaker-source', false);
    const exported = JSON.parse(json);
    assert.equal(exported.savedAt, record.savedAt);
    assert.equal(typeof exported.speakerModel.channels[0].checkFig.short.bandSums.f32, 'string');
    assert.equal(typeof exported.speakerModel.channels[0].diagnosis.nx.u16, 'string');

    const { storage: target } = createStorage();
    target.generateId = () => 'speaker-imported';
    assert.equal(await target.importMeasurementFromJSON(json), 'speaker-imported');
    const imported = target.getMeasurementById('speaker-imported');
    assert.equal(imported.savedAt, record.savedAt);
    assert.deepEqual(imported.points, []);
    assert.deepEqual(imported.speakerModel, record.speakerModel);
    const [sourceChannel] = record.speakerModel.channels;
    const [importedChannel] = imported.speakerModel.channels;
    assert.deepEqual(bytesOf(importedChannel.power.short.L[1]), bytesOf(sourceChannel.power.short.L[1]));
    assert.deepEqual(bytesOf(importedChannel.checkFig.short.bandSums), bytesOf(sourceChannel.checkFig.short.bandSums));
    assert.ok(importedChannel.diagnosis.nx instanceof Uint16Array);
});

test('an invalid imported speakerModel is dropped with a warning and the record is kept', async t => {
    const { storage: source } = createStorage();
    const record = speakerDistortionRecord();
    record.speakerModel.channels[0].checkFig.short.bandSums = new Float32Array(149);
    source.measurements = [record];
    const json = await source.exportMeasurementToJSON('speaker-source', false);

    const { storage: target } = createStorage();
    target.generateId = () => 'speaker-invalid';
    const warnings = captureWarnings(t);
    assert.equal(await target.importMeasurementFromJSON(json), 'speaker-invalid');
    warnings.restore();
    assert.equal(warnings.warnings.length, 1);
    const imported = target.getMeasurementById('speaker-invalid');
    assert.equal(imported.speakerModel, undefined);
    assert.equal(imported.name, 'Speaker');
    assert.equal(imported.savedAt, record.savedAt);
});

test('backup snapshot carries speakerModel in its export form and append restores it bit-exactly', async t => {
    const { storage: source, database } = createStorage();
    const record = speakerDistortionRecord();
    database.measurements.set(record.id, record);
    const [bundle] = await source.readBackupSnapshot();
    assert.equal(typeof bundle.measurement.speakerModel.channels[0].diagnosis.nx.u16, 'string');

    const { storage: target } = createStorage();
    const portable = structuredClone(bundle.measurement);
    await target.appendBackupMeasurement(portable, []);
    assert.deepEqual(portable, bundle.measurement);
    const [appended] = target.measurements;
    assert.deepEqual(appended.speakerModel, record.speakerModel);
    assert.deepEqual(bytesOf(appended.speakerModel.channels[0].power.short.L[1]),
        bytesOf(record.speakerModel.channels[0].power.short.L[1]));

    const { storage: invalidTarget } = createStorage();
    const invalid = structuredClone(bundle.measurement);
    invalid.speakerModel.channels[0].diagnosis.nx = { u16: 'AAA' };
    const warnings = captureWarnings(t);
    await invalidTarget.appendBackupMeasurement(invalid, []);
    warnings.restore();
    assert.equal(warnings.warnings.length, 1);
    assert.equal(invalidTarget.measurements[0].speakerModel, undefined);
    assert.equal(invalidTarget.measurements[0].name, 'Speaker');
});

test('measurement export and import preserve supported output widths through sixteen channels', async () => {
    for (const outputChannelCount of [2, 4, 6, 8, 10, 12, 14, 16]) {
        const { storage } = createStorage();
        storage.generateId = () => `measurement-imported-${outputChannelCount}`;
        assert.equal(await storage.importMeasurementFromJSON(JSON.stringify({
            ...exportableMeasurement(), outputChannelCount
        })), `measurement-imported-${outputChannelCount}`);
    }

    const { storage: source } = createStorage();
    source.measurements = [{ ...exportableMeasurement(), outputChannelCount: 16 }];
    const json = await source.exportMeasurementToJSON('measurement-source', false);
    const { storage: target } = createStorage();
    target.generateId = () => 'measurement-imported-16ch';
    assert.equal(await target.importMeasurementFromJSON(json), 'measurement-imported-16ch');
    assert.equal(target.getMeasurementById('measurement-imported-16ch').outputChannelCount, 16);
});

test('the effect pipeline marker round trips through export and import', async () => {
    const effectPipeline = { pluginNames: ['Volume', 'Parametric EQ'] };
    const { storage: source } = createStorage();
    source.measurements = [{ ...exportableMeasurement(), effectPipeline }];
    const json = await source.exportMeasurementToJSON('measurement-source', false);
    const { storage: target } = createStorage();
    target.generateId = () => 'measurement-imported-pipeline';
    assert.equal(await target.importMeasurementFromJSON(json), 'measurement-imported-pipeline');
    assert.deepEqual(target.getMeasurementById('measurement-imported-pipeline').effectPipeline, effectPipeline);

    for (const invalid of [null, {}, { pluginNames: 'Volume' }, { pluginNames: [1] }]) {
        const { storage } = createStorage();
        assert.equal(await storage.importMeasurementFromJSON(JSON.stringify({
            ...exportableMeasurement(), effectPipeline: invalid
        })), null);
    }
});

test('measurement import rejects odd and out-of-range output widths', async () => {
    for (const outputChannelCount of [1, 3, 9, 17]) {
        const { storage } = createStorage();
        assert.equal(await storage.importMeasurementFromJSON(JSON.stringify({
            ...exportableMeasurement(), outputChannelCount
        })), null);
    }
});

test('measurement JSON export includes impulse responses by default', async () => {
    const { storage } = createStorage();
    storage.measurements = [exportableMeasurement()];
    storage.getImpulseResponses = async () => [impulseRecord('measurement-source', 0, 0.75)];

    const exported = JSON.parse(await storage.exportMeasurementToJSON('measurement-source'));

    assert.equal(exported.impulseResponses.length, 1);
    assert.equal(typeof exported.impulseResponses[0].data, 'string');
});

test('IR-ON export imports synchronized metadata and binary availability', async () => {
    const { storage: source } = createStorage();
    source.measurements = [exportableMeasurement()];
    source.getImpulseResponses = async () => [impulseRecord('measurement-source', 0, 0.75)];
    const json = await source.exportMeasurementToJSON('measurement-source', true);

    const { storage: target, database } = createStorage();
    target.generateId = () => 'measurement-imported-on';
    assert.equal(await target.importMeasurementFromJSON(json), 'measurement-imported-on');

    const imported = target.getMeasurementById('measurement-imported-on');
    assert.equal(imported.points[0].ir.stored, true);
    assert.equal(imported.points[0].ir.length, 3);
    assert.equal(imported.points.every(point => point.ir?.stored), true);
    const binary = database.impulseResponses.get(
        JSON.stringify(['measurement-imported-on', 0])
    );
    assert.ok(binary);
    assert.equal(binary.data[1], 0.75);
});

test('IR-ON export fails when the strict IR read fails', async () => {
    const { storage } = createStorage();
    storage.measurements = [exportableMeasurement()];
    storage.getImpulseResponses = async (_measurementId, options) => {
        assert.equal(options.strict, true);
        throw new Error('Simulated IR read failure');
    };

    await assert.rejects(
        storage.exportMeasurementToJSON('measurement-source', true),
        error => error instanceof MeasurementExportError &&
            /IR read failure/.test(error.cause.message)
    );
});

test('IR-ON export requires one stored IR record for every advertised point', async () => {
    const { storage } = createStorage();
    storage.measurements = [exportableMeasurement()];
    storage.getImpulseResponses = async () => [];

    await assert.rejects(
        storage.exportMeasurementToJSON('measurement-source', true),
        error => error instanceof MeasurementExportError
    );
});

test('calibrated measurement export and import retain provenance and corrected IR', async () => {
    const provenance = {
        sourceMeasurementId: 'measurement-loopback-original',
        sourcePointId: 7,
        sourceMeasurementName: 'Interface loopback',
        sourcePointName: 'Left channel',
        sourceTimestamp: '2026-07-24T12:00:00.000Z',
        sampleRate: 48000
    };
    const sourceMeasurement = {
        ...exportableMeasurement(),
        interfaceCalibration: provenance
    };
    const { storage: source } = createStorage();
    source.measurements = [sourceMeasurement];
    source.getImpulseResponses = async () => [
        impulseRecord('measurement-source', 0, 0.625)
    ];
    const json = await source.exportMeasurementToJSON('measurement-source', true);

    const { storage: target, database } = createStorage();
    target.generateId = () => 'measurement-calibrated-import';
    assert.equal(
        await target.importMeasurementFromJSON(json),
        'measurement-calibrated-import'
    );
    const imported = target.getMeasurementById('measurement-calibrated-import');
    assert.deepEqual(imported.interfaceCalibration, provenance);
    assert.equal(imported.points[0].ir.stored, true);
    assert.equal(database.impulseResponses.get(JSON.stringify([
        'measurement-calibrated-import',
        0
    ])).data[1], 0.625);
});

test('calibration provenance remains display-only when importing without IR', async () => {
    const provenance = {
        sourceMeasurementId: 'measurement-source',
        sourcePointId: 0,
        sourceMeasurementName: 'Deleted later',
        sourcePointName: 'Point 1',
        sourceTimestamp: '2026-07-24T12:00:00.000Z',
        sampleRate: 48000
    };
    const { storage: source } = createStorage();
    source.measurements = [{
        ...exportableMeasurement(),
        interfaceCalibration: provenance
    }];
    const json = await source.exportMeasurementToJSON('measurement-source', false);

    const { storage: target, database } = createStorage();
    target.generateId = () => 'measurement-calibrated-metadata-only';
    await target.importMeasurementFromJSON(json);
    const imported = target.getMeasurementById('measurement-calibrated-metadata-only');
    assert.deepEqual(imported.interfaceCalibration, provenance);
    assert.equal(imported.points[0].ir, undefined);
    assert.equal(database.impulseResponses.size, 0);
});

test('invalid embedded IR is ignored and cannot retain exported availability metadata', async () => {
    const { storage, database } = createStorage();
    storage.generateId = () => 'measurement-imported-invalid-ir';
    const exported = exportableMeasurement();
    exported.impulseResponses = [{
        measurementId: exported.id,
        pointId: 0,
        sampleRate: 48000,
        onsetIndex: 1,
        data: 'not-base64!'
    }];

    assert.equal(
        await storage.importMeasurementFromJSON(JSON.stringify(exported)),
        'measurement-imported-invalid-ir'
    );
    assert.equal(storage.getMeasurementById('measurement-imported-invalid-ir').points[0].ir, undefined);
    assert.equal(database.impulseResponses.size, 0);
});

test('bad JSON and bad measurement schema return validation failure without mutation', async () => {
    const { storage } = createStorage();
    assert.equal(await storage.importMeasurementFromJSON('{bad'), null);
    assert.equal(await storage.importMeasurementFromJSON(JSON.stringify({ name: 'Missing points' })), null);
    assert.equal(await storage.importMeasurementFromJSON(JSON.stringify({
        name: 'Invalid device',
        audioInput: { html: '<img src=x onerror=alert(1)>' },
        points: [{ frequencyResponse: [[100, 0]] }]
    })), null);
    assert.equal(await storage.importMeasurementFromJSON(JSON.stringify({
        name: 'Invalid response',
        points: [{ frequencyResponse: [[100, '<script>']] }]
    })), null);
    for (const invalid of [
        { points: [{ frequencyResponse: [[0, 1]] }] },
        { points: [{ frequencyResponse: [[-100, 1]] }] },
        {
            points: [{ frequencyResponse: [[100, 1]] }],
            averageFrequencyResponse: [[0, 1]]
        },
        {
            points: [{ frequencyResponse: [[100, 1]] }],
            interfaceCalibration: {
                sourceMeasurementId: 'measurement-source',
                sourcePointId: 'not-an-integer',
                sourceMeasurementName: 'Source',
                sourcePointName: 'Point',
                sourceTimestamp: '2026-07-24T12:00:00.000Z',
                sampleRate: 48000
            }
        },
        {
            points: [{ frequencyResponse: [[100, 1]] }],
            interfaceCalibration: {
                sourceMeasurementId: 'measurement-source',
                sourcePointId: 0,
                sourceMeasurementName: 'Source',
                sourcePointName: 'Point',
                sourceTimestamp: '2026-07-24T12:00:00.000Z',
                sampleRate: 0
            }
        }
    ]) {
        assert.equal(await storage.importMeasurementFromJSON(JSON.stringify({
            name: 'Invalid frequency',
            ...invalid
        })), null);
    }
    assert.deepEqual(storage.measurements, []);
});

test('import accepts positive non-aligned frequency grids', async () => {
    const { storage } = createStorage();
    storage.generateId = () => 'measurement-positive-grid';
    const measurement = {
        name: 'Positive grid',
        points: [{ frequencyResponse: [[123.5, 1], [41.25, -2]] }],
        averageFrequencyResponse: [[41.25, -2], [123.5, 1]],
        correctedResponse: [[63.75, 0.5]]
    };

    assert.equal(await storage.importMeasurementFromJSON(JSON.stringify(measurement)),
        'measurement-positive-grid');
    assert.deepEqual(storage.getMeasurementById('measurement-positive-grid').points[0]
        .frequencyResponse, measurement.points[0].frequencyResponse);
    assert.equal(storage.getMeasurementById('measurement-positive-grid').correctedResponse, undefined);
});

test('deprecated correctedResponse is removed at every storage boundary', async t => {
    const legacy = {
        id: 'measurement-legacy-correction',
        name: 'Legacy correction',
        points: [{ frequencyResponse: [[100, 1]] }],
        correctedResponse: 'invalid legacy value'
    };
    const storage = new DataStorage();
    storage.dispatchEvent = () => {};
    storage.openDatabase = async () => ({
        transaction: () => ({
            objectStore: () => ({
                index: () => ({
                    openCursor: () => {
                        const request = {};
                        queueMicrotask(() => request.onsuccess?.({
                            target: {
                                result: {
                                    value: structuredClone(legacy),
                                    continue: () => queueMicrotask(() => request.onsuccess?.({
                                        target: { result: null }
                                    }))
                                }
                            }
                        }));
                        return request;
                    }
                })
            })
        })
    });

    await storage.loadMeasurements();
    assert.equal(storage.measurements[0].correctedResponse, undefined);

    const originalLocalStorage = globalThis.localStorage;
    globalThis.localStorage = {
        getItem: key => key === storage.STORAGE_KEY ? JSON.stringify([legacy]) : null
    };
    t.after(() => { globalThis.localStorage = originalLocalStorage; });
    storage.loadFromLocalStorage();
    assert.equal(storage.measurements[0].correctedResponse, undefined);

    const { storage: mutableStorage, database } = createStorage();
    await mutableStorage.addMeasurement(legacy);
    assert.equal(mutableStorage.measurements[0].correctedResponse, undefined);
    assert.equal(database.measurements.get(legacy.id).correctedResponse, undefined);

    await mutableStorage.updateMeasurement(legacy.id, {
        name: 'Updated',
        correctedResponse: [[100, 99]]
    });
    assert.equal(mutableStorage.measurements[0].correctedResponse, undefined);
    assert.equal(database.measurements.get(legacy.id).correctedResponse, undefined);

    mutableStorage.measurements[0].correctedResponse = [[100, 123]];
    const exported = JSON.parse(await mutableStorage.exportMeasurementToJSON(legacy.id, false));
    assert.equal(exported.correctedResponse, undefined);

    const importedId = await mutableStorage.importMeasurementFromJSON(JSON.stringify({
        ...legacy,
        id: 'measurement-imported-legacy-correction'
    }));
    assert.equal(typeof importedId, 'string');
    assert.equal(mutableStorage.getMeasurementById(importedId).correctedResponse, undefined);
});

test('definite IndexedDB unavailability falls back to metadata-only localStorage', async t => {
    const originalLocalStorage = globalThis.localStorage;
    const values = new Map();
    globalThis.localStorage = {
        setItem: (key, value) => values.set(key, value),
        getItem: key => values.get(key) ?? null
    };
    t.after(() => {
        globalThis.localStorage = originalLocalStorage;
    });

    const storage = new DataStorage();
    storage.indexedDbUnavailable = true;
    storage.openDatabase = async () => {
        throw new Error('IndexedDB is unavailable');
    };
    storage.dispatchEvent = () => {};
    const candidate = {
        id: 'measurement-fallback',
        name: 'Fallback',
        points: [{
            pointId: 0,
            frequencyResponse: [[100, 1]],
            ir: { stored: true, length: 3, sampleRate: 48000, onsetIndex: 1 }
        }]
    };

    assert.equal(await storage.addMeasurement(
        candidate,
        [impulseRecord(candidate.id, 0)]
    ), candidate.id);
    assert.equal(candidate.points[0].ir, undefined);
    assert.equal(storage.getMeasurementById(candidate.id).points[0].ir, undefined);
    assert.equal(storage.irPersistenceAvailable, false);
    const persisted = JSON.parse(values.get(storage.STORAGE_KEY));
    assert.equal(persisted[0].points[0].ir, undefined);
    assert.equal(JSON.stringify(persisted).includes('impulseResponses'), false);
});

test('a speaker result keeps its model when IndexedDB is unavailable and localStorage accepts writes', async t => {
    const originalLocalStorage = globalThis.localStorage;
    const values = new Map();
    globalThis.localStorage = { setItem: (key, value) => values.set(key, value) };
    t.after(() => { globalThis.localStorage = originalLocalStorage; });
    t.mock.method(console, 'error', () => {});

    const storage = new DataStorage();
    storage.indexedDbUnavailable = true;
    storage.openDatabase = async () => { throw new Error('IndexedDB is unavailable'); };
    const record = speakerDistortionRecord();
    const model = record.speakerModel;

    assert.equal(await storage.putMeasurement(record), false);
    await assert.rejects(storage.addMeasurement(record), /could not be saved/);
    assert.equal(record.speakerModel, model);
    assert.deepEqual(storage.getAllMeasurements(), []);
    assert.equal(values.size, 0);
});

test('transient IndexedDB failures do not silently fall back to localStorage', async t => {
    const originalLocalStorage = globalThis.localStorage;
    let writes = 0;
    globalThis.localStorage = { setItem: () => { writes += 1; } };
    t.after(() => {
        globalThis.localStorage = originalLocalStorage;
    });
    const { storage, database } = createStorage();
    database.failNextTransaction = true;

    await assert.rejects(
        storage.addMeasurement({ id: 'measurement-transient', name: 'Retry', points: [] }),
        /could not be saved/
    );
    assert.equal(writes, 0);
    assert.equal(storage.irPersistenceAvailable, true);
    assert.deepEqual(storage.measurements, []);
});

test('asynchronous IndexedDB open errors distinguish unavailable from transient failures', async t => {
    const originalIndexedDb = globalThis.indexedDB;
    t.after(() => {
        globalThis.indexedDB = originalIndexedDb;
    });

    for (const [name, unavailable] of [['SecurityError', true], ['UnknownError', false]]) {
        globalThis.indexedDB = {
            open: () => {
                const request = {};
                queueMicrotask(() => {
                    const error = new Error(name);
                    error.name = name;
                    request.onerror?.({ target: { error } });
                });
                return request;
            }
        };
        const storage = new DataStorage();
        await assert.rejects(storage.openDatabase(), error => error.name === name);
        assert.equal(storage.indexedDbUnavailable, unavailable);
    }
});

test('measurement deletion commits through IndexedDB and removes its IR records', async t => {
    const originalKeyRange = globalThis.IDBKeyRange;
    globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
    t.after(() => {
        globalThis.IDBKeyRange = originalKeyRange;
    });
    const { storage, database } = createStorage();
    const measurement = { id: 'measurement-delete-idb', name: 'Delete', points: [] };
    storage.measurements = [measurement];
    database.measurements.set(measurement.id, clone(measurement));
    database.impulseResponses.set(JSON.stringify([measurement.id, 0]),
        impulseRecord(measurement.id, 0));

    assert.equal(await storage.deleteMeasurement(measurement.id), true);
    assert.equal(storage.getMeasurementById(measurement.id), null);
    assert.equal(database.measurements.has(measurement.id), false);
    assert.equal(database.impulseResponses.size, 0);
});

test('measurement deletion falls back to metadata-only localStorage when IndexedDB is unavailable', async t => {
    const originalLocalStorage = globalThis.localStorage;
    const values = new Map();
    globalThis.localStorage = { setItem: (key, value) => values.set(key, value) };
    t.after(() => {
        globalThis.localStorage = originalLocalStorage;
    });
    const storage = new DataStorage();
    storage.indexedDbUnavailable = true;
    storage.openDatabase = async () => { throw new Error('unavailable'); };
    storage.dispatchEvent = () => {};
    storage.measurements = [
        { id: 'measurement-delete-fallback', points: [] },
        {
            id: 'measurement-keep-fallback',
            points: [{ pointId: 0, frequencyResponse: [[100, 1]], ir: { stored: true } }]
        }
    ];

    assert.equal(await storage.deleteMeasurement('measurement-delete-fallback'), true);
    assert.deepEqual(storage.measurements.map(measurement => measurement.id),
        ['measurement-keep-fallback']);
    const persisted = JSON.parse(values.get(storage.STORAGE_KEY));
    assert.deepEqual(persisted.map(measurement => measurement.id), ['measurement-keep-fallback']);
    assert.equal(persisted[0].points[0].ir, undefined);
});

test('failed localStorage deletion restores in-memory state and emits no deletion event', async t => {
    const originalLocalStorage = globalThis.localStorage;
    globalThis.localStorage = { setItem: () => { throw new Error('quota'); } };
    t.after(() => {
        globalThis.localStorage = originalLocalStorage;
    });
    const storage = new DataStorage();
    storage.indexedDbUnavailable = true;
    storage.openDatabase = async () => { throw new Error('unavailable'); };
    let events = 0;
    storage.dispatchEvent = () => { events += 1; };
    const measurements = [
        { id: 'measurement-before', points: [] },
        { id: 'measurement-delete-fails', points: [] },
        { id: 'measurement-after', points: [] }
    ];
    storage.measurements = [...measurements];

    assert.equal(await storage.deleteMeasurement('measurement-delete-fails'), false);
    assert.deepEqual(storage.measurements, measurements);
    assert.equal(events, 0);
});

test('loadMeasurements distinguishes read failure from a successful empty database', async () => {
    const storage = new DataStorage();
    storage.openDatabase = async () => ({
        transaction: () => ({
            objectStore: () => ({
                index: () => ({
                    openCursor: () => {
                        const request = {};
                        queueMicrotask(() => request.onerror?.({
                            target: { error: new Error('Simulated read failure') }
                        }));
                        return request;
                    }
                })
            })
        })
    });

    await assert.rejects(
        storage.loadMeasurements(),
        error => error instanceof MeasurementLoadError && /read failure/.test(error.cause.message)
    );
});

test('startup orphan sweep runs after an empty successful load but not after a load failure', async () => {
    for (const [loadFails, expectedSweeps] of [[false, 1], [true, 0]]) {
        const storage = new DataStorage();
        let sweeps = 0;
        storage.openDatabase = async () => ({});
        storage.loadMeasurements = async () => {
            if (loadFails) throw new MeasurementLoadError(new Error('read failure'));
            storage.measurements = [];
            return [];
        };
        storage.removeOrphanImpulseResponses = async () => { sweeps += 1; };
        storage.loadFromLocalStorage = () => { storage.measurements = []; };

        await storage.initialize();
        assert.equal(sweeps, expectedSweeps);
        assert.equal(storage.loaded, true);
    }
});

test('import quota preflight failure is typed as storage failure and rolls back', async () => {
    const { storage, database } = createStorage();
    storage.generateId = () => 'measurement-import-quota';
    storage.getStorageEstimate = async () => ({ usage: 80, quota: 100 });
    const exported = exportableMeasurement();
    exported.impulseResponses = [{
        ...impulseRecord(exported.id, 0),
        data: storage.encodeFloat32Array(impulseRecord(exported.id, 0).data)
    }];

    await assert.rejects(
        storage.importMeasurementFromJSON(JSON.stringify(exported)),
        error => error instanceof MeasurementImportError && error.kind === 'storage'
    );
    assert.deepEqual(storage.measurements, []);
    assert.equal(database.measurements.size, 0);
    assert.equal(database.impulseResponses.size, 0);
});

test('import QuotaExceeded transaction failure is typed and rolls back atomically', async () => {
    const { storage, database } = createStorage();
    storage.generateId = () => 'measurement-import-idb-quota';
    const quotaError = new Error('IndexedDB quota exceeded');
    quotaError.name = 'QuotaExceededError';
    database.failNextTransaction = true;
    database.failNextError = quotaError;
    const exported = exportableMeasurement();
    exported.impulseResponses = [{
        ...impulseRecord(exported.id, 0),
        data: storage.encodeFloat32Array(impulseRecord(exported.id, 0).data)
    }];

    await assert.rejects(
        storage.importMeasurementFromJSON(JSON.stringify(exported)),
        error => error instanceof MeasurementImportError && error.kind === 'storage'
    );
    assert.deepEqual(storage.measurements, []);
    assert.equal(database.measurements.size, 0);
    assert.equal(database.impulseResponses.size, 0);
});

function multichannelRecord(id = 'measurement-multi') {
    return {
        id,
        name: 'Multi',
        outputChannel: 'multi',
        outputChannels: ['left', '2'],
        sampleRate: 48000,
        sweepLength: 65536,
        nextPointId: 3,
        points: [{
            pointId: 0,
            name: 'Point 1',
            channels: [
                {
                    channel: 'left',
                    frequencyResponse: [[100, 1]],
                    maxSignalLevel: -12,
                    irId: 1,
                    ir: { stored: true, length: 3, sampleRate: 48000, onsetIndex: 1, sweepLimited: true }
                },
                {
                    channel: '2',
                    frequencyResponse: [[100, 3]],
                    maxSignalLevel: -10,
                    irId: 2,
                    ir: { stored: true, length: 3, sampleRate: 48000, onsetIndex: 1 }
                }
            ]
        }],
        channelResponses: [
            { channel: 'left', averageFrequencyResponse: [[100, 1]], maxSignalLevel: -12 },
            { channel: '2', averageFrequencyResponse: [[100, 3]], maxSignalLevel: -10 }
        ],
        averageFrequencyResponse: [[100, 2]],
        maxSignalLevel: -11
    };
}

test('multichannel export and import reconnect every IR and preserve sweep limits', async () => {
    const { storage, database } = createStorage();
    const measurement = multichannelRecord();
    storage.measurements = [measurement];
    const records = [
        { ...impulseRecord(measurement.id, 1), channel: 'wrong' },
        { ...impulseRecord(measurement.id, 2), channel: '2' }
    ];
    storage.getImpulseResponses = async () => records;
    const exported = await storage.exportMeasurementToJSON(measurement.id, true);
    let nextId = 0;
    storage.generateId = () => `imported-${++nextId}`;
    const importedId = await storage.importMeasurementFromJSON(exported);
    const imported = storage.getMeasurementById(importedId);
    assert.equal(imported.outputChannel, 'multi');
    assert.deepEqual(imported.outputChannels, ['left', '2']);
    assert.equal(imported.points[0].channels[0].irId, 1);
    assert.equal(imported.points[0].channels[0].ir.sweepLimited, true);
    assert.equal(imported.points[0].channels[1].ir.sweepLimited, undefined);
    assert.equal(database.impulseResponses.get(JSON.stringify([importedId, 1])).channel, 'left');
    assert.equal(database.impulseResponses.get(JSON.stringify([importedId, 2])).channel, '2');
});

test('multichannel import rejects inconsistent shapes and duplicate IDs', async () => {
    const invalid = [
        { ...multichannelRecord(), outputChannel: 'left' },
        { ...multichannelRecord(), outputChannels: ['left', 'left'] },
        (() => {
            const value = multichannelRecord();
            value.points[0].channels[1].irId = 1;
            return value;
        })(),
        (() => {
            const value = multichannelRecord();
            delete value.channelResponses;
            return value;
        })(),
        (() => {
            const value = multichannelRecord();
            value.points[0].channels[1].channel = '4';
            return value;
        })()
    ];
    for (const value of invalid) {
        const { storage } = createStorage();
        assert.equal(await storage.importMeasurementFromJSON(JSON.stringify(value)), null);
    }
});

test('multichannel import accepts every Ch 1 through Ch 16 token and rejects Ch 17', async () => {
    const channels = ['left', 'right', ...Array.from({ length: 14 }, (_, index) => String(index + 2))];
    const record = multichannelRecord('measurement-import-16ch');
    record.outputChannels = channels;
    record.channelResponses = channels.map(channel => ({
        channel, averageFrequencyResponse: [[100, 0]], maxSignalLevel: -12
    }));
    record.points[0].channels = channels.map(channel => ({
        channel, frequencyResponse: [[100, 0]], maxSignalLevel: -12
    }));

    const { storage } = createStorage();
    storage.generateId = () => 'measurement-imported-16ch';
    assert.equal(await storage.importMeasurementFromJSON(JSON.stringify(record)), 'measurement-imported-16ch');

    record.outputChannels[15] = '16';
    record.channelResponses[15].channel = '16';
    record.points[0].channels[15].channel = '16';
    const rejected = createStorage();
    assert.equal(await rejected.storage.importMeasurementFromJSON(JSON.stringify(record)), null);
});

test('metadata fallback strips flat and multichannel IR metadata consistently', async () => {
    const previousLocalStorage = globalThis.localStorage;
    const writes = [];
    globalThis.localStorage = {
        setItem(key, value) { writes.push([key, JSON.parse(value)]); }
    };
    try {
        const storage = new DataStorage();
        storage.measurements = [
            { id: 'flat', points: [{ pointId: 1, ir: { stored: true } }] },
            multichannelRecord()
        ];
        storage.openDatabase = async () => { throw Object.assign(new Error('unavailable'), { name: 'SecurityError' }); };
        assert.equal(await storage.saveMeasurements(), true);
        const saved = writes.at(-1)[1];
        assert.equal(saved[0].points[0].ir, undefined);
        assert.equal(saved[1].points[0].channels[0].ir, undefined);
        assert.equal(saved[1].points[0].channels[0].irId, undefined);
    } finally {
        globalThis.localStorage = previousLocalStorage;
    }
});

function createBackupBridge() {
    const files = new Map();
    const log = [];
    return {
        files,
        log,
        bridge: {
            async write({ id, json }) {
                log.push(['write', id]);
                files.set(id, json);
                return { ok: true, data: true };
            },
            async remove({ id }) {
                log.push(['remove', id]);
                files.delete(id);
                return { ok: true, data: true };
            },
            async list() {
                log.push(['list']);
                return { ok: true, data: [...files.keys()] };
            }
        }
    };
}

function createBackedUpStorage(bridge, database = new AtomicDatabase()) {
    const storage = new DataStorage({ backupBridge: bridge, backupDelayMs: 0 });
    storage.openDatabase = async () => database;
    storage.dispatchEvent = () => {};
    storage.requestPersistentStorage = async () => {};
    storage.getStorageEstimate = async () => null;
    return { storage, database };
}

function captureWarnings(t) {
    const mocked = t.mock.method(console, 'warn', () => {});
    return {
        warnings: { get length() { return mocked.mock.callCount(); } },
        restore: () => mocked.mock.restore()
    };
}

const settle = ms => new Promise(resolve => setTimeout(resolve, ms));

test('measurement storage without a backup bridge never schedules backups', async () => {
    const { storage } = createStorage();
    assert.equal(storage.hasMeasurementBackups(), false);
    storage.measurements = [exportableMeasurement()];
    storage.scheduleBackup('measurement-source');
    storage.scheduleBackupBackfill();
    assert.equal(storage.backupTimers.size, 0);
    assert.equal(await storage.writeBackup('measurement-source'), false);
    assert.equal(await storage.removeBackup('measurement-source'), false);
    assert.equal(await storage.backfillBackups(), 0);
});

test('desktop measurement saves mirror a full JSON backup and deletions remove it', async () => {
    const backup = createBackupBridge();
    const { storage } = createBackedUpStorage(backup.bridge);
    assert.equal(storage.hasMeasurementBackups(), true);
    storage.generateId = () => 'measurement-backed';

    const measurement = exportableMeasurement();
    delete measurement.id;
    const id = await storage.addMeasurement(measurement, [impulseRecord('measurement-backed', 0, 0.5)]);
    assert.equal(id, 'measurement-backed');
    assert.equal(storage.backupTimers.size, 1);
    storage.getImpulseResponses = async () => [impulseRecord('measurement-backed', 0, 0.5)];
    await storage.flushBackups();
    assert.equal(storage.backupTimers.size, 0);
    assert.equal(storage.backupWrites.size, 0);

    const stored = JSON.parse(backup.files.get('measurement-backed'));
    assert.equal(stored.name, 'Source');
    assert.equal(stored.impulseResponses.length, 1);
    assert.equal(typeof stored.impulseResponses[0].data, 'string');

    const { storage: restored, database: restoredDatabase } = createStorage();
    restored.generateId = () => 'measurement-restored';
    assert.equal(await restored.importMeasurementFromJSON(backup.files.get('measurement-backed')), 'measurement-restored');
    assert.equal(restoredDatabase.impulseResponses.get(JSON.stringify(['measurement-restored', 0])).data[1], 0.5);

    const originalKeyRange = globalThis.IDBKeyRange;
    globalThis.IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) };
    try {
        assert.equal(await storage.deleteMeasurement('measurement-backed'), true);
    } finally {
        globalThis.IDBKeyRange = originalKeyRange;
    }
    await settle(5);
    assert.equal(backup.files.has('measurement-backed'), false);
    assert.deepEqual(backup.log, [['write', 'measurement-backed'], ['remove', 'measurement-backed']]);
});

test('repeated measurement saves collapse into one backup write and a pending backup is cancelled by removal', async () => {
    const backup = createBackupBridge();
    const { storage } = createBackedUpStorage(backup.bridge);
    storage.measurements = [exportableMeasurement()];
    storage.getImpulseResponses = async () => [impulseRecord('measurement-source', 0, 0.75)];

    storage.scheduleBackup('measurement-source');
    storage.scheduleBackup('measurement-source');
    storage.scheduleBackup('');
    assert.equal(storage.backupTimers.size, 1);
    await storage.flushBackups();
    assert.deepEqual(backup.log, [['write', 'measurement-source']]);

    storage.scheduleBackup('measurement-source');
    assert.equal(await storage.removeBackup('measurement-source'), true);
    assert.equal(storage.backupTimers.size, 0);
    await settle(5);
    assert.deepEqual(backup.log, [['write', 'measurement-source'], ['remove', 'measurement-source']]);
});

test('measurement backup keeps the previous full backup when impulse responses cannot be read', async t => {
    const backup = createBackupBridge();
    const { storage } = createBackedUpStorage(backup.bridge);
    storage.measurements = [exportableMeasurement()];
    storage.getImpulseResponses = async () => [impulseRecord('measurement-source', 0, 0.75)];
    assert.equal(await storage.writeBackup('measurement-source'), true);
    const full = backup.files.get('measurement-source');

    storage.getImpulseResponses = async () => { throw new Error('Simulated IR read failure'); };
    const { warnings, restore } = captureWarnings(t);
    try {
        assert.equal(await storage.writeBackup('measurement-source'), false);
        assert.equal(backup.files.get('measurement-source'), full);
        assert.equal(warnings.length, 1);

        assert.equal(await storage.writeBackup('measurement-source', { allowMetadataOnly: true }), true);
        assert.equal(JSON.parse(backup.files.get('measurement-source')).impulseResponses, undefined);

        storage.irPersistenceAvailable = false;
        backup.files.delete('measurement-source');
        assert.equal(await storage.runBackup('measurement-source'), true);
        assert.equal(JSON.parse(backup.files.get('measurement-source')).impulseResponses, undefined);

        storage.exportMeasurementToJSON = async () => { throw new TypeError('unexpected'); };
        assert.equal(await storage.runBackup('measurement-source'), false);
        assert.equal(warnings.length, 2);
        assert.equal(await storage.writeBackup('measurement-missing'), false);
    } finally {
        restore();
    }
});

test('measurement backup reports refused bridge writes, removals and listings', async t => {
    const refusing = {
        async write() { return { ok: false, code: 'storage-failed' }; },
        async remove() { return { ok: false, code: 'storage-failed' }; },
        async list() { return { ok: false, code: 'storage-failed' }; }
    };
    const { storage } = createBackedUpStorage(refusing);
    storage.measurements = [exportableMeasurement()];
    storage.getImpulseResponses = async () => [impulseRecord('measurement-source', 0, 0.75)];
    const { warnings, restore } = captureWarnings(t);
    try {
        await assert.rejects(storage.writeBackup('measurement-source'), /refused: storage-failed/);
        assert.equal(await storage.runBackup('measurement-source'), false);
        assert.equal(await storage.removeBackup('measurement-source'), false);
        await assert.rejects(storage.backfillBackups(), /refused: storage-failed/);
        assert.equal(warnings.length, 2);
    } finally {
        restore();
    }
});

test('measurement backup backfill writes only measurements without a backup file', async () => {
    const backup = createBackupBridge();
    backup.files.set('measurement-existing', '{"name":"kept"}');
    const { storage } = createBackedUpStorage(backup.bridge);
    storage.measurements = [
        exportableMeasurement(),
        { ...exportableMeasurement(), id: 'measurement-existing', name: 'Existing' },
        { ...exportableMeasurement(), id: 'measurement-unreadable', name: 'Unreadable' }
    ];
    storage.getImpulseResponses = async measurementId => {
        if (measurementId === 'measurement-unreadable') return [];
        return [impulseRecord(measurementId, 0, 0.75)];
    };

    assert.equal(await storage.backfillBackups(), 2);
    assert.equal(backup.files.get('measurement-existing'), '{"name":"kept"}');
    assert.equal(JSON.parse(backup.files.get('measurement-source')).impulseResponses.length, 1);
    assert.equal(JSON.parse(backup.files.get('measurement-unreadable')).impulseResponses, undefined);
    assert.deepEqual(backup.log.map(entry => entry[0]), ['list', 'write', 'write']);
});

test('measurement storage schedules a backup backfill once loading has finished', async t => {
    const backup = createBackupBridge();
    const { storage } = createBackedUpStorage(backup.bridge);
    storage.loadMeasurements = async () => {
        storage.measurements = [exportableMeasurement()];
        return storage.measurements;
    };
    storage.removeOrphanImpulseResponses = async () => {};
    storage.getImpulseResponses = async () => [impulseRecord('measurement-source', 0, 0.75)];

    await storage.initialize();
    assert.equal(storage.loaded, true);
    await settle(10);
    assert.equal(backup.files.has('measurement-source'), true);
    assert.deepEqual(backup.log, [['list'], ['write', 'measurement-source']]);

    const failing = createBackedUpStorage({
        async write() { return { ok: true, data: true }; },
        async remove() { return { ok: true, data: true }; },
        async list() { throw new Error('listing exploded'); }
    }).storage;
    const { warnings, restore } = captureWarnings(t);
    try {
        failing.scheduleBackupBackfill();
        await settle(10);
        assert.equal(warnings.length, 1);
    } finally {
        restore();
    }
});
