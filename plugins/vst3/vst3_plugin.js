// Hosts one VST 3 class in the native audio engine. The renderer keeps the
// node's identity and its opaque state body; processing, the plug-in editor
// and preset files are handled by the engine and the desktop main process.

const VST3_CID = /^[0-9A-F]{32}$/;
const VST3_STATIC_STATUS = {
    webOnly: ['vst3.status.desktopOnly', 'VST 3 plug-ins are available only in the desktop app.'],
    standard: ['vst3.status.nativeDriverOnly', 'VST 3 plug-ins work only with a native audio driver.'],
    missing: ['vst3.status.notInstalled', 'This plug-in is not installed on this computer.'],
    loadFailed: ['vst3.status.loadFailed', 'This plug-in could not be loaded.', true]
};
const VST3_RUNTIME_STATUS = {
    loading: ['vst3.status.loading', 'Loading the plug-in...'],
    failed: ['vst3.status.loadFailed', 'This plug-in could not be loaded.', true],
    channels: ['vst3.status.channelUnsupported',
        'This plug-in does not support the selected channels. Choose a different channel setting.'],
    recovered: ['vst3.status.restarted', 'The plug-in stopped unexpectedly and was reloaded.'],
    crashed: ['vst3.status.stoppedRepeatedly', 'The plug-in stopped repeatedly and has been turned off.', true]
};
// Subcategory words of the SDK's PlugType constants that name a plug-in list category.
const VST3_LIST_TYPES = {
    fx: new Set(['Analyzer', 'Bass', 'Channel Strip', 'Delay', 'Distortion', 'Drums', 'Dynamics', 'EQ', 'Filter',
        'Generator', 'Guitar', 'Instrument', 'Mastering', 'Microphone', 'Modulation', 'Network', 'Pitch Shift',
        'Restoration', 'Reverb', 'Spatial', 'Surround', 'Tools', 'Vocals']),
    inst: new Set(['Drum', 'External', 'Piano', 'Sampler', 'Synth'])
};
const VST3_RECOVERED_NOTICE_MS = 8000;
const VST3_FETCH_TIMEOUT_MS = 2000;

// Last engine report per node id. The engine reports a state only when it changes,
// so a node recreated by Undo or a preset keeps showing the current state.
const vst3RuntimeStates = new Map();

function vst3Text(key, fallback) {
    const translated = window.uiManager?.t?.(key);
    return translated && translated !== key ? translated : fallback;
}

// FNV-1a over the base64 text plus its length: a reference for Undo, not a checksum.
function vst3StateHash(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0') + text.length.toString(16);
}

function vst3BytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

// Bodies by hash, so Undo copies can carry only `sh` (H-19). Each body is kept once,
// and the oldest drop out after more distinct bodies than the Undo history can hold.
const VST3_BODY_STORE_LIMIT = 128;
const vst3BodyStore = new Map();

function rememberVst3Body(sh, st) {
    if (!st) return;
    vst3BodyStore.delete(sh);
    vst3BodyStore.set(sh, st);
    if (vst3BodyStore.size > VST3_BODY_STORE_LIMIT) vst3BodyStore.delete(vst3BodyStore.keys().next().value);
}

// Nodes removed in the current task. Undo and Redo remove every node and then recreate the
// pipeline in order, so each recreated node takes over the removed node of the same class in
// that order: its body when the body has left the store (instead of the defaults), and its
// open editor, which closed with the removed node's host.
const releasedVst3Nodes = [];

function releaseVst3Node(cid, st, editorOpen) {
    if (releasedVst3Nodes.length === 0) Promise.resolve().then(() => { releasedVst3Nodes.length = 0; });
    releasedVst3Nodes.push({ cid, st, editorOpen });
}

function takeReleasedVst3Node(cid) {
    const index = releasedVst3Nodes.findIndex(entry => entry.cid === cid);
    return index < 0 ? undefined : releasedVst3Nodes.splice(index, 1)[0];
}

class Vst3Plugin extends PluginBase {
    // Set by the plug-in list from vst3V1.catalog(); null until it has loaded.
    static catalog = null;
    static _startupDriver;

    // Reasons that apply to every VST 3 node in this app instance.
    static hostUnavailableReason() {
        if (!window.electronAPI?.vst3V1 || window.audioManager?.isAndroid) return 'webOnly';
        if (Vst3Plugin._startupDriver === undefined) {
            Vst3Plugin._startupDriver = window.electronAPI.audioEngine?.startupDriver?.() ?? null;
        }
        return Vst3Plugin._startupDriver === 'wasapi' || Vst3Plugin._startupDriver === 'miniaudio'
            ? null : 'standard';
    }

    // Plug-in list category of a catalog class: the known word after its first main type.
    static listCategory({ kind, subCategories = [] }) {
        const index = subCategories.findIndex(token => token === 'Fx' || token === 'Instrument');
        const type = index < 0 ? undefined : subCategories[index + 1];
        const group = kind === 'inst' ? 'inst' : 'fx';
        return `${group === 'inst' ? 'VST 3 Instruments' : 'VST 3'}: ${VST3_LIST_TYPES[group].has(type) ? type : 'Other'}`;
    }

    constructor() {
        super('VST 3', 'VST 3 plug-in');
        this.cid = '';
        this.pn = '';
        this.vd = '';
        this.vr = '';
        this.kd = 'fx';
        this.st = '';
        this.sh = '';
        this.mco = 0;
        // Revision of `st` as last set by the renderer; the engine echoes it as `applied`.
        this._stateRev = 0;
        this._presetError = null;
        this._statusTimer = null;
        this._programs = null;
        this._editorAvailable = false;
        this._statusElement = null;
        this._latencyElement = null;
        this._programBox = null;
        this._editorButton = null;
        this._retryButton = null;
        this._fetchRequestId = 0;
        this._programFetchId = 0;
        this._pendingFetches = new Map();
        // Whether the user has the plug-in's editor open, and whether this node reopens the
        // editor of the node it replaced once its host is running.
        this._editorOpen = false;
        this._reopenEditor = false;
        this._reopenAfterBlindTest = false;
        this._releasedTaken = false;
        // The worklet treats the node as a bypass; the engine resets it after a skipped span.
        this.temporalCapability = 'reset-on-resume';
        this.registerProcessor('return data;');
    }

    // Called before the node joins a pipeline, so it only sets the fields.
    applyCatalogEntry({ cid, name, vendor, version, kind }) {
        this._applyIdentity({ cid, pn: name, vd: vendor, vr: version, kd: kind });
    }

    // Identity never becomes empty, so Reset (which applies the empty defaults) keeps the class.
    _applyIdentity(params) {
        if (typeof params.cid === 'string' && VST3_CID.test(params.cid)) {
            this.cid = params.cid;
            if (params.kd === 'fx' || params.kd === 'inst') this.kd = params.kd;
        }
        for (const key of ['pn', 'vd', 'vr']) {
            if (typeof params[key] === 'string' && params[key]) this[key] = params[key];
        }
    }

    get _runtimeState() {
        return vst3RuntimeStates.get(this.id)?.state ?? null;
    }

    // True while the engine runs this node's plug-in and answers its requests.
    get _running() {
        const state = this._runtimeState;
        return (state === 'ready' || state === 'recovered') && this.staticUnavailableReason() === null;
    }

    get catalogEntry() {
        if (!this.cid) return null;
        return { cid: this.cid, name: this.pn, vendor: this.vd, version: this.vr, kind: this.kd };
    }

    get displayName() {
        return this.pn || this.name;
    }

    get searchAliases() {
        return this.vd ? [this.vd] : [];
    }

    get helpPath() {
        return '/vst3.md';
    }

    // User presets belong to one class (H-20).
    get presetKey() {
        return `${this.name}:${this.cid}`;
    }

    staticUnavailableReason() {
        const hostReason = Vst3Plugin.hostUnavailableReason();
        if (hostReason) return hostReason;
        const classes = Vst3Plugin.catalog?.classes;
        if (classes && !classes.some(entry => entry.cid === this.cid)) return this._catalogFailure() ? 'loadFailed' : 'missing';
        return null;
    }

    // The catalog lists a module that failed to load with the class IDs it served.
    _catalogFailure() {
        return Vst3Plugin.catalog?.failures?.find(failure => failure.cids?.includes(this.cid)) ?? null;
    }

    // A module the catalog marked failed is scanned again by main; other failures reload in the engine.
    _retry() {
        const failure = this.staticUnavailableReason() === 'loadFailed' ? this._catalogFailure() : null;
        if (failure) void window.electronAPI?.vst3V1?.retry?.(failure.fid);
        else this._post({ type: 'vst3Retry', id: this.id });
    }

    getParameters() {
        return {
            ...super.getParameters(),
            cid: this.cid,
            pn: this.pn,
            vd: this.vd,
            vr: this.vr,
            kd: this.kd,
            st: this.st,
            sh: this.sh,
            mco: this.mco
        };
    }

    setParameters(params) {
        const resetState = params.st === '' && this.st !== '';
        PluginBase.prototype._setValidatedParameters.call(this, params);
        this._applyIdentity(params);
        const released = this._takeReleasedNode();
        if (released?.editorOpen) this._reopenEditor = true;
        if (params.mco !== undefined) this.mco = this.parseFiniteNumber(params.mco, 0, 65535, this.mco) & 0xffff;
        if (resetState) {
            this.st = '';
            this.sh = '';
            this._stateRev++;
            this._post({ type: 'vst3Reset', id: this.id, rev: this._stateRev });
        } else if (typeof params.st === 'string' && params.st !== this.st) {
            this._setStateBody(params.st);
            this._stateRev++;
        } else if (params.st === undefined && typeof params.sh === 'string' && params.sh !== this.sh) {
            // An Undo copy names its body by hash only.
            const kept = vst3BodyStore.get(params.sh);
            const st = kept ?? (released?.st || undefined);
            if (kept === undefined) {
                console.warn(`VST 3: state body ${params.sh} of ${this.cid} is no longer kept; ` +
                    (st === undefined ? 'using the default state.' : 'keeping the current state.'));
            }
            if (st !== undefined && st !== this.st) {
                this._setStateBody(st);
                this._stateRev++;
            }
        }
        this.updateParameters();
    }

    // A node takes over the removed node it replaces once, when it first knows its class.
    _takeReleasedNode() {
        if (this._releasedTaken || !this.cid) return undefined;
        this._releasedTaken = true;
        return takeReleasedVst3Node(this.cid);
    }

    _openEditor() {
        this._editorOpen = true;
        // The editor window takes the color theme's scheme and background, as EffeTune's own windows do.
        const style = getComputedStyle(document.documentElement);
        const background = /^#([0-9a-f]{6})$/i.exec(style.getPropertyValue('--et-base').trim());
        this._post({
            type: 'vst3Editor', id: this.id, open: true,
            dark: style.getPropertyValue('--et-color-scheme').trim() !== 'light',
            ...(background && { background: parseInt(background[1], 16) })
        });
    }

    // A Double Blind Test removes every effect's UI, so the open editor closes and reopens afterwards.
    setBlindTestHidden(hidden) {
        if (hidden) {
            this._reopenAfterBlindTest = this._editorOpen;
            if (!this._editorOpen) return;
            this._editorOpen = false;
            this._post({ type: 'vst3Editor', id: this.id, open: false });
        } else if (this._reopenAfterBlindTest) {
            this._reopenAfterBlindTest = false;
            if (this._running) this._openEditor();
        }
    }

    _setStateBody(st) {
        this.st = st;
        this.sh = st ? vst3StateHash(st) : '';
        rememberVst3Body(this.sh, st);
    }

    // The body travels as a binary attachment, never inside the parameter payload.
    getWorkletPluginData(parameters = this.getParameters()) {
        const { st, ...rest } = parameters;
        return {
            ...super.getWorkletPluginData(rest),
            stateRev: this._stateRev,
            unavailable: this.staticUnavailableReason() !== null
        };
    }

    getStateBytes() {
        if (!this.st) return null;
        try {
            const binary = atob(this.st);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            return bytes;
        } catch (error) {
            console.warn('[VST 3] Stored plug-in state is not valid base64:', error);
            return null;
        }
    }

    // Engine messages for VST 3 nodes are only posted while the port is the native engine.
    _post(message) {
        if (this.id === null || this.staticUnavailableReason() !== null) return;
        window.workletNode?.port?.postMessage?.(message);
    }

    _handleMessage(event) {
        const data = event?.data;
        if (typeof data?.type !== 'string' || !data.type.startsWith('vst3') || data.id !== this.id) {
            super._handleMessage(event);
            return;
        }
        const sourcePort = event.currentTarget || event.target;
        if (this._messageHandlerWorkletNode !== window.workletNode || data.branch ||
            (sourcePort && sourcePort !== this._messageHandlerWorkletNode?.port)) return;
        switch (data.type) {
            case 'vst3State': {
                const wasRunning = this._running;
                vst3RuntimeStates.set(this.id, {
                    state: data.state,
                    latency: Number.isFinite(data.latency) ? data.latency : 0,
                    // The restart message is timed; the node runs normally meanwhile.
                    recoveredUntil: data.state === 'recovered' ? performance.now() + VST3_RECOVERED_NOTICE_MS : 0
                });
                this._presetError = null;
                this._renderStatus();
                this._renderActionButtons();
                // A started or restarted host may offer an editor the last one did not.
                if (!wasRunning && this._running && this._programBox) {
                    this._post({ type: 'vst3GetParams', id: this.id });
                }
                // Ruling 16: a started or restarted instrument takes the live MIDI channel state.
                if (!wasRunning && this._running && this.kd === 'inst') {
                    window.audioManager?.refreshLiveMidiTarget?.(this.id);
                }
                // Ruling 15: the editor that was open before an Undo or Redo opens once more.
                if (this._reopenEditor && this._running) {
                    this._reopenEditor = false;
                    this._openEditor();
                }
                break;
            }
            case 'vst3StateBody':
                this._adoptStateBody(data);
                break;
            case 'vst3Params':
                this._programs = data.programs?.names?.length ? {
                    pid: data.programs.pid,
                    names: data.programs.names,
                    value: data.params?.find?.(param => param.pid === data.programs.pid)?.value ?? 0
                } : null;
                this._editorAvailable = data.editor === true;
                this._renderControls();
                break;
            case 'vst3EditorClosed':
                this._editorOpen = false;
                break;
        }
    }

    // A body is current only when the engine applied the last revision this node sent.
    _adoptStateBody(data) {
        const buffer = data.attachment ?? data.payload;
        if (data.applied === this._stateRev && (buffer instanceof ArrayBuffer || ArrayBuffer.isView(buffer))) {
            const bytes = buffer instanceof ArrayBuffer
                ? new Uint8Array(buffer)
                : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
            const previousBody = this.st;
            this._setStateBody(vst3BytesToBase64(bytes));
            // Reset already recorded its own entry, and a plain fetch is not an edit.
            const programFetch = data.requestId !== undefined && data.requestId === this._programFetchId;
            if (data.reason === 'edit' || data.reason === 'program' || data.reason === 'preset' || programFetch) {
                window.pipelineManager?.historyManager?.saveStateAtomicallyIfChanged?.(this);
                // The plug-in's output changed, so an open Pipeline Analyzer result is stale.
                if (this.st !== previousBody) this._notifyWasmAssetSnapshotChange();
            }
            window.uiManager?.updateURL?.();
        }
        if (data.requestId !== undefined) this._settleFetch(data.requestId);
    }

    // Asks the engine for the current body and resolves once it arrives or the wait times out.
    // A stale or refused answer leaves the last adopted body in place.
    fetchStateBody(timeoutMs = VST3_FETCH_TIMEOUT_MS) {
        // The engine answers only for a running instance.
        if (!this._running) return Promise.resolve();
        const requestId = ++this._fetchRequestId;
        return new Promise(resolve => {
            const timer = setTimeout(() => this._settleFetch(requestId), timeoutMs);
            this._pendingFetches.set(requestId, () => {
                clearTimeout(timer);
                resolve();
            });
            this._post({ type: 'vst3FetchState', id: this.id, requestId });
        });
    }

    _settleFetch(requestId) {
        const settle = this._pendingFetches.get(requestId);
        if (!settle) return;
        this._pendingFetches.delete(requestId);
        settle();
    }

    // Plan 2.9: paths that carry the body first ask every live VST 3 node for a fresh one.
    // Returns null without VST 3 nodes so callers can stay synchronous.
    static refreshStateBodies(plugins) {
        const nodes = (plugins || []).filter(plugin => plugin instanceof Vst3Plugin);
        return nodes.length ? Promise.all(nodes.map(plugin => plugin.fetchStateBody())) : null;
    }

    // With the Standard driver, file processing, analysis and measurement pass enabled
    // VST 3 nodes through (plan 1.3).
    static skippedByStandardDriver(plugins) {
        return Vst3Plugin.hostUnavailableReason() === 'standard' &&
            (plugins || []).some(plugin => plugin instanceof Vst3Plugin && plugin.enabled);
    }

    // Asks before file processing skips VST 3 nodes; true when processing may start.
    static confirmFileProcessing(plugins) {
        if (!Vst3Plugin.skippedByStandardDriver(plugins)) return true;
        return window.confirm(vst3Text('vst3.fileProcessing.skipConfirm',
            'VST 3 plug-ins are skipped when processing files with this audio driver.'));
    }

    onVst3CatalogChanged() {
        this._renderStatus();
        this.updateParameters();
    }

    // One message by priority: why the node cannot run, then the engine state, then a
    // failed preset file. The message stays for as long as its state lasts.
    _renderStatus() {
        if (!this._statusElement) return;
        clearTimeout(this._statusTimer);
        this._statusTimer = null;
        const staticReason = this.staticUnavailableReason();
        const runtime = staticReason ? null : vst3RuntimeStates.get(this.id);
        let status = staticReason ? VST3_STATIC_STATUS[staticReason] : VST3_RUNTIME_STATUS[runtime?.state];
        if (runtime?.state === 'recovered') {
            const remaining = runtime.recoveredUntil - performance.now();
            if (remaining > 0) this._statusTimer = setTimeout(() => this._renderStatus(), remaining);
            else status = null;
        }
        status ??= this._presetError;
        const state = !status ? 'ready' : status === this._presetError ? 'error' :
            runtime?.state === 'loading' ? 'preparing' : runtime?.state === 'recovered' ? 'warning' : 'error';
        this._statusElement.textContent = status ? vst3Text(status[0], status[1]) : '';
        this._statusElement.dataset.state = state;
        if (this._retryButton) this._retryButton.hidden = status?.[2] !== true;

        const running = runtime?.state === 'ready' || runtime?.state === 'recovered';
        const samples = running ? runtime.latency : 0;
        const sampleRate = window.workletNode?.context?.sampleRate || window.audioContext?.sampleRate || 48000;
        this._latencyElement.textContent =
            `${samples} samples / ${(samples * 1000 / sampleRate).toFixed(1)} ms · ${running ? 'active' : 'bypass'}`;
    }

    // The node shows no generic parameter list; the plug-in's own editor covers it (H-27).
    _renderControls() {
        if (!this._programBox) return;
        this._programBox.replaceChildren();
        this._renderActionButtons();
        // Buttons and the program select fill two columns on desktop, one on mobile,
        // like the analyzers' parameter blocks (css/effetune.css and css/effetune-mobile.css).
        const columns = document.createElement('div');
        columns.className = 'analyzer-parameters';
        const buttons = document.createElement('div');
        buttons.className = 'parameter-row';
        buttons.append(this._editorButton, this._importButton, this._exportButton, this._retryButton);
        columns.appendChild(buttons);
        if (this._programs) columns.appendChild(this._createProgramRow());
        this._programBox.appendChild(columns);
    }

    // Every host action needs a running host; the editor also needs one to offer an editor.
    _renderActionButtons() {
        if (this._editorButton) this._editorButton.disabled = !(this._running && this._editorAvailable);
        for (const button of [this._importButton, this._exportButton]) {
            if (button) button.disabled = !this._running;
        }
    }

    _createProgramRow() {
        const { pid, names, value: current } = this._programs;
        const last = names.length - 1;
        const index = last > 0 ? Math.round(current * last) : 0;
        const options = names.map((name, i) => ({ value: String(i), label: name }));
        return this.createSelectControl('Program', options, String(index), value => {
            this._programs.value = last > 0 ? Number(value) / last : 0;
            this._post({ type: 'vst3SetParam', id: this.id, pid, value: this._programs.value, end: true });
            this._programFetchId = ++this._fetchRequestId;
            this._post({ type: 'vst3FetchState', id: this.id, requestId: this._programFetchId });
        });
    }

    _createButton(label, onClick) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'analog-meter-reset-button';
        button.textContent = label;
        button.addEventListener('click', onClick);
        return button;
    }

    async _runPresetAction(action) {
        this._presetError = null;
        this._renderStatus();
        let result;
        try {
            result = await window.electronAPI?.vst3V1?.[action]?.(this.id);
        } catch (error) {
            result = { ok: false, reason: error };
        }
        if (result?.ok !== false || result.cancelled === true) return;
        console.warn(`[VST 3] ${action} failed:`, result.reason);
        this._presetError = action === 'importPreset'
            ? ['vst3.preset.loadFailed', 'This preset file could not be loaded.']
            : ['vst3.preset.saveFailed', 'This preset file could not be saved.'];
        this._renderStatus();
    }

    _createCheckboxRow(caption, options) {
        const row = document.createElement('div');
        row.className = 'parameter-row radio-group';
        const label = document.createElement('label');
        label.textContent = `${caption}:`;
        const container = document.createElement('span');
        container.className = 'radio-options';
        const checkboxes = options.map(([suffix, text, onChange]) => {
            const id = `${this.id}-${this.name}-mco-${suffix}`;
            const option = document.createElement('span');
            option.className = 'radio-option';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.id = id;
            checkbox.autocomplete = 'off';
            checkbox.addEventListener('change', () => onChange(checkbox.checked));
            const optionLabel = document.createElement('label');
            optionLabel.htmlFor = id;
            optionLabel.textContent = text;
            option.appendChild(checkbox);
            option.appendChild(optionLabel);
            container.appendChild(option);
            return checkbox;
        });
        row.appendChild(label);
        row.appendChild(container);
        return { row, checkboxes };
    }

    _createChannelControl() {
        const setMask = mask => {
            this.setParameters({ mco: mask });
            apply(this.mco);
        };
        const options = [['all', 'All', checked => setMask(checked ? 0 : 65535)]];
        for (let channel = 0; channel < 16; channel++) {
            options.push([channel + 1, String(channel + 1), checked =>
                setMask(checked ? this.mco & ~(1 << channel) : this.mco | 1 << channel)]);
        }
        const { row, checkboxes } = this._createCheckboxRow('MIDI Channel', options);
        row.lastElementChild.classList.add('midi-channel-options');
        const apply = mask => {
            checkboxes[0].checked = mask === 0;
            checkboxes[0].indeterminate = mask !== 0 && mask !== 65535;
            for (let channel = 0; channel < 16; channel++) checkboxes[channel + 1].checked = this._channelOn(channel, mask);
        };
        apply(this.mco);
        this._registerUIControl('mco', checkboxes, apply);
        return row;
    }

    _channelOn(channel, mask = this.mco) {
        return !(mask >> channel & 1);
    }

    createUI() {
        clearTimeout(this._statusTimer);
        const container = document.createElement('div');
        container.className = 'vst3-plugin-ui plugin-parameter-ui';
        this._programBox = document.createElement('div');
        container.appendChild(this._programBox);
        this._editorButton = this._createButton('Editor', () => this._openEditor());
        this._importButton = this._createButton('Import', () => this._runPresetAction('importPreset'));
        this._exportButton = this._createButton('Export', () => this._runPresetAction('exportPreset'));
        this._retryButton = this._createButton('Retry', () => this._retry());
        if (this.kd === 'inst') container.appendChild(this._createChannelControl());

        // The status and the latency share the bottom line, as in Room EQ.
        const statusLine = document.createElement('div');
        statusLine.className = 'room-eq-status-line local-audio-only';
        this._statusElement = document.createElement('div');
        this._statusElement.className = 'room-eq-status';
        this._statusElement.setAttribute('role', 'status');
        this._statusElement.setAttribute('aria-live', 'polite');
        this._latencyElement = document.createElement('div');
        this._latencyElement.className = 'room-eq-latency';
        statusLine.appendChild(this._statusElement);
        statusLine.appendChild(this._latencyElement);
        container.appendChild(statusLine);

        this._renderStatus();
        this._renderControls();
        this._post({ type: 'vst3GetParams', id: this.id });
        return container;
    }

    cleanup() {
        for (const requestId of [...this._pendingFetches.keys()]) this._settleFetch(requestId);
        clearTimeout(this._statusTimer);
        this._statusTimer = null;
        this._statusElement = null;
        this._latencyElement = null;
        this._programBox = null;
        this._editorButton = null;
        this._retryButton = null;
        releaseVst3Node(this.cid, this.st, this._editorOpen);
        super.cleanup();
    }
}

window.Vst3Plugin = Vst3Plugin;
