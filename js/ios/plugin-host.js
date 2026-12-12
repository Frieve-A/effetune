import { base64ToBytes, bytesToBase64 } from '../android/bridge.js';
import { AndroidDocuments } from '../android/documents.js';
import { exportAndroidFile } from '../android/file-downloads.js';
import { getIOSBridge, isIOSHost } from './bridge.js';

const MAX_STATE_BYTES = 675000;

function requestWithDeadline(request, command, timeoutMs) {
    let timer;
    return Promise.race([
        request,
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`iOS request timed out: ${command}`)), timeoutMs);
        })
    ]).finally(() => clearTimeout(timer));
}

export class IOSPluginHost {
    constructor(win, bridge = getIOSBridge(win)) {
        this.window = win;
        this.bridge = bridge;
        this.worklets = new Map();
        this.renderers = new Map();
        bridge.on('au.editorClosed', ({ instance }) => {
            const record = this.renderers.get(instance);
            if (!record) return;
            this.notify(record, { type: 'pluginHostEditorClosed' });
            void this.fetchState(record, { reason: 'edit' }).catch(error => console.warn('AUv3 state could not be read:', error));
        });
        win.addEventListener('pagehide', () => {
            for (const node of this.worklets.keys()) this.closeWorklet(node);
        });
    }

    catalog() { return this.bridge.request('au.catalog'); }
    onCatalogChanged(listener) { return this.bridge.on('au.catalogChanged', listener); }

    liveMidiTarget(node, plugin) {
        const record = this.worklets.get(node)?.get(plugin.id);
        if (record?.plugin === plugin && !record.closed) return { token: record.generation, ready: record.ready };
        return { token: undefined, ready: false };
    }

    lookupPlugin(id) {
        const audio = this.window.audioManager;
        return [audio?.pipeline, audio?.pipelineA, audio?.pipelineB]
            .flatMap(plugins => plugins || []).find(plugin => plugin.id === id && plugin.constructor.format === 'au');
    }

    notify(record, data) {
        if (record.node !== this.window.workletNode) return;
        record.plugin?._handleMessage?.({ data: { ...data, id: record.id }, currentTarget: record.node.port });
    }

    handleWorkletMessage(node, data, lookup = id => this.lookupPlugin(id)) {
        if (!['iosAudioUnitPrepare', 'iosAudioUnitRender', 'iosAudioUnitRetire'].includes(data.type)) return false;
        const record = this.worklets.get(node)?.get(data.id);
        if (data.type === 'iosAudioUnitPrepare') {
            if (record) this.closeRecord(record);
            this.prepare(node, data, lookup(data.id));
        } else if (record?.generation === data.generation) {
            if (data.type === 'iosAudioUnitRetire') this.closeRecord(record);
            else this.render(record, data);
        }
        return true;
    }

    prepare(node, data, plugin) {
        const { id, generation, cid, channels, frames, sampleRate, bufferFrames, stateRev } = data;
        const matches = plugin && plugin.cid === cid && plugin._stateRev === stateRev;
        if (!matches || channels < 1 || channels > 2) {
            node.port.postMessage({ type: 'iosAudioUnitPrepared', id, generation });
            if (!matches) return;
            this.notify({ node, id, plugin }, { type: 'pluginHostState', state: 'channels' });
            return;
        }
        const record = { node, plugin, id, generation, channels, frames, sampleRate, bufferFrames, stateRev,
            instance: crypto.randomUUID(), ready: false, pendingRender: Promise.resolve(), renderCount: 0, closed: false };
        let records = this.worklets.get(node);
        if (!records) {
            records = new Map();
            this.worklets.set(node, records);
        }
        records.set(id, record);
        this.renderers.set(record.instance, record);
        this.notify(record, { type: 'pluginHostState', state: 'loading' });
        const state = plugin.getParameters().st;
        record.open = this.bridge.request('au.open', { instance: record.instance, cid, sampleRate, channels, frames,
            ...(state && { state }) });
        void requestWithDeadline(record.open, 'au.open', 15000).then(result => {
            if (record.closed) return;
            if (!Number.isInteger(result?.latency) || result.latency < 0 || result.latency > sampleRate * 5) {
                throw new RangeError('AUv3 latency exceeds the supported range');
            }
            record.ready = true;
            record.editor = result.editor === true;
            record.programs = result.programs ?? [];
            record.program = result.program;
            node.port.postMessage({ type: 'iosAudioUnitPrepared', id, generation, nativeLatency: result.latency,
                nativeTail: Number.isFinite(result.tail) && result.tail >= 0 ? result.tail : null });
            this.notify(record, { type: 'pluginHostState', state: 'ready', latency: bufferFrames + result.latency });
            this.notifyParameters(record);
            if (plugin.kd === 'inst') this.window.audioManager?._syncLiveMidiInputTargets?.();
        }).catch(error => this.fail(record, error));
    }

    render(record, { sequence, buffer, midi, reset }) {
        if (!record.ready || record.closed || record.renderCount >= 2 ||
                !Number.isSafeInteger(sequence) || sequence < 0 || !validAudioBuffer(buffer, record)) return;
        record.renderCount++;
        record.pendingRender = record.pendingRender.then(async () => {
            if (record.closed) return;
            const request = this.bridge.request('au.render', { instance: record.instance, sequence, frames: record.frames,
                data: bytesToBase64(new Uint8Array(buffer)), ...(Array.isArray(midi) && { midi }), ...(reset === true && { reset }) });
            const result = await requestWithDeadline(request, 'au.render', 1000);
            if (record.closed) return;
            if (result?.sequence !== sequence || typeof result.data !== 'string' || result.data.length > 64 * 1024) {
                throw new Error('Invalid AUv3 render reply');
            }
            const rendered = base64ToBytes(result.data).buffer;
            if (!validAudioBuffer(rendered, record)) throw new Error('Invalid AUv3 render size');
            record.node.port.postMessage({ type: 'iosAudioUnitRendered', id: record.id,
                generation: record.generation, sequence, buffer: rendered }, [rendered]);
        }).catch(error => this.fail(record, error)).finally(() => { record.renderCount--; });
    }

    fail(record, error) {
        if (record.closed) return;
        console.warn('AUv3 processing failed:', error);
        record.node.port.postMessage({ type: 'iosAudioUnitPrepared', id: record.id, generation: record.generation });
        this.closeRecord(record, error?.code === 'channels' ? 'channels' : 'failed');
    }

    closeRecord(record, state = 'idle') {
        if (record.closed) return;
        record.closed = true;
        record.dialog?.close();
        const records = this.worklets.get(record.node);
        records?.delete(record.id);
        if (!records?.size) this.worklets.delete(record.node);
        this.renderers.delete(record.instance);
        this.notify(record, { type: 'pluginHostState', state, retired: true });
        // Closing after an in-progress open keeps a superseded native instance
        // from appearing after the close request has already completed.
        void record.open.then(() => this.bridge.request('au.close', { instance: record.instance }), () => {})
            .catch(error => console.warn('AUv3 instance could not be closed:', error));
    }

    closeWorklet(node) {
        for (const record of this.worklets.get(node)?.values() || []) this.closeRecord(record);
    }

    linkOffline(units) {
        const available = new Map(units.map(unit => [unit.id, { ...unit, _stateRev: unit.stateRev,
            getParameters: () => ({ st: unit.state }) }]));
        const channel = new MessageChannel();
        const node = { port: channel.port1 };
        node.port.onmessage = ({ data }) => this.handleWorkletMessage(node, data, id => available.get(id));
        return { port: channel.port2, release: () => {
            this.closeWorklet(node);
            node.port.close();
            channel.port2.close();
        } };
    }

    async fetchState(record, { requestId, reason } = {}) {
        await record.programUpdate;
        if (record.closed) return;
        const { state, program } = await this.bridge.request('au.state', { instance: record.instance });
        if (record.closed || typeof state !== 'string' || state.length > Math.ceil(MAX_STATE_BYTES / 3) * 4) return;
        record.program = program;
        this.notifyParameters(record);
        this.notify(record, { type: 'pluginHostStateBody', requestId, reason, applied: record.stateRev,
            payload: base64ToBytes(state) });
        return state;
    }

    notifyParameters(record) {
        const { programs: names, program } = record;
        const pid = 'au.factoryProgram';
        const value = Number.isInteger(program) && program >= 0 && program < names.length
            ? program / Math.max(1, names.length - 1) : null;
        this.notify(record, { type: 'pluginHostParams', editor: true,
            params: [{ pid, value }], programs: { pid, names } });
    }

    command(plugin, data) {
        const node = this.window.workletNode;
        if (data.type === 'pluginHostRetry') return node?.port?.postMessage({ type: 'iosAudioUnitRetry', id: data.id });
        const record = this.worklets.get(node)?.get(plugin.id);
        if (!record?.ready) return;
        if (data.type === 'pluginHostGetParams') {
            this.notifyParameters(record);
        } else if (data.type === 'pluginHostSetParam' && data.pid === 'au.factoryProgram' &&
                   Number.isFinite(data.value) && data.value >= 0 && data.value <= 1 && record.programs.length) {
            const program = Math.round(data.value * (record.programs.length - 1));
            record.programUpdate = Promise.resolve(record.programUpdate).then(() =>
                record.closed ? null : this.bridge.request('au.setProgram', { instance: record.instance, program })
            ).catch(error => console.warn('AUv3 program could not be selected:', error));
        } else if (data.type === 'pluginHostFetchState') {
            void this.fetchState(record, data).catch(error => console.warn('AUv3 state could not be read:', error));
        } else if (data.type === 'pluginHostEditor') {
            let action;
            if (record.editor) {
                action = this.bridge.request('au.editor', { instance: record.instance, open: data.open });
                if (data.open) action = action.catch(error => {
                    if (error?.code === 'busy' || record.closed) throw error;
                    return this.openParameterEditor(record);
                });
            }
            else if (data.open) action = this.openParameterEditor(record);
            else record.dialog?.close();
            void action?.catch(error => {
                if (record.closed) return;
                console.warn('AUv3 editor could not open:', error);
                this.notify(record, { type: 'pluginHostEditorClosed' });
                this.window.uiManager?.setError?.('pluginHost.editor.openFailed', true);
            });
        }
    }

    async openParameterEditor(record) {
        if (record.dialog || record.loadingDialog) return;
        record.loadingDialog = true;
        try {
            const { parameters } = await this.bridge.request('au.parameters', { instance: record.instance });
            if (record.closed) return;
            record.dialog = this.showParameterEditor(record.plugin, parameters, (id, value) => {
                if (!record.closed) return this.bridge.request('au.setParameter', { instance: record.instance, id, value });
            }, updates => {
                record.dialog = null;
                if (record.closed) return;
                this.notify(record, { type: 'pluginHostEditorClosed' });
                void updates.then(() => record.closed || this.fetchState(record, { reason: 'edit' }))
                    .catch(error => console.warn('AUv3 settings could not be read:', error));
            });
        } finally {
            record.loadingDialog = false;
        }
    }

    openCoreAudioParameterEditor(plugin, params, post, onClose) {
        const parameters = Array.isArray(params) ? params.flatMap(param => {
            const { pid, min, max, value, name, unitName } = param || {};
            if (!Number.isSafeInteger(pid) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min ||
                !Number.isFinite(value) || value < 0 || value > 1) return [];
            return [{ id: String(pid), name, unitName, min, max, value: min + value * (max - min) }];
        }) : [];
        return this.showParameterEditor(plugin, parameters, (id, value, parameter) => post({
            type: 'pluginHostSetParam', id: plugin.id, pid: Number(id),
            value: (value - parameter.min) / (parameter.max - parameter.min), end: true
        }), onClose);
    }

    showParameterEditor(plugin, parameters, setParameter, onClose) {
        const doc = this.window.document;
        const previousFocus = doc.activeElement;
        const text = key => this.window.uiManager?.t?.(key) ?? key;
        const dialog = doc.createElement('dialog');
        dialog.className = 'ios-au-parameters';
        const header = doc.createElement('header');
        const title = doc.createElement('h2');
        title.id = `ios-au-editor-${plugin.id}-heading`;
        title.textContent = plugin.displayName;
        dialog.setAttribute('aria-labelledby', title.id);
        const controls = doc.createElement('div');
        controls.className = 'plugin-parameter-ui ios-au-parameter-list';
        const status = doc.createElement('div');
        status.className = 'plugin-host-settings-error';
        status.setAttribute('role', 'status');
        const close = doc.createElement('button');
        close.type = 'button';
        close.className = 'header-button';
        close.textContent = 'Close';
        close.autofocus = true;
        close.addEventListener('click', () => dialog.close());
        header.append(title, close);
        let updates = Promise.resolve();
        for (const parameter of parameters || []) {
            if (typeof parameter.id !== 'string' || !Number.isFinite(parameter.value) ||
                    !Number.isFinite(parameter.min) || !Number.isFinite(parameter.max) || parameter.max <= parameter.min) continue;
            const { id, name, unitName, min, max, value } = parameter;
            // Keep the controls in sync while editing. Commit once per change because Core Audio serializes the AU state.
            const row = plugin.createParameterControl(name, min, max, 'any', value, () => {}, unitName);
            const [label, slider, input] = row.children;
            const commit = event => {
                const value = event.target.valueAsNumber;
                if (!Number.isFinite(value)) return;
                const next = Math.min(max, Math.max(min, value));
                updates = updates.then(async () => {
                    await setParameter(id, next, parameter);
                    status.textContent = '';
                }).catch(error => {
                    console.warn('AUv3 parameter could not be set:', error);
                    status.textContent = text('pluginHost.settings.actionFailed');
                });
            };
            slider.addEventListener('change', commit);
            input.addEventListener('change', commit);
            // Audio Units can expose multiple parameters with the same display name.
            const controlId = `ios-au-${plugin.id}-parameter-${controls.children.length}`;
            label.id = `${controlId}-label`;
            slider.id = slider.name = `${controlId}-slider`;
            label.htmlFor = slider.id;
            input.id = input.name = `${controlId}-value`;
            input.setAttribute('aria-labelledby', label.id);
            controls.append(row);
        }
        if (!controls.hasChildNodes()) controls.textContent = text('pluginHost.editor.noParameters');
        dialog.append(header, controls, status);
        dialog.addEventListener('close', () => {
            dialog.remove();
            previousFocus?.focus();
            onClose(updates);
        }, { once: true });
        doc.body.append(dialog);
        try { dialog.showModal(); }
        catch (error) { dialog.remove(); throw error; }
        return dialog;
    }

    async runPresetAction(plugin, action) {
        if (this.window.audioManager?.isIOSCoreAudio) return this.runCoreAudioPresetAction(plugin, action);
        const record = this.worklets.get(this.window.workletNode)?.get(plugin.id);
        if (!record?.ready) throw new Error('AUv3 instance is unavailable');
        if (action === 'importPreset') {
            const data = await this.readPreset();
            if (record.closed) return;
            await this.bridge.request('au.setState', { instance: record.instance, state: bytesToBase64(data) });
            await this.fetchState(record, { reason: 'preset' });
        } else {
            const state = await this.fetchState(record);
            if (!state || record.closed) throw new Error('AUv3 state is unavailable');
            await this.exportPreset(plugin, base64ToBytes(state));
        }
    }

    async runCoreAudioPresetAction(plugin, action) {
        const manager = this.window.audioManager;
        const current = () => manager === this.window.audioManager && manager.pipeline.includes(plugin) && plugin._running;
        if (!current()) throw new Error('AUv3 instance is unavailable');
        const requestId = this.nextPresetRequest = (this.nextPresetRequest + 1) >>> 0 || 1;
        if (action === 'importPreset') {
            const data = await this.readPreset();
            if (!current()) return;
            const attachment = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
            const result = await manager.request({ type: 'pluginHostPresetImport', id: plugin.id, requestId, attachment },
                'pluginHostPresetResult', reply => reply.requestId === requestId);
            if (!result.ok) throw new Error('Audio Unit rejected the preset');
        } else {
            const result = await manager.request({ type: 'pluginHostPresetExport', id: plugin.id, requestId },
                'pluginHostPresetData', reply => reply.requestId === requestId);
            if (!result.ok || !result.attachment?.byteLength) throw new Error('AUv3 state is unavailable');
            if (current()) await this.exportPreset(plugin, result.attachment);
        }
    }

    async readPreset() {
        const documents = new AndroidDocuments(this.bridge);
        const selected = await documents.pick({ kind: 'file', mimeType: '*/*' });
        if (!selected.name?.toLowerCase().endsWith('.aupreset')) throw new Error('Expected an Audio Unit preset');
        return documents.read(selected.uri, { maximumBytes: MAX_STATE_BYTES });
    }

    exportPreset(plugin, data) {
        return exportAndroidFile(new Blob([data], { type: 'application/octet-stream' }),
            `${plugin.displayName.replace(/[\\/:*?"<>|]/g, '_').slice(0, 120)}.aupreset`,
            key => this.window.uiManager?.t?.(key));
    }
}

export function getIOSPluginHost(win = globalThis.window) {
    if (!isIOSHost(win)) return null;
    return win.effetuneIOSPluginHost ??= new IOSPluginHost(win);
}

export function isIOSOfflineAudioUnit(plugin) {
    return Boolean(globalThis.window?.effetuneIOSPluginHost && plugin?.constructor?.format === 'au' &&
        plugin.staticUnavailableReason() === null);
}

function validAudioBuffer(buffer, record) {
    return buffer instanceof ArrayBuffer && buffer.byteLength === record.frames * record.channels * Float32Array.BYTES_PER_ELEMENT;
}
