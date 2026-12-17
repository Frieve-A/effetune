import { getSettingsStorage } from '../../js/settings-storage.js';
/**
 * Data storage utility for measurement data
 * Manages saving/loading from IndexedDB and file export/import
 */

import {
    collectPointIrKeyIds,
    collectStoredIrKeyIds,
    isMultiChannelMeasurement,
    measurementKind,
    validateVibrationMeasurement
} from './measurement-model.js';
import { SUPPORTED_OUTPUT_CHANNEL_COUNTS } from './audio-utils/output-routing.js';
import { validateHarmonicAnalysis } from '../../js/utils/measurement-dsp/analysis.js';
import { validateSpeakerModel } from '../../js/utils/measurement-dsp/speaker-distortion/index.js';

export class MeasurementImportError extends Error {
    constructor(kind, cause = null) {
        super(kind === 'storage'
            ? 'The imported measurement could not be saved.'
            : kind === 'size'
                ? 'The impulse-response WAV file is too large.'
                : 'The measurement file format is invalid.');
        this.name = 'MeasurementImportError';
        this.kind = kind;
        this.cause = cause;
    }
}

export class MeasurementLoadError extends Error {
    constructor(cause) {
        super('Measurements could not be loaded.');
        this.name = 'MeasurementLoadError';
        this.cause = cause;
    }
}

export class MeasurementExportError extends Error {
    constructor(cause = null) {
        super('The measurement could not be exported with its impulse responses.');
        this.name = 'MeasurementExportError';
        this.cause = cause;
    }
}

function isFrequencyResponse(value) {
    return Array.isArray(value) && value.every(entry =>
        Array.isArray(entry) && entry.length >= 2 &&
        Number.isFinite(entry[0]) && entry[0] > 0 && Number.isFinite(entry[1]));
}

// JSON form of the typed arrays of speakerModel: {tag: base64 of the raw bytes}, bit-exact.
// The same base64 helpers encode impulse-response samples.
const SPEAKER_MODEL_ARRAY_TAGS = [['f32', Float32Array], ['f64', Float64Array], ['u16', Uint16Array]];
const BASE64_CHUNK = 0x8000;

function typedArrayToBase64(array) {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    let binary = '';
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK));
    }
    return btoa(binary);
}

function base64ToTypedArray(Type, base64) {
    const binary = atob(base64);
    if (binary.length % Type.BYTES_PER_ELEMENT !== 0) throw new TypeError('Typed array data length is invalid');
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Type(bytes.buffer);
}

export function encodeSpeakerModel(value) {
    const tag = SPEAKER_MODEL_ARRAY_TAGS.find(([, Type]) => value instanceof Type)?.[0];
    if (tag) return { [tag]: typedArrayToBase64(value) };
    if (Array.isArray(value)) return value.map(encodeSpeakerModel);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, encodeSpeakerModel(entry)]));
    }
    return value;
}

export function decodeSpeakerModel(value) {
    if (Array.isArray(value)) return value.map(decodeSpeakerModel);
    if (!value || typeof value !== 'object') return value;
    const keys = Object.keys(value);
    const Type = keys.length === 1 && typeof value[keys[0]] === 'string'
        ? SPEAKER_MODEL_ARRAY_TAGS.find(([tag]) => tag === keys[0])?.[1]
        : undefined;
    if (Type) return base64ToTypedArray(Type, value[keys[0]]);
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, decodeSpeakerModel(entry)]));
}

// Decodes an exported speakerModel; an unusable model is dropped so the measurement itself still loads.
function withImportedSpeakerModel(measurement) {
    if (measurementKind(measurement) !== 'distortion') return measurement;
    const { speakerModel, ...rest } = measurement;
    try {
        const model = decodeSpeakerModel(speakerModel);
        if (!validateSpeakerModel(model)) throw new TypeError('Speaker model layout is invalid');
        return { ...rest, speakerModel: model };
    } catch (error) {
        console.warn('Embedded speaker distortion model was ignored:', error);
        return rest;
    }
}

function normalizeMeasurement(measurement) {
    const normalized = { ...measurement };
    delete normalized.correctedResponse;
    return normalized;
}

// Stored measurement in the portable form shared by JSON export and user-data backup.
function portableMeasurement(measurement) {
    const portable = normalizeMeasurement(measurement);
    if (measurementKind(portable) === 'distortion') portable.speakerModel = encodeSpeakerModel(portable.speakerModel);
    return portable;
}

function mapHarmonicSamples(analysis, transform) {
    return {
        ...analysis,
        orders: analysis.orders.map(order => ({
            ...order,
            data: transform(order.data),
            referenceData: transform(order.referenceData),
            ...(order.order > 1 ? { harmonicReferenceData: transform(order.harmonicReferenceData) } : {})
        }))
    };
}

function hasValidHarmonicRecord(record) {
    return record.harmonicAnalysis === undefined ||
        (validateHarmonicAnalysis(record.harmonicAnalysis) &&
            record.harmonicAnalysis.sampleRate === record.sampleRate);
}

export function validateMeasurementBackup(measurement, records) {
    if (!measurement || typeof measurement.id !== 'string' || !measurement.id ||
        typeof measurement.name !== 'string' || !Array.isArray(measurement.points) ||
        !hasValidImportedScalars(measurement) || !Array.isArray(records)) {
        throw new MeasurementExportError(new TypeError('Invalid measurement'));
    }
    const expected = new Set(measurement.points.flatMap(collectStoredIrKeyIds));
    const seen = new Set();
    for (const record of records) {
        if (record?.measurementId !== measurement.id || !Number.isSafeInteger(record.pointId) ||
            !expected.has(record.pointId) || seen.has(record.pointId) ||
            !(record.data instanceof Float32Array) || !record.data.length ||
            !record.data.every(Number.isFinite) || !Number.isFinite(record.sampleRate) || record.sampleRate <= 0 ||
            !Number.isSafeInteger(record.onsetIndex) || record.onsetIndex < 0 || record.onsetIndex >= record.data.length ||
            !hasValidHarmonicRecord(record)) {
            throw new MeasurementExportError(new TypeError('Invalid stored impulse response'));
        }
        seen.add(record.pointId);
    }
    if (seen.size !== expected.size) throw new MeasurementExportError(new Error('Missing stored impulse responses'));
}

function isIndexedDbUnavailableError(error) {
    return ['SecurityError', 'NotSupportedError', 'InvalidStateError'].includes(error?.name);
}

function metadataOnlyMeasurement(measurement) {
    const metadata = normalizeMeasurement(structuredClone(measurement));
    delete metadata._deletedPointIds;
    delete metadata._originalPoints;
    delete metadata._editSnapshot;
    delete metadata.speakerModel;
    for (const point of metadata.points || []) {
        delete point.ir;
        for (const entry of point.channels || []) {
            delete entry.ir;
            delete entry.irId;
        }
    }
    return metadata;
}

const VALID_OUTPUT_CHANNELS = new Set([
    'left', 'right', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15'
]);

function hasValidCalibration(calibration) {
    return calibration && typeof calibration === 'object' &&
        typeof calibration.sourceMeasurementId === 'string' &&
        Number.isSafeInteger(calibration.sourcePointId) &&
        (calibration.sourceChannel === undefined || typeof calibration.sourceChannel === 'string') &&
        typeof calibration.sourceMeasurementName === 'string' &&
        typeof calibration.sourcePointName === 'string' &&
        typeof calibration.sourceTimestamp === 'string' &&
        Number.isFinite(calibration.sampleRate) && calibration.sampleRate > 0;
}

function hasValidImportedScalars(data) {
    if (measurementKind(data) === 'vibration' && !validateVibrationMeasurement(data)) return false;
    const optionalStrings = [
        'timestamp', 'audioInput', 'inputChannel', 'audioOutput', 'outputChannel'
    ];
    if (optionalStrings.some(key => data[key] !== undefined && typeof data[key] !== 'string')) {
        return false;
    }

    const optionalNumbers = [
        'requestedSampleRate', 'sampleRate', 'sweepMinFreq', 'sweepMaxFreq', 'averaging',
        'correctionLowFreq', 'correctionHighFreq', 'smoothing', 'eqBandCount', 'maxSignalLevel', 'savedAt'
    ];
    if (optionalNumbers.some(key => data[key] !== undefined && !Number.isFinite(data[key]))) {
        return false;
    }
    if (data.sweepBandLimited !== undefined && typeof data.sweepBandLimited !== 'boolean') {
        return false;
    }
    if (data.outputChannelCount !== undefined &&
        !SUPPORTED_OUTPUT_CHANNEL_COUNTS.includes(data.outputChannelCount)) {
        return false;
    }
    if (data.sweepBand !== undefined) {
        const band = data.sweepBand;
        const validRange = range => range && Number.isFinite(range.minFreq) &&
            Number.isFinite(range.maxFreq) && range.minFreq > 0 && range.maxFreq > range.minFreq;
        if (!band || !['off', 'common', 'perChannel'].includes(band.mode) ||
            !validRange(band.common) || !Array.isArray(band.perChannel)) return false;
        const channels = new Set();
        for (const entry of band.perChannel) {
            if (!validRange(entry) || !VALID_OUTPUT_CHANNELS.has(entry.channel) ||
                channels.has(entry.channel)) return false;
            channels.add(entry.channel);
        }
    }
    if (data.sampleRate !== undefined && data.sampleRate <= 0) return false;
    if (data.sweepLength !== undefined && (
        !['number', 'string'].includes(typeof data.sweepLength) ||
        !Number.isFinite(Number(data.sweepLength)) || Number(data.sweepLength) <= 0
    )) return false;
    if (data.nextPointId !== undefined && !Number.isSafeInteger(data.nextPointId)) return false;
    if (data.averageFrequencyResponse !== undefined &&
        !isFrequencyResponse(data.averageFrequencyResponse)) return false;
    if (data.peqParameters !== undefined && !Array.isArray(data.peqParameters)) return false;
    if (data.interfaceCalibration !== undefined && !hasValidCalibration(data.interfaceCalibration)) {
        return false;
    }
    if (data.effectPipeline !== undefined && (!data.effectPipeline ||
        !Array.isArray(data.effectPipeline.pluginNames) ||
        data.effectPipeline.pluginNames.some(name => typeof name !== 'string'))) return false;

    const hasOutputChannels = data.outputChannels !== undefined;
    if (!hasOutputChannels) {
        if (data.interfaceCalibrations !== undefined) return false;
        return data.points.every(point => point && typeof point === 'object' &&
            !Array.isArray(point.channels) &&
            (point.name === undefined || typeof point.name === 'string') &&
            (point.timestamp === undefined || typeof point.timestamp === 'string') &&
            (point.pointId === undefined || Number.isSafeInteger(point.pointId)) &&
            (point.maxSignalLevel === undefined || Number.isFinite(point.maxSignalLevel)) &&
            isFrequencyResponse(point.frequencyResponse));
    }

    if (!Array.isArray(data.outputChannels) || data.outputChannel !== 'multi' ||
        data.outputChannels.length < 2 || new Set(data.outputChannels).size !== data.outputChannels.length ||
        data.outputChannels.some(channel => !VALID_OUTPUT_CHANNELS.has(channel)) ||
        !Array.isArray(data.channelResponses) ||
        data.channelResponses.length !== data.outputChannels.length) {
        return false;
    }
    const responseChannels = new Set();
    for (const entry of data.channelResponses) {
        if (!entry || !data.outputChannels.includes(entry.channel) ||
            responseChannels.has(entry.channel) ||
            !isFrequencyResponse(entry.averageFrequencyResponse) ||
            (entry.maxSignalLevel !== undefined && !Number.isFinite(entry.maxSignalLevel))) {
            return false;
        }
        responseChannels.add(entry.channel);
    }
    if (data.interfaceCalibration !== undefined && data.interfaceCalibrations !== undefined) return false;
    if (data.interfaceCalibrations !== undefined) {
        if (!Array.isArray(data.interfaceCalibrations)) return false;
        const calibrationChannels = new Set();
        for (const calibration of data.interfaceCalibrations) {
            if (!hasValidCalibration(calibration) ||
                !data.outputChannels.includes(calibration.channel) ||
                calibrationChannels.has(calibration.channel)) return false;
            calibrationChannels.add(calibration.channel);
        }
    }

    const ids = new Set();
    for (const point of data.points) {
        if (!point || typeof point !== 'object' || !Number.isSafeInteger(point.pointId) ||
            point.pointId < 0 || ids.has(point.pointId) ||
            (point.name !== undefined && typeof point.name !== 'string') ||
            (point.timestamp !== undefined && typeof point.timestamp !== 'string') ||
            !Array.isArray(point.channels) || point.channels.length !== data.outputChannels.length) {
            return false;
        }
        ids.add(point.pointId);
        for (let index = 0; index < point.channels.length; index += 1) {
            const entry = point.channels[index];
            if (!entry || entry.channel !== data.outputChannels[index] ||
                !isFrequencyResponse(entry.frequencyResponse) ||
                (entry.maxSignalLevel !== undefined && !Number.isFinite(entry.maxSignalLevel))) {
                return false;
            }
            if (entry.irId !== undefined) {
                if (!Number.isSafeInteger(entry.irId) || entry.irId < 0 || ids.has(entry.irId)) return false;
                ids.add(entry.irId);
            }
        }
    }
    return true;
}

export class DataStorage {
    constructor(options = {}) {
        this.STORAGE_KEY = 'frequency_response_measurements';
        this.DO_NOT_WARN_KEY = 'do_not_warn_on_delete';
        this.USER_SETTINGS_KEY = 'user_settings';
        this.PEQ_SETTINGS_KEY = 'peq_settings';
        this.DB_NAME = 'frequencyResponseDB';
        this.DB_VERSION = 2;
        this.STORE_NAME = 'measurements';
        this.SETTINGS_STORE = 'settings';
        this.IR_STORE = 'impulseResponses';
        this.db = null;
        this.migrationPromise = null;
        this.measurements = [];
        this.loaded = false;
        this.irPersistenceAvailable = true;
        this.indexedDbUnavailable = false;

        // Desktop app: every saved measurement is mirrored as a JSON file in
        // application data through the main process (see measurement-backup-ipc).
        this.backupBridge = options.backupBridge !== undefined
            ? options.backupBridge
            : (globalThis.window?.electronAPI?.measurementBackupV1 ?? null);
        this.backupDelayMs = Number.isFinite(options.backupDelayMs) ? options.backupDelayMs : 1500;
        this.backupTimers = new Map();
        this.backupWrites = new Map();
        this.installBackupFlushListeners();

        // Event names for data changes
        this.EVENTS = {
            MEASUREMENT_ADDED: 'measurement-added',
            MEASUREMENT_UPDATED: 'measurement-updated',
            MEASUREMENT_DELETED: 'measurement-deleted',
            MEASUREMENTS_LOADED: 'measurements-loaded'
        };
    }

    /**
     * Initialize the data storage
     */
    async initialize() {
        if (this.loaded) return;
        
        try {
            await this.openDatabase();
        } catch (error) {
            console.error('Error opening measurement database:', error);
            this.loadFromLocalStorage();
            if (this.indexedDbUnavailable) this.irPersistenceAvailable = false;
            this.loaded = true;
            return;
        }

        try {
            await this.loadMeasurements();
        } catch (error) {
            console.error('Error loading measurement database:', error);
            this.loadFromLocalStorage();
            this.loaded = true;
            return;
        }

        try {
            await this.removeOrphanImpulseResponses();
        } catch (error) {
            console.error('Error removing orphan impulse responses:', error);
        }
        this.loaded = true;
        this.scheduleBackupBackfill();
    }

    /**
     * Open and initialize the IndexedDB database
     * @returns {Promise} Promise that resolves when DB is ready
     */
    openDatabase({ migrate = true } = {}) {
        const finishOpen = async db => {
            if (migrate) {
                this.migrationPromise ??= this.migrateFromLocalStorage().catch(error => {
                    console.error('Migration error:', error);
                });
                await this.migrationPromise;
            }
            return db;
        };
        return new Promise((resolve, reject) => {
            if (this.db) {
                resolve(finishOpen(this.db));
                return;
            }

            if (!globalThis.indexedDB) {
                this.indexedDbUnavailable = true;
                reject(new Error('Your browser does not support IndexedDB'));
                return;
            }

            let request;
            try {
                request = globalThis.indexedDB.open(this.DB_NAME, this.DB_VERSION);
            } catch (error) {
                this.indexedDbUnavailable = isIndexedDbUnavailableError(error);
                reject(error);
                return;
            }

            request.onerror = (event) => {
                const error = event.target.error;
                this.indexedDbUnavailable = isIndexedDbUnavailableError(error);
                console.error('IndexedDB error:', error);
                reject(error);
            };

            request.onupgradeneeded = (event) => {
                const db = event.target.result;
                
                // Create measurements store with id as key path
                if (!db.objectStoreNames.contains(this.STORE_NAME)) {
                    const store = db.createObjectStore(this.STORE_NAME, { keyPath: 'id' });
                    store.createIndex('timestamp', 'timestamp', { unique: false });
                }
                
                // Create settings store
                if (!db.objectStoreNames.contains(this.SETTINGS_STORE)) {
                    db.createObjectStore(this.SETTINGS_STORE, { keyPath: 'key' });
                }

                if (!db.objectStoreNames.contains(this.IR_STORE)) {
                    const irStore = db.createObjectStore(this.IR_STORE, {
                        keyPath: ['measurementId', 'pointId']
                    });
                    irStore.createIndex('measurementId', 'measurementId', { unique: false });
                }
            };

            request.onsuccess = (event) => {
                this.db = event.target.result;
                
                resolve(finishOpen(this.db));
            };
        });
    }

    /**
     * Migrate data from localStorage to IndexedDB if needed
     */
    async migrateFromLocalStorage() {
        try {
            // Check if we already migrated
            const migrationDone = localStorage.getItem('indexeddb_migration_complete');
            if (migrationDone === 'true') {
                return;
            }

            // Check if there's data to migrate
            const storedData = localStorage.getItem(this.STORAGE_KEY);
            if (!storedData) {
                localStorage.setItem('indexeddb_migration_complete', 'true');
                return;
            }

            const measurements = JSON.parse(storedData);
            
            if (Array.isArray(measurements) && measurements.length > 0) {
                const transaction = this.db.transaction([this.STORE_NAME], 'readwrite');
                const store = transaction.objectStore(this.STORE_NAME);
                
                // Add each measurement to the store
                for (const measurement of measurements) {
                    store.put(normalizeMeasurement(measurement));
                }
                
                // Migrate the "do not warn" setting
                const doNotWarn = localStorage.getItem(this.DO_NOT_WARN_KEY) === 'true';
                const settingsTransaction = this.db.transaction([this.SETTINGS_STORE], 'readwrite');
                const settingsStore = settingsTransaction.objectStore(this.SETTINGS_STORE);
                settingsStore.put({ key: this.DO_NOT_WARN_KEY, value: doNotWarn });
                
                return new Promise((resolve, reject) => {
                    transaction.oncomplete = () => {
                        localStorage.setItem('indexeddb_migration_complete', 'true');
                        resolve();
                    };
                    transaction.onerror = (event) => {
                        console.error('Migration failed:', event.target.error);
                        reject(event.target.error);
                    };
                });
            }
            
            localStorage.setItem('indexeddb_migration_complete', 'true');
            
        } catch (error) {
            console.error('Error during migration:', error);
            throw error;
        }
    }

    /**
     * Load measurements from IndexedDB
     */
    async loadMeasurements() {
        try {
            const db = await this.openDatabase();
            return await new Promise((resolve, reject) => {
                const transaction = db.transaction([this.STORE_NAME], 'readonly');
                const store = transaction.objectStore(this.STORE_NAME);
                const index = store.index('timestamp');
                
                // Use index to get measurements sorted by timestamp (descending)
                const request = index.openCursor(null, 'prev');
                const measurements = [];
                
                request.onsuccess = (event) => {
                    const cursor = event.target.result;
                    if (cursor) {
                        measurements.push(normalizeMeasurement(cursor.value));
                        cursor.continue();
                    } else {
                        // Done iterating
                        this.measurements = measurements;
                        
                        // Notify UI that measurements are loaded
                        this.dispatchEvent(this.EVENTS.MEASUREMENTS_LOADED, { 
                            count: measurements.length 
                        });
                        
                        resolve(this.measurements);
                    }
                };
                
                request.onerror = (event) => {
                    console.error('Error loading measurements:', event.target.error);
                    reject(event.target.error);
                };
            });
        } catch (error) {
            console.error('Error loading measurements:', error);
            throw new MeasurementLoadError(error);
        }
    }

    /**
     * Fallback to load from localStorage if IndexedDB fails
     */
    loadFromLocalStorage() {
        try {
            const storedData = localStorage.getItem(this.STORAGE_KEY);
            if (storedData) {
                this.measurements = JSON.parse(storedData).map(normalizeMeasurement);
                console.log(`Loaded ${this.measurements.length} measurements from localStorage (fallback)`);
            } else {
                this.measurements = [];
            }
        } catch (error) {
            console.error('Error loading measurements from localStorage:', error);
            this.measurements = [];
        }
        return this.measurements;
    }

    /**
     * Save measurements to IndexedDB
     */
    async saveMeasurements() {
        try {
            const db = await this.openDatabase();
            
            return new Promise((resolve, reject) => {
                const transaction = db.transaction([this.STORE_NAME], 'readwrite');
                const store = transaction.objectStore(this.STORE_NAME);
                
                for (const measurement of this.measurements) {
                    store.put(normalizeMeasurement(measurement));
                }
                
                transaction.oncomplete = () => {
                    for (const measurement of this.measurements) this.scheduleBackup(measurement.id);
                    resolve(true);
                };
                
                transaction.onerror = (event) => {
                    console.error('Error saving measurements:', event.target.error);
                    
                    // Fallback to localStorage
                    try {
                        localStorage.setItem(
                            this.STORAGE_KEY,
                            JSON.stringify(this.measurements.map(metadataOnlyMeasurement))
                        );
                        console.log('Saved measurements to localStorage (fallback)');
                        resolve(true);
                    } catch (err) {
                        console.error('Failed to save to localStorage:', err);
                        reject(err);
                    }
                };
            });
        } catch (error) {
            console.error('Error in saveMeasurements:', error);
            
            // Fallback to localStorage
            try {
                localStorage.setItem(
                    this.STORAGE_KEY,
                    JSON.stringify(this.measurements.map(metadataOnlyMeasurement))
                );
                console.log('Saved measurements to localStorage (fallback)');
                return true;
            } catch (err) {
                console.error('Failed to save to localStorage:', err);
                return false;
            }
        }
    }

    async putMeasurement(measurement, impulseResponses = [], options = {}) {
        const records = Array.isArray(impulseResponses)
            ? impulseResponses
            : impulseResponses ? [impulseResponses] : [];
        const deletedPointIds = Array.isArray(measurement._deletedPointIds)
            ? measurement._deletedPointIds
            : [];
        const storedMeasurement = normalizeMeasurement(measurement);
        delete storedMeasurement._deletedPointIds;
        delete storedMeasurement._originalPoints;
        delete storedMeasurement._editSnapshot;
        const kind = measurementKind(storedMeasurement);
        if (kind === 'vibration' && (!validateVibrationMeasurement(storedMeasurement) || records.length)) {
            console.error('Invalid vibration measurement');
            return false;
        }
        try {
            const db = await this.openDatabase();
            const needsIrStore = records.length > 0 || deletedPointIds.length > 0;
            if (records.length) await this.ensureImpulseResponseQuota(records);
            const stores = needsIrStore ? [this.STORE_NAME, this.IR_STORE] : [this.STORE_NAME];
            await new Promise((resolve, reject) => {
                const transaction = db.transaction(stores, 'readwrite');
                const measurementStore = transaction.objectStore(this.STORE_NAME);
                if (options.appendOnly) measurementStore.add(storedMeasurement);
                else measurementStore.put(storedMeasurement);
                if (needsIrStore) {
                    const irStore = transaction.objectStore(this.IR_STORE);
                    for (const record of records) irStore.put(record);
                    for (const pointId of deletedPointIds) irStore.delete([measurement.id, pointId]);
                }
                transaction.oncomplete = () => resolve();
                transaction.onerror = event => reject(event.target.error);
                transaction.onabort = event => reject(event.target.error || new Error('Measurement save was cancelled'));
            });
            if (records.length) await this.requestPersistentStorage();
            this.scheduleBackup(storedMeasurement.id);
            return true;
        } catch (error) {
            console.error('Error saving measurement record:', error);
            if (this.indexedDbUnavailable && kind !== 'distortion' &&
                options.requireImpulseResponses !== true && options.appendOnly !== true) {
                return this.saveMetadataFallback(measurement);
            }
            return false;
        }
    }

    async readBackupSnapshot() {
        let bundles;
        try {
            const db = await this.openDatabase({ migrate: false });
            bundles = await new Promise((resolve, reject) => {
                const transaction = db.transaction([this.STORE_NAME, this.IR_STORE], 'readonly');
                const measurements = transaction.objectStore(this.STORE_NAME).getAll();
                const responses = transaction.objectStore(this.IR_STORE).getAll();
                transaction.oncomplete = () => {
                    const byId = new Map();
                    for (const record of responses.result) {
                        if (!byId.has(record.measurementId)) byId.set(record.measurementId, []);
                        byId.get(record.measurementId).push(record);
                    }
                    resolve(measurements.result.map(measurement => ({
                        measurement: portableMeasurement(measurement),
                        impulseResponses: byId.get(measurement.id) || []
                    })));
                };
                transaction.onerror = event => reject(event.target.error);
                transaction.onabort = event => reject(event.target.error || new Error('Measurement read was cancelled'));
            });
            if (globalThis.localStorage?.getItem('indexeddb_migration_complete') !== 'true') {
                const serialized = globalThis.localStorage?.getItem(this.STORAGE_KEY);
                const legacy = serialized ? JSON.parse(serialized) : [];
                if (!Array.isArray(legacy)) throw new TypeError('Invalid legacy measurements');
                const savedIds = new Set(bundles.map(bundle => bundle.measurement.id));
                for (const measurement of legacy) {
                    if (savedIds.has(measurement.id)) throw new Error('Legacy measurement migration is incomplete');
                    bundles.push({ measurement, impulseResponses: [] });
                }
            }
        } catch (error) {
            if (!this.indexedDbUnavailable) throw new MeasurementLoadError(error);
            const serialized = localStorage.getItem(this.STORAGE_KEY);
            const measurements = serialized === null ? [] : JSON.parse(serialized);
            if (!Array.isArray(measurements)) throw new MeasurementLoadError(new TypeError('Invalid measurements'));
            bundles = measurements.map(measurement => ({ measurement, impulseResponses: [] }));
        }
        for (const bundle of bundles) validateMeasurementBackup(bundle.measurement, bundle.impulseResponses);
        return bundles;
    }

    async appendBackupMeasurement(portable, impulseResponses) {
        const measurement = withImportedSpeakerModel(portable);
        validateMeasurementBackup(measurement, impulseResponses);
        if (!await this.putMeasurement(measurement, impulseResponses, { appendOnly: true, requireImpulseResponses: true })) {
            throw new MeasurementImportError('storage');
        }
        this.measurements.unshift(structuredClone(measurement));
        this.dispatchEvent(this.EVENTS.MEASUREMENT_ADDED, { measurement });
        if (!this.backupBridge) return { mirrorWarning: false };
        clearTimeout(this.backupTimers.get(measurement.id));
        this.backupTimers.delete(measurement.id);
        return { mirrorWarning: !await this.runBackup(measurement.id) };
    }

    saveMetadataFallback(measurement) {
        const metadataOnly = metadataOnlyMeasurement(measurement);

        const measurements = [...this.measurements];
        const existingIndex = measurements.findIndex(candidate => candidate.id === metadataOnly.id);
        if (existingIndex >= 0) measurements[existingIndex] = metadataOnly;
        else measurements.unshift(metadataOnly);

        try {
            localStorage.setItem(this.STORAGE_KEY, JSON.stringify(measurements));
            for (const point of measurement.points || []) {
                delete point.ir;
                for (const entry of point.channels || []) {
                    delete entry.ir;
                    delete entry.irId;
                }
            }
            for (const key of Object.keys(measurement)) delete measurement[key];
            Object.assign(measurement, metadataOnly);
            this.irPersistenceAvailable = false;
            this.scheduleBackup(metadataOnly.id);
            return true;
        } catch (error) {
            console.error('Failed to save measurement metadata to localStorage:', error);
            return false;
        }
    }

    async putImpulseResponse(record) {
        if (!record?.measurementId || !Number.isSafeInteger(record.pointId) ||
            !(record.data instanceof Float32Array)) {
            throw new TypeError('Impulse response record is invalid');
        }
        const db = await this.openDatabase();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction([this.IR_STORE], 'readwrite');
            transaction.objectStore(this.IR_STORE).put(record);
            transaction.oncomplete = () => resolve();
            transaction.onerror = event => reject(event.target.error);
        });
        await this.requestPersistentStorage();
        this.scheduleBackup(record.measurementId);
        return true;
    }

    async getImpulseResponse(measurementId, pointId) {
        try {
            const db = await this.openDatabase();
            return await new Promise((resolve, reject) => {
                const request = db.transaction([this.IR_STORE], 'readonly')
                    .objectStore(this.IR_STORE).get([measurementId, pointId]);
                request.onsuccess = () => resolve(request.result || null);
                request.onerror = event => reject(event.target.error);
            });
        } catch (error) {
            console.error('Error loading impulse response:', error);
            return null;
        }
    }

    async getImpulseResponses(measurementId, { strict = false } = {}) {
        try {
            const db = await this.openDatabase();
            return await new Promise((resolve, reject) => {
                const store = db.transaction([this.IR_STORE], 'readonly').objectStore(this.IR_STORE);
                const request = store.index('measurementId').getAll(measurementId);
                request.onsuccess = () => resolve(request.result || []);
                request.onerror = event => reject(event.target.error);
            });
        } catch (error) {
            console.error('Error loading impulse responses:', error);
            if (strict) throw error;
            return [];
        }
    }

    async deletePoint(measurementId, pointId) {
        const measurement = this.getMeasurementById(measurementId);
        if (!measurement) return false;
        const points = measurement.points || [];
        const index = points.findIndex(point => point.pointId === pointId);
        if (index < 0) return false;
        const deletedPoint = points[index];
        measurement.points = points.filter(point => point.pointId !== pointId);
        try {
            const db = await this.openDatabase();
            await new Promise((resolve, reject) => {
                const transaction = db.transaction([this.STORE_NAME, this.IR_STORE], 'readwrite');
                transaction.objectStore(this.STORE_NAME).put(measurement);
                const irStore = transaction.objectStore(this.IR_STORE);
                for (const irKey of collectPointIrKeyIds(deletedPoint)) {
                    irStore.delete([measurementId, irKey]);
                }
                transaction.oncomplete = () => resolve();
                transaction.onerror = event => reject(event.target.error);
                transaction.onabort = event => reject(
                    event.target.error || new Error('Point deletion was cancelled')
                );
            });
            this.scheduleBackup(measurementId);
            return true;
        } catch (error) {
            console.error('Error deleting measurement point:', error);
            measurement.points = points;
            return false;
        }
    }

    async removeOrphanImpulseResponses() {
        if (!this.db?.objectStoreNames.contains(this.IR_STORE)) return;
        const known = new Set(this.measurements.map(measurement => measurement.id));
        await new Promise((resolve, reject) => {
            const transaction = this.db.transaction([this.IR_STORE], 'readwrite');
            const request = transaction.objectStore(this.IR_STORE).openCursor();
            request.onsuccess = event => {
                const cursor = event.target.result;
                if (!cursor) return;
                if (!known.has(cursor.value.measurementId)) cursor.delete();
                cursor.continue();
            };
            transaction.oncomplete = () => resolve();
            transaction.onerror = event => reject(event.target.error);
        });
    }

    async requestPersistentStorage() {
        if (this._persistenceRequested) return;
        this._persistenceRequested = true;
        try {
            await navigator.storage?.persist?.();
        } catch (error) {
            console.warn('Persistent measurement storage could not be requested:', error);
        }
    }

    async getStorageEstimate() {
        try {
            return await navigator.storage?.estimate?.() || null;
        } catch (error) {
            console.warn('Measurement storage usage is unavailable:', error);
            return null;
        }
    }

    async getMeasurementStorageSizes(measurements) {
        const encoder = new TextEncoder();
        const sizeOf = record => {
            let sampleBytes = 0;
            const metadata = JSON.stringify(record, (_key, value) => {
                if (!ArrayBuffer.isView(value)) return value;
                sampleBytes += value.byteLength;
                return undefined;
            });
            return encoder.encode(metadata).byteLength + sampleBytes;
        };
        const sizes = new Map(measurements.map(measurement => [measurement.id, sizeOf(measurement)]));
        if (!sizes.size || this.irPersistenceAvailable === false) return sizes;
        const db = await this.openDatabase();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction([this.IR_STORE], 'readonly');
            const request = transaction.objectStore(this.IR_STORE).openCursor();
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor) return;
                const record = cursor.value;
                if (sizes.has(record.measurementId)) {
                    sizes.set(record.measurementId, sizes.get(record.measurementId) + sizeOf(record));
                }
                cursor.continue();
            };
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
        });
        return sizes;
    }

    async ensureImpulseResponseQuota(records) {
        const estimate = await this.getStorageEstimate();
        if (!estimate || !Number.isFinite(estimate.usage) || !Number.isFinite(estimate.quota)) return;
        const addedBytes = records.reduce((total, record) => total + (record.data?.byteLength || 0) +
            (record.harmonicAnalysis?.orders || []).reduce((bytes, order) =>
                bytes + (order.data?.byteLength || 0) + (order.referenceData?.byteLength || 0) +
                    (order.harmonicReferenceData?.byteLength || 0), 0), 0);
        if (estimate.usage + addedBytes > estimate.quota * 0.8) {
            throw new Error('Measurement storage is nearly full. Delete old measurements and try again.');
        }
    }

    /**
     * Get the "do not warn on delete" setting
     */
    async getDoNotWarnSetting() {
        if (globalThis.window?.electronAPI?.settingsStorage) {
            return getSettingsStorage().getItem(this.DO_NOT_WARN_KEY) === 'true';
        }
        try {
            const db = await this.openDatabase();
            
            return new Promise((resolve, reject) => {
                const transaction = db.transaction([this.SETTINGS_STORE], 'readonly');
                const store = transaction.objectStore(this.SETTINGS_STORE);
                const request = store.get(this.DO_NOT_WARN_KEY);
                
                request.onsuccess = (event) => {
                    const result = event.target.result;
                    if (result) {
                        resolve(result.value);
                    } else {
                        resolve(false);
                    }
                };
                
                request.onerror = (event) => {
                    console.error('Error getting setting:', event.target.error);
                    // Fallback to localStorage
                    try {
                        resolve(localStorage.getItem(this.DO_NOT_WARN_KEY) === 'true');
                    } catch (err) {
                        resolve(false);
                    }
                };
            });
        } catch (error) {
            console.error('Error in getDoNotWarnSetting:', error);
            // Fallback to localStorage
            try {
                return localStorage.getItem(this.DO_NOT_WARN_KEY) === 'true';
            } catch (err) {
                return false;
            }
        }
    }

    /**
     * Set the "do not warn on delete" setting
     * @param {boolean} value - Whether to skip delete warnings
     */
    async setDoNotWarnSetting(value) {
        if (globalThis.window?.electronAPI?.settingsStorage) {
            getSettingsStorage().setItem(this.DO_NOT_WARN_KEY, String(value));
            return true;
        }
        try {
            const db = await this.openDatabase();
            
            return new Promise((resolve, reject) => {
                const transaction = db.transaction([this.SETTINGS_STORE], 'readwrite');
                const store = transaction.objectStore(this.SETTINGS_STORE);
                const request = store.put({ key: this.DO_NOT_WARN_KEY, value: value });
                
                transaction.oncomplete = () => {
                    // Also save to localStorage as a fallback
                    try {
                        localStorage.setItem(this.DO_NOT_WARN_KEY, value.toString());
                    } catch (e) {
                        console.warn('Failed to save setting to localStorage:', e);
                    }
                    resolve(true);
                };
                
                transaction.onerror = (event) => {
                    console.error('Error saving setting:', event.target.error);
                    // Try localStorage as fallback
                    try {
                        localStorage.setItem(this.DO_NOT_WARN_KEY, value.toString());
                        resolve(true);
                    } catch (err) {
                        reject(err);
                    }
                };
            });
        } catch (error) {
            console.error('Error in setDoNotWarnSetting:', error);
            // Fallback to localStorage
            try {
                localStorage.setItem(this.DO_NOT_WARN_KEY, value.toString());
                return true;
            } catch (err) {
                return false;
            }
        }
    }

    /**
     * Get all measurements
     * @returns {Array} Array of measurement objects
     */
    getAllMeasurements() {
        return [...this.measurements];
    }

    /**
     * Get measurement by ID
     * @param {string} id - Measurement ID
     * @returns {Object|null} Measurement object or null if not found
     */
    getMeasurementById(id) {
        return this.measurements.find(m => m.id === id) || null;
    }

    /**
     * Get the most recent measurement
     * @returns {Object|null} Most recent measurement or null if none exist
     */
    getLatestMeasurement() {
        if (this.measurements.length === 0) {
            return null;
        }
        return this.measurements[0]; // Measurements are stored with newest first
    }

    /**
     * Add a measurement or update if it already exists with the same ID
     * @param {Object} measurement - Measurement object
     * @returns {string} ID of the new or updated measurement
     */
    async addMeasurement(measurement, impulseResponseRecords = [], options = {}) {
        // Ensure measurement has an ID and timestamp
        const measurementId = measurement.id || this.generateId();
        
        const newMeasurement = normalizeMeasurement({
            ...measurement,
            id: measurementId,
            timestamp: measurement.timestamp || new Date().toISOString()
        });

        // Check if measurement with this ID already exists
        const existingIndex = this.measurements.findIndex(m => m.id === measurementId);
        
        if (existingIndex !== -1) {
            // Update existing measurement
            const updatedMeasurement = normalizeMeasurement({
                ...newMeasurement,
                lastModified: new Date().toISOString()
            });
            
            const saved = await this.putMeasurement(updatedMeasurement, impulseResponseRecords, options);
            if (!saved) {
                throw new Error('The measurement could not be saved.');
            }
            this.measurements[existingIndex] = updatedMeasurement;
            
            // Notify UI of updated measurement
            this.dispatchEvent(this.EVENTS.MEASUREMENT_UPDATED, {
                measurement: updatedMeasurement
            });
        } else {
            const saved = await this.putMeasurement(newMeasurement, impulseResponseRecords, options);
            if (!saved) {
                throw new Error('The measurement could not be saved.');
            }
            // Add new measurement to the beginning (newest first)
            this.measurements.unshift(newMeasurement);
            
            // Notify UI of new measurement
            this.dispatchEvent(this.EVENTS.MEASUREMENT_ADDED, {
                measurement: newMeasurement
            });
        }
        
        return measurementId;
    }

    /**
     * Update an existing measurement
     * @param {string} id - Measurement ID
     * @param {Object} updatedData - Updated measurement data
     * @returns {boolean} Success status
     */
    async updateMeasurement(id, updatedData) {
        const index = this.measurements.findIndex(m => m.id === id);
        if (index === -1) {
            return false;
        }

        // Update the measurement
        const updatedMeasurement = normalizeMeasurement({
            ...this.measurements[index],
            ...updatedData,
            id: id, // Ensure ID doesn't change
            lastModified: new Date().toISOString()
        });
        const saved = await this.putMeasurement(updatedMeasurement);
        if (!saved) {
            return false;
        }
        delete updatedMeasurement._deletedPointIds;
        delete updatedMeasurement._originalPoints;
        delete updatedMeasurement._editSnapshot;
        this.measurements[index] = updatedMeasurement;
        
        // Notify UI of updated measurement
        this.dispatchEvent(this.EVENTS.MEASUREMENT_UPDATED, {
            measurement: updatedMeasurement
        });
        
        return true;
    }

    /**
     * Delete a measurement
     * @param {string} id - ID of measurement to delete
     * @returns {boolean} Success status
     */
    async deleteMeasurement(id) {
        const initialLength = this.measurements.length;
        const deletedMeasurement = this.getMeasurementById(id);
        const deletedIndex = this.measurements.findIndex(measurement => measurement.id === id);
        this.measurements = this.measurements.filter(m => m.id !== id);
        
        if (this.measurements.length < initialLength) {
            try {
                const db = await this.openDatabase();
                await new Promise((resolve, reject) => {
                    const transaction = db.transaction([this.STORE_NAME, this.IR_STORE], 'readwrite');
                    transaction.objectStore(this.STORE_NAME).delete(id);
                    const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
                    transaction.objectStore(this.IR_STORE).delete(range);
                    transaction.oncomplete = () => resolve();
                    transaction.onerror = event => reject(event.target.error);
                });
            } catch (error) {
                console.error('Error deleting measurement:', error);
                if (this.indexedDbUnavailable) {
                    try {
                        const metadata = this.measurements.map(metadataOnlyMeasurement);
                        localStorage.setItem(this.STORAGE_KEY, JSON.stringify(metadata));
                        this.irPersistenceAvailable = false;
                    } catch (fallbackError) {
                        console.error('Failed to delete measurement from localStorage:', fallbackError);
                        this.measurements.splice(deletedIndex, 0, deletedMeasurement);
                        return false;
                    }
                } else {
                    this.measurements.splice(deletedIndex, 0, deletedMeasurement);
                    return false;
                }
            }
            
            void this.removeBackup(id);

            // Notify UI of deleted measurement
            if (deletedMeasurement) {
                this.dispatchEvent(this.EVENTS.MEASUREMENT_DELETED, {
                    id: id,
                    measurement: deletedMeasurement
                });
            }
            
            return true;
        }
        return false;
    }

    // ---- Automatic JSON backups (desktop app) ----

    hasMeasurementBackups() {
        return Boolean(this.backupBridge);
    }

    /**
     * A measurement saved just before the window goes away would otherwise
     * lose its debounced backup, so the queued writes are started as soon as
     * the page is torn down. The main process finishes a write it has already
     * received even when this window is gone.
     */
    installBackupFlushListeners() {
        if (!this.hasMeasurementBackups()) return;
        const target = globalThis.window;
        if (typeof target?.addEventListener !== 'function') return;
        const flush = () => {
            // Individual write failures are already reported by runBackup().
            this.flushBackups().catch(() => {});
        };
        target.addEventListener('beforeunload', flush);
        target.addEventListener('pagehide', flush);
    }

    /**
     * Queue a backup of one measurement. Rapid successive saves of the same
     * measurement collapse into a single file write.
     */
    scheduleBackup(id) {
        if (!this.backupBridge || typeof id !== 'string' || !id) return;
        const existing = this.backupTimers.get(id);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
            this.backupTimers.delete(id);
            this.runBackup(id);
        }, this.backupDelayMs);
        timer.unref?.();
        this.backupTimers.set(id, timer);
    }

    runBackup(id, options = {}) {
        const pending = this.writeBackup(id, options)
            .catch(error => {
                console.warn('Measurement backup failed:', error);
                return false;
            })
            .finally(() => {
                if (this.backupWrites.get(id) === pending) this.backupWrites.delete(id);
            });
        this.backupWrites.set(id, pending);
        return pending;
    }

    /**
     * Write one measurement as export-format JSON through the backup bridge.
     * A backup normally carries the impulse responses. When they cannot be
     * read consistently the existing backup is kept rather than replaced by
     * a metadata-only file, unless no impulse responses can be stored at all
     * or the caller allows it (initial backfill).
     */
    async writeBackup(id, { allowMetadataOnly = false } = {}) {
        if (!this.backupBridge || !this.getMeasurementById(id)) return false;
        let json;
        try {
            json = await this.exportMeasurementToJSON(id, true);
        } catch (error) {
            if (!(error instanceof MeasurementExportError)) throw error;
            const metadataOnly = allowMetadataOnly || !this.irPersistenceAvailable || this.indexedDbUnavailable;
            if (!metadataOnly) {
                console.warn('Measurement backup skipped; impulse responses are not readable:', id);
                return false;
            }
            json = await this.exportMeasurementToJSON(id, false);
        }
        if (!json) return false;
        const response = await this.backupBridge.write({ id, json });
        if (response?.ok !== true) throw new Error(`Measurement backup write refused: ${response?.code || 'unknown'}`);
        return true;
    }

    async removeBackup(id) {
        if (!this.backupBridge || typeof id !== 'string' || !id) return false;
        const timer = this.backupTimers.get(id);
        if (timer) {
            clearTimeout(timer);
            this.backupTimers.delete(id);
        }
        try {
            await this.backupWrites.get(id);
            const response = await this.backupBridge.remove({ id });
            if (response?.ok !== true) throw new Error(`Measurement backup removal refused: ${response?.code || 'unknown'}`);
            return true;
        } catch (error) {
            console.warn('Measurement backup removal failed:', error);
            return false;
        }
    }

    /** Run every queued backup now and wait for all in-flight writes. */
    async flushBackups() {
        for (const [id, timer] of [...this.backupTimers]) {
            clearTimeout(timer);
            this.backupTimers.delete(id);
            this.runBackup(id);
        }
        await Promise.all([...this.backupWrites.values()]);
    }

    scheduleBackupBackfill() {
        if (!this.backupBridge) return;
        const timer = setTimeout(() => {
            this.backfillBackups().catch(error => {
                console.warn('Measurement backup backfill failed:', error);
            });
        }, this.backupDelayMs);
        timer.unref?.();
    }

    /**
     * Back up every loaded measurement that has no backup file yet. Runs once
     * after startup so measurements saved before backups existed are covered.
     * @returns {number} Count of backups written
     */
    async backfillBackups() {
        if (!this.backupBridge) return 0;
        const response = await this.backupBridge.list({});
        if (response?.ok !== true || !Array.isArray(response.data)) {
            throw new Error(`Measurement backup listing refused: ${response?.code || 'unknown'}`);
        }
        const existing = new Set(response.data);
        let written = 0;
        for (const measurement of [...this.measurements]) {
            if (existing.has(measurement.id)) continue;
            if (await this.runBackup(measurement.id, { allowMetadataOnly: true })) written += 1;
        }
        return written;
    }

    /**
     * Generate a unique ID for a measurement
     * @returns {string} A unique ID
     */
    generateId() {
        const unique = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${performance.now()}`;
        return `measurement_${unique}`;
    }

    /**
     * Export a measurement to a JSON file
     * @param {string} id - Measurement ID
     * @returns {string|null} JSON string or null if measurement not found
     */
    async exportMeasurementToJSON(id, includeImpulseResponses = true) {
        const measurement = this.getMeasurementById(id);
        if (!measurement) {
            return null;
        }
        
        const exported = portableMeasurement(structuredClone(measurement));
        if (includeImpulseResponses && measurementKind(measurement) !== 'vibration') {
            let records;
            try {
                records = await this.getImpulseResponses(id, { strict: true });
            } catch (error) {
                throw new MeasurementExportError(error);
            }
            const expectedPointIds = new Set(
                (measurement.points || []).flatMap(collectStoredIrKeyIds)
            );
            const recordPointIds = new Set();
            let recordsComplete = records.length === expectedPointIds.size;
            for (const record of records) {
                if (record?.measurementId !== id ||
                    !Number.isSafeInteger(record.pointId) ||
                    !expectedPointIds.has(record.pointId) ||
                    recordPointIds.has(record.pointId) ||
                    !(record.data instanceof Float32Array) || !hasValidHarmonicRecord(record)) {
                    recordsComplete = false;
                    break;
                }
                recordPointIds.add(record.pointId);
            }
            if (!recordsComplete || recordPointIds.size !== expectedPointIds.size) {
                throw new MeasurementExportError(
                    new Error('Stored impulse response metadata and records do not match')
                );
            }
            exported.impulseResponses = records.map(record => ({
                ...record,
                data: this.encodeFloat32Array(record.data),
                ...(record.harmonicAnalysis ? {
                    harmonicAnalysis: mapHarmonicSamples(record.harmonicAnalysis,
                        samples => this.encodeFloat32Array(samples))
                } : {})
            }));
        }
        return JSON.stringify(exported, null, 2);
    }

    /**
     * Export PEQ parameters to CSV
     * @param {Array} peqParams - Array of PEQ parameters
     * @returns {string} CSV content
     */
    exportPEQtoCSV(peqParams) {
        if (!peqParams || !Array.isArray(peqParams) || peqParams.length === 0) {
            return 'Filter,Type,Freq,Gain,Q\n';
        }
        
        // Sort by frequency ascending
        const sortedParams = [...peqParams].sort((a, b) => a.frequency - b.frequency);
        
        let csv = 'Filter,Type,Freq,Gain,Q\n';
        
        sortedParams.forEach((param, index) => {
            csv += `${index + 1},PK,${param.frequency},${param.gain.toFixed(1)},${param.Q.toFixed(1)}\n`;
        });
        
        return csv;
    }

    /**
     * Export PEQ parameters to txt format
     * @param {Array} peqParams - Array of PEQ parameters
     * @returns {string} txt format content
     */
    exportPEQtoTXT(peqParams) {
        if (!peqParams || !Array.isArray(peqParams) || peqParams.length === 0) {
            return 'Preamp: -6.0 dB\n';
        }
        
        // Sort by frequency ascending
        const sortedParams = [...peqParams].sort((a, b) => a.frequency - b.frequency);
        
        let txt = 'Preamp: -6.0 dB\n';
        
        sortedParams.forEach((param, index) => {
            let filterType = 'PK'; // Default is peaking (PK)
            txt += `Filter ${index + 1}: ON ${filterType} Fc ${param.frequency} Hz Gain ${param.gain.toFixed(1)} dB Q ${param.Q.toFixed(2)}\n`;
        });
        
        return txt;
    }

    /**
     * Import a measurement from JSON data
     * @param {string} jsonString - JSON string of measurement data
     * @returns {string|null} ID of imported measurement or null on error
     */
    async importMeasurementFromJSON(jsonString) {
        let data;
        try {
            data = JSON.parse(jsonString);
        } catch (error) {
            console.error('Invalid measurement JSON:', error);
            return null;
        }

        if (!data || typeof data !== 'object' || typeof data.name !== 'string' ||
            !data.name.trim() || !Array.isArray(data.points) || !hasValidImportedScalars(data)) {
            console.error('Invalid measurement data format');
            return null;
        }

        // Give the imported measurement a new ID.
        data.id = this.generateId();
        data.imported = true;
        data.importTimestamp = new Date().toISOString();
        data = withImportedSpeakerModel(data);

        const impulseResponses = Array.isArray(data.impulseResponses) ? data.impulseResponses : [];
        delete data.impulseResponses;
        const multi = isMultiChannelMeasurement(data);
        let nextPointId = Number.isSafeInteger(data.nextPointId) ? data.nextPointId : 0;
        for (const point of data.points) {
            if (!Number.isSafeInteger(point.pointId)) point.pointId = nextPointId;
            nextPointId = Math.max(nextPointId, point.pointId + 1);
            for (const entry of point.channels || []) {
                if (Number.isSafeInteger(entry.irId)) nextPointId = Math.max(nextPointId, entry.irId + 1);
            }
        }
        data.nextPointId = nextPointId;

        const pointsById = new Map();
        const sweepLimitedById = new Map();
        for (const point of data.points) {
            if (multi) {
                for (const entry of point.channels) {
                    if (!Number.isSafeInteger(entry.irId)) continue;
                    pointsById.set(entry.irId, { target: entry, channel: entry.channel });
                    sweepLimitedById.set(entry.irId, entry.ir?.sweepLimited === true);
                    delete entry.ir;
                    delete entry.irId;
                }
            } else {
                pointsById.set(point.pointId, { target: point, channel: null });
                sweepLimitedById.set(point.pointId, point.ir?.sweepLimited === true);
                delete point.ir;
            }
        }
        const decodedRecords = [];
        const decodedPointIds = new Set();
        for (const record of impulseResponses) {
            if (!record || typeof record !== 'object' || typeof record.data !== 'string' ||
                !Number.isSafeInteger(record.pointId) || decodedPointIds.has(record.pointId) ||
                !pointsById.has(record.pointId) || !Number.isFinite(record.sampleRate) ||
                record.sampleRate <= 0 || !Number.isSafeInteger(record.onsetIndex) ||
                record.onsetIndex < 0) {
                continue;
            }

            try {
                const samples = this.decodeFloat32Array(record.data);
                if (samples.length === 0 || record.onsetIndex >= samples.length || !samples.every(Number.isFinite)) continue;
                const target = pointsById.get(record.pointId);
                const decodedRecord = {
                    ...record,
                    measurementId: data.id,
                    ...(target.channel ? { channel: target.channel } : {}),
                    data: samples
                };
                // An unusable optional analysis must not discard a valid linear impulse response.
                delete decodedRecord.harmonicAnalysis;
                if (record.harmonicAnalysis !== undefined) {
                    try {
                        const harmonicAnalysis = mapHarmonicSamples(record.harmonicAnalysis,
                            encoded => this.decodeFloat32Array(encoded));
                        if (!validateHarmonicAnalysis(harmonicAnalysis) ||
                            harmonicAnalysis.sampleRate !== record.sampleRate) {
                            throw new TypeError('Harmonic analysis data is invalid');
                        }
                        decodedRecord.harmonicAnalysis = harmonicAnalysis;
                    } catch (error) {
                        console.warn('Embedded harmonic analysis was ignored:', error);
                    }
                }
                decodedRecords.push(decodedRecord);
                decodedPointIds.add(record.pointId);
                if (target.channel) target.target.irId = record.pointId;
                target.target.ir = {
                    stored: true,
                    length: samples.length,
                    sampleRate: record.sampleRate,
                    onsetIndex: record.onsetIndex,
                    ...(Number.isSafeInteger(record.trimStartSamples)
                        ? { trimStartSamples: record.trimStartSamples }
                        : {}),
                    ...(Number.isFinite(record.peakDb) ? { peakDb: record.peakDb } : {}),
                    ...(sweepLimitedById.get(record.pointId) ? { sweepLimited: true } : {})
                };
            } catch (error) {
                console.warn('Embedded impulse response was ignored:', error);
            }
        }

        try {
            return await this.addMeasurement(data, decodedRecords);
        } catch (error) {
            console.error('Error saving imported measurement:', error);
            throw new MeasurementImportError('storage', error);
        }
    }

    /**
     * Encode Float32Array to base64 string for storage
     * @param {Float32Array} array - Float32Array to encode
     * @returns {string} Base64 encoded string
     */
    encodeFloat32Array(array) {
        return typedArrayToBase64(array instanceof Float32Array ? array : Float32Array.from(array));
    }

    /**
     * Decode base64 string to Float32Array
     * @param {string} base64 - Base64 encoded string
     * @returns {Float32Array} Decoded Float32Array
     */
    decodeFloat32Array(base64) {
        const samples = base64ToTypedArray(Float32Array, base64);
        if (!samples.length) throw new TypeError('Typed array data length is invalid');
        return samples;
    }

    /**
     * Dispatch a custom event to notify UI components of data changes
     * @param {string} eventName - Name of the event
     * @param {any} detail - Additional data for the event
     */
    dispatchEvent(eventName, detail = {}) {
        const event = new CustomEvent(eventName, {
            detail,
            bubbles: true,
            cancelable: true
        });
        document.dispatchEvent(event);
    }

    /**
     * Save user settings to localStorage
     * @param {Object} settings - Settings object to save
     */
    saveUserSettings(settings) {
        try {
            getSettingsStorage().setItem(this.USER_SETTINGS_KEY, JSON.stringify(settings));
            console.log('User settings saved');
            return true;
        } catch (error) {
            console.error('Error saving user settings:', error);
            return false;
        }
    }

    /**
     * Load user settings from localStorage
     * @returns {Object} Settings object or empty object if not found
     */
    loadUserSettings() {
        try {
            const settings = getSettingsStorage().getItem(this.USER_SETTINGS_KEY);
            return settings ? JSON.parse(settings) : {};
        } catch (error) {
            console.error('Error loading user settings:', error);
            return {};
        }
    }

    /**
     * Save PEQ settings to localStorage
     * @param {Object} settings - PEQ settings object to save
     */
    savePEQSettings(settings) {
        try {
            getSettingsStorage().setItem(this.PEQ_SETTINGS_KEY, JSON.stringify(settings));
            console.log('PEQ settings saved');
            return true;
        } catch (error) {
            console.error('Error saving PEQ settings:', error);
            return false;
        }
    }

    /**
     * Load PEQ settings from localStorage
     * @returns {Object} PEQ settings object or empty object if not found
     */
    loadPEQSettings() {
        try {
            const settings = getSettingsStorage().getItem(this.PEQ_SETTINGS_KEY);
            return settings ? JSON.parse(settings) : {};
        } catch (error) {
            console.error('Error loading PEQ settings:', error);
            return {};
        }
    }
}

// Export a singleton instance
const dataStorage = new DataStorage();
export default dataStorage;
