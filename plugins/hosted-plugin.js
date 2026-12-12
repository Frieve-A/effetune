// Hosts one external plug-in class in the native audio engine. The renderer keeps the
// node's identity and its opaque state body; processing, the plug-in editor
// and preset files are handled by the engine and the desktop main process.

const PLUGIN_HOST_STATIC_STATUS = {
    webOnly: ['pluginHost.status.desktopOnly', '{format} plug-ins are available only in the desktop app.'],
    standard: ['pluginHost.status.nativeDriverOnly', '{format} plug-ins work only with a native audio driver.'],
    iosStandardRequired: ['pluginHost.status.iosStandardRequired', 'Choose the Standard driver in Audio Configuration to use {format} during playback.'],
    missing: ['pluginHost.status.notInstalled', 'This plug-in is not installed on this computer.'],
    loadFailed: ['pluginHost.status.loadFailed', 'This plug-in could not be loaded.', true]
};
const PLUGIN_HOST_RUNTIME_STATUS = {
    loading: ['pluginHost.status.loading', 'Loading the plug-in...'],
    failed: ['pluginHost.status.loadFailed', 'This plug-in could not be loaded.', true],
    channels: ['pluginHost.status.channelUnsupported',
        'This plug-in does not support the selected channels. Choose a different channel setting.'],
    recovered: ['pluginHost.status.restarted', 'The plug-in stopped unexpectedly and was reloaded.'],
    crashed: ['pluginHost.status.stoppedRepeatedly', 'The plug-in stopped repeatedly and has been turned off.', true]
};
const PLUGIN_HOST_RECOVERED_NOTICE_MS = 8000;
const PLUGIN_HOST_FETCH_TIMEOUT_MS = 2000;

// Last engine report per node id. The engine reports a state only when it changes,
// so a node recreated by Undo or a preset keeps showing the current state.
const pluginHostRuntimeStates = new Map();

function pluginHostText(key, fallback, format) {
    const translated = window.uiManager?.t?.(key, { format });
    return translated && translated !== key ? translated : fallback.replace('{format}', format);
}

// FNV-1a over the base64 text plus its length: a reference for Undo, not a checksum.
function pluginHostStateHash(text) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0') + text.length.toString(16);
}

function pluginHostBytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

// Bodies by hash, so Undo copies can carry only `sh` (H-19). Each body is kept once,
// and the oldest drop out after more distinct bodies than the Undo history can hold.
const PLUGIN_HOST_BODY_STORE_LIMIT = 128;
const pluginHostBodyStore = new Map();

function rememberPluginHostBody(sh, st) {
    if (!st) return;
    pluginHostBodyStore.delete(sh);
    pluginHostBodyStore.set(sh, st);
    if (pluginHostBodyStore.size > PLUGIN_HOST_BODY_STORE_LIMIT) pluginHostBodyStore.delete(pluginHostBodyStore.keys().next().value);
}

// Nodes removed in the current task. Undo and Redo remove every node and then recreate the
// pipeline in order, so each recreated node takes over the removed node of the same class in
// that order: its body when the body has left the store (instead of the defaults), and its
// open editor, which closed with the removed node's host.
const releasedPluginHostNodes = [];

function releasePluginHostNode(cid, st, editorOpen) {
    if (releasedPluginHostNodes.length === 0) Promise.resolve().then(() => { releasedPluginHostNodes.length = 0; });
    releasedPluginHostNodes.push({ cid, st, editorOpen });
}

function takeReleasedPluginHostNode(cid) {
    const index = releasedPluginHostNodes.findIndex(entry => entry.cid === cid);
    return index < 0 ? undefined : releasedPluginHostNodes.splice(index, 1)[0];
}

class HostedPlugin extends PluginBase {
    // Set by the plug-in list from pluginHostV1.catalog(); null until it has loaded.
    static catalog = null;
    static _startupDriver;

    // Reasons that apply to every hosted node in this app instance.
    static hostUnavailableReason() {
        if (window.effetuneIOSPluginHost) return null;
        if (!window.electronAPI?.pluginHostV1 || window.audioManager?.isAndroid) return 'webOnly';
        if (HostedPlugin._startupDriver === undefined) {
            HostedPlugin._startupDriver = window.electronAPI.audioEngine?.startupDriver?.() ?? null;
        }
        return HostedPlugin._startupDriver === 'wasapi' || HostedPlugin._startupDriver === 'miniaudio'
            ? null : 'standard';
    }
    constructor(name) {
        super(name, `${name} plug-in`);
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
        if (typeof params.cid === 'string' && this.constructor.cidPattern.test(params.cid)) {
            this.cid = params.cid;
            if (params.kd === 'fx' || params.kd === 'inst') this.kd = params.kd;
        }
        for (const key of ['pn', 'vd', 'vr']) {
            if (typeof params[key] === 'string' && params[key]) this[key] = params[key];
        }
    }

    get _runtimeState() {
        return pluginHostRuntimeStates.get(this.id)?.state ?? null;
    }

    // True while the engine runs this node's plug-in and answers its requests.
    get _running() {
        const state = this._runtimeState;
        return (state === 'ready' || state === 'recovered') && this.staticUnavailableReason() === null;
    }

    get catalogEntry() {
        if (!this.cid) return null;
        return { cid: this.cid, format: this.constructor.format, name: this.pn, vendor: this.vd, version: this.vr, kind: this.kd };
    }

    get displayName() {
        return this.pn || this.name;
    }

    get searchAliases() {
        return this.vd ? [this.vd] : [];
    }

    // User presets belong to one class (H-20).
    get presetKey() {
        return `${this.name}:${this.cid}`;
    }

    staticUnavailableReason() {
        if (window.effetuneIOSPluginHost && this.constructor.format !== 'au') return 'webOnly';
        const hostReason = HostedPlugin.hostUnavailableReason();
        if (hostReason) return hostReason;
        const classes = HostedPlugin.catalog?.classes;
        if (classes && !classes.some(entry => entry.format === this.constructor.format && entry.cid === this.cid)) return this._catalogFailure() ? 'loadFailed' : 'missing';
        return null;
    }

    getTemporalCapability() {
        if (window.effetuneIOSPluginHost && this.kd === 'inst' && this.staticUnavailableReason() === null) return 'must-process';
        return super.getTemporalCapability();
    }

    // The catalog associates a load failure with its affected classes.
    _catalogFailure() {
        return HostedPlugin.catalog?.failures?.find(failure => failure.format === this.constructor.format && failure.cids?.includes(this.cid)) ?? null;
    }

    // Main retries catalogued failures. The engine retries session-specific failures.
    _retry() {
        const failure = this.staticUnavailableReason() === 'loadFailed' ? this._catalogFailure() : null;
        if (failure) void window.electronAPI?.pluginHostV1?.retry?.(failure.fid);
        else this._post({ type: 'pluginHostRetry', id: this.id });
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
            this._post({ type: 'pluginHostReset', id: this.id, rev: this._stateRev });
        } else if (typeof params.st === 'string' && params.st !== this.st) {
            this._setStateBody(params.st);
            this._stateRev++;
        } else if (params.st === undefined && typeof params.sh === 'string' && params.sh !== this.sh) {
            // An Undo copy names its body by hash only.
            const kept = pluginHostBodyStore.get(params.sh);
            const st = kept ?? (released?.st || undefined);
            if (kept === undefined) {
                console.warn(`[Plug-in host] State body ${params.sh} of ${this.cid} is no longer kept; ` +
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
        return takeReleasedPluginHostNode(this.cid);
    }

    _openEditor(preferParameters = false) {
        if (this.constructor.format === 'au' && window.audioManager?.isIOSCoreAudio) {
            if (this._editorOpen || this._editorParamsPending) return;
            this._editorParamsPending = true;
            this._editorPreferParameters = preferParameters;
            this._post({ type: 'pluginHostGetParams', id: this.id });
            return;
        }
        this._openHostedEditor();
    }

    _openHostedEditor() {
        this._editorOpen = true;
        // The editor window takes the color theme's scheme and background, as EffeTune's own windows do.
        const style = getComputedStyle(document.documentElement);
        const background = /^#([0-9a-f]{6})$/i.exec(style.getPropertyValue('--et-base').trim());
        this._post({
            type: 'pluginHostEditor', id: this.id, open: true,
            dark: style.getPropertyValue('--et-color-scheme').trim() !== 'light',
            ...(background && { background: parseInt(background[1], 16) })
        });
    }

    _openCoreAudioEditor(data) {
        this._editorParamsPending = false;
        if (!this._running) return;
        if (data.customEditor === true && !this._editorPreferParameters) {
            this._openHostedEditor();
            return;
        }
        try {
            if (!data.editor) throw new Error('This Audio Unit has no adjustable parameters');
            const target = this._messageHandlerWorkletNode;
            const dialog = window.effetuneIOSPluginHost.openCoreAudioParameterEditor(this, data.params,
                message => {
                    if (target === window.workletNode && this._messageHandlerWorkletNode === target && this._running) {
                        this._post(message);
                    }
                }, () => {
                    if (this._parameterEditor === dialog) {
                        this._parameterEditor = null;
                        this._editorOpen = false;
                    }
                });
            this._parameterEditor = dialog;
            this._editorOpen = true;
        } catch (error) {
            console.warn('AUv3 editor could not open:', error);
            window.uiManager?.setError?.('pluginHost.editor.openFailed', true);
        }
    }

    // A Double Blind Test removes every effect's UI, so the open editor closes and reopens afterwards.
    setBlindTestHidden(hidden) {
        if (hidden) {
            this._reopenAfterBlindTest = this._editorOpen;
            this._editorParamsPending = false;
            if (!this._editorOpen) return;
            this._editorOpen = false;
            if (this._parameterEditor) this._parameterEditor.close();
            else this._post({ type: 'pluginHostEditor', id: this.id, open: false });
        } else if (this._reopenAfterBlindTest) {
            this._reopenAfterBlindTest = false;
            if (this._running) this._openEditor(this._editorPreferParameters);
        }
    }

    _setStateBody(st) {
        this.st = st;
        this.sh = st ? pluginHostStateHash(st) : '';
        rememberPluginHostBody(this.sh, st);
    }

    // The body travels as a binary attachment, never inside the parameter payload.
    getWorkletPluginData(parameters = this.getParameters()) {
        const { st, ...rest } = parameters;
        const iosAudioUnit = Boolean(window.effetuneIOSPluginHost && this.constructor.format === 'au');
        const coreAudio = iosAudioUnit && window.audioManager?.isIOSCoreAudio;
        return {
            ...super.getWorkletPluginData(rest),
            stateRev: this._stateRev,
            ...(iosAudioUnit && !coreAudio && { iosAudioUnit: true }),
            unavailable: this.staticUnavailableReason() !== null || (coreAudio && !window.audioManager.supportsNativeAudioUnits)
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
            console.warn('[Plug-in host] Stored plug-in state is not valid base64:', error);
            return null;
        }
    }

    _post(message) {
        if (this.id === null || this.staticUnavailableReason() !== null) return;
        if (window.effetuneIOSPluginHost && !window.audioManager?.isIOSCoreAudio)
            return window.effetuneIOSPluginHost.command(this, message);
        window.workletNode?.port?.postMessage?.(message);
    }

    _handleMessage(event) {
        const data = event?.data;
        if (typeof data?.type !== 'string' || !data.type.startsWith('pluginHost') || data.id !== this.id) {
            super._handleMessage(event);
            return;
        }
        const sourcePort = event.currentTarget || event.target;
        if (this._messageHandlerWorkletNode !== window.workletNode || data.branch ||
            (sourcePort && sourcePort !== this._messageHandlerWorkletNode?.port)) return;
        switch (data.type) {
            case 'pluginHostState': {
                const wasRunning = this._running;
                pluginHostRuntimeStates.set(this.id, {
                    state: data.state,
                    latency: Number.isFinite(data.latency) ? data.latency : 0,
                    // The restart message is timed; the node runs normally meanwhile.
                    recoveredUntil: data.state === 'recovered' ? performance.now() + PLUGIN_HOST_RECOVERED_NOTICE_MS : 0
                });
                this._presetError = null;
                if (!this._running) {
                    this._editorParamsPending = false;
                    this._parameterEditor?.close();
                }
                this._renderStatus();
                if (data.retired) {
                    this._settleAllFetches();
                    this._editorOpen = false;
                    this._editorAvailable = false;
                    this._programs = null;
                    this._renderControls();
                } else this._renderActionButtons();
                // A started or restarted host may offer an editor the last one did not.
                if (!wasRunning && this._running && this._programBox) {
                    this._post({ type: 'pluginHostGetParams', id: this.id });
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
            case 'pluginHostStateBody':
                this._adoptStateBody(data);
                break;
            case 'pluginHostParams': {
                const selected = data.params?.find?.(param => param.pid === data.programs?.pid);
                this._programs = data.programs?.names?.length ? {
                    pid: data.programs.pid,
                    names: data.programs.names,
                    value: selected?.value === null ? null : selected?.value ?? 0
                } : null;
                this._editorAvailable = data.editor === true;
                this._hasSeparateParameterEditor = data.customEditor === true && Array.isArray(data.params) &&
                    data.params.some(param => Number.isFinite(param?.min) && Number.isFinite(param?.max) && param.max > param.min);
                if (this._editorParamsPending) this._openCoreAudioEditor(data);
                this._renderControls();
                break;
            }
            case 'pluginHostEditorClosed':
                this._editorOpen = false;
                if (data.useGenericEditor && this._running) this._openEditor();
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
            this._setStateBody(pluginHostBytesToBase64(bytes));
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
    fetchStateBody(timeoutMs = PLUGIN_HOST_FETCH_TIMEOUT_MS) {
        // The engine answers only for a running instance.
        if (!this._running) return Promise.resolve();
        const requestId = ++this._fetchRequestId;
        return new Promise(resolve => {
            const timer = setTimeout(() => this._settleFetch(requestId), timeoutMs);
            this._pendingFetches.set(requestId, () => {
                clearTimeout(timer);
                resolve();
            });
            this._post({ type: 'pluginHostFetchState', id: this.id, requestId });
        });
    }

    _settleFetch(requestId) {
        const settle = this._pendingFetches.get(requestId);
        if (!settle) return;
        this._pendingFetches.delete(requestId);
        settle();
    }

    _settleAllFetches() {
        for (const requestId of this._pendingFetches.keys()) this._settleFetch(requestId);
    }

    // Plan 2.9: paths that carry the body first ask every live hosted node for a fresh one.
    // Returns null without hosted nodes so callers can stay synchronous.
    static refreshStateBodies(plugins) {
        const nodes = (plugins || []).filter(plugin => plugin instanceof HostedPlugin);
        return nodes.length ? Promise.all(nodes.map(plugin => plugin.fetchStateBody())) : null;
    }

    // With the Standard driver, file processing, analysis and measurement pass enabled
    // hosted nodes through (plan 1.3).
    static skippedByStandardDriver(plugins) {
        return HostedPlugin.hostUnavailableReason() === 'standard' &&
            (plugins || []).some(plugin => plugin instanceof HostedPlugin && plugin.enabled);
    }

    static formatNames(plugins) {
        const names = (plugins || []).filter(plugin => plugin instanceof HostedPlugin).map(plugin => plugin.name);
        return [...new Set(names)].join(' / ');
    }

    // Asks before file processing skips hosted nodes; true when processing may start.
    static confirmFileProcessing(plugins) {
        if (!HostedPlugin.skippedByStandardDriver(plugins)) return true;
        return window.confirm(pluginHostText('pluginHost.fileProcessing.skipConfirm',
            '{format} plug-ins are skipped when processing files with this audio driver.', HostedPlugin.formatNames(plugins.filter(plugin => plugin.enabled))));
    }

    onPluginHostCatalogChanged() {
        this._renderStatus();
        this.updateParameters();
    }

    // One message by priority: why the node cannot run, then the engine state, then a
    // failed preset file. The message stays for as long as its state lasts.
    _renderStatus() {
        if (!this._statusElement) return;
        clearTimeout(this._statusTimer);
        this._statusTimer = null;
        const staticReason = this.staticUnavailableReason() ||
            (window.audioManager?.isIOSCoreAudio && !window.audioManager.supportsNativeAudioUnits &&
                this.constructor.format === 'au' ? 'iosStandardRequired' : null);
        const runtime = staticReason ? null : pluginHostRuntimeStates.get(this.id);
        let status = staticReason ? PLUGIN_HOST_STATIC_STATUS[staticReason] : PLUGIN_HOST_RUNTIME_STATUS[runtime?.state];
        if (runtime?.state === 'recovered') {
            const remaining = runtime.recoveredUntil - performance.now();
            if (remaining > 0) this._statusTimer = setTimeout(() => this._renderStatus(), remaining);
            else status = null;
        }
        status ??= this._presetError;
        const state = !status ? 'ready' : status === this._presetError ? 'error' :
            runtime?.state === 'loading' ? 'preparing' : runtime?.state === 'recovered' ? 'warning' : 'error';
        this._statusElement.textContent = status ? pluginHostText(status[0], status[1], this.name) : '';
        this._statusElement.dataset.state = state;
        if (this._retryButton) this._retryButton.hidden = status?.[2] !== true;

        const running = runtime?.state === 'ready' || runtime?.state === 'recovered';
        const samples = running ? runtime.latency : 0;
        const sampleRate = window.workletNode?.context?.sampleRate || window.audioContext?.sampleRate || 48000;
        this._latencyElement.textContent =
            `${samples} samples / ${(samples * 1000 / sampleRate).toFixed(1)} ms · ${running ? 'active' : 'bypass'}`;
    }

    // Parameters stay in the editor instead of using space in the effect chain.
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
        if (this._parameterEditorButton) this._editorButton.after(this._parameterEditorButton);
        columns.appendChild(buttons);
        if (this._programs) columns.appendChild(this._createProgramRow());
        this._programBox.appendChild(columns);
    }

    // Every host action needs a running host; the editor also needs one to offer an editor.
    _renderActionButtons() {
        if (this._editorButton) this._editorButton.disabled = !(this._running && this._editorAvailable);
        if (this._parameterEditorButton) {
            this._parameterEditorButton.hidden = !this._hasSeparateParameterEditor;
            this._parameterEditorButton.disabled = !this._running;
        }
        for (const button of [this._importButton, this._exportButton]) {
            if (button) button.disabled = !this._running;
        }
    }

    _createProgramRow() {
        const { pid, names, value: current } = this._programs;
        const last = names.length - 1;
        const index = current === null ? '' : String(last > 0 ? Math.round(current * last) : 0);
        const options = names.map((name, i) => ({ value: String(i), label: name }));
        if (current === null) options.unshift({ value: '', label: pluginHostText('pluginHost.program.custom', 'Custom') });
        return this.createSelectControl('Program', options, index, value => {
            if (value === '') return;
            this._programs.value = last > 0 ? Number(value) / last : 0;
            this._post({ type: 'pluginHostSetParam', id: this.id, pid, value: this._programs.value, end: true });
            this._programFetchId = ++this._fetchRequestId;
            this._post({ type: 'pluginHostFetchState', id: this.id, requestId: this._programFetchId });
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
            if (window.effetuneIOSPluginHost) await window.effetuneIOSPluginHost.runPresetAction(this, action);
            else result = await window.electronAPI?.pluginHostV1?.[action]?.(this.id, this.constructor.format);
        } catch (error) {
            result = { ok: false, reason: error, cancelled: error?.name === 'AbortError' };
        }
        if (result?.ok !== false || result.cancelled === true) return;
        console.warn(`[Plug-in host] ${action} failed:`, result.reason);
        this._presetError = action === 'importPreset'
            ? ['pluginHost.preset.loadFailed', 'This preset file could not be loaded.']
            : ['pluginHost.preset.saveFailed', 'This preset file could not be saved.'];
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
        container.className = 'plugin-host-plugin-ui plugin-parameter-ui';
        this._programBox = document.createElement('div');
        container.appendChild(this._programBox);
        this._editorButton = this._createButton('Editor', () => this._openEditor());
        if (this.constructor.format === 'au' && window.audioManager?.isIOSCoreAudio) {
            this._parameterEditorButton = this._createButton('Parameters', () => this._openEditor(true));
        }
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
        this._post({ type: 'pluginHostGetParams', id: this.id });
        return container;
    }

    cleanup() {
        this._settleAllFetches();
        clearTimeout(this._statusTimer);
        this._statusTimer = null;
        this._statusElement = null;
        this._latencyElement = null;
        this._programBox = null;
        this._editorButton = null;
        this._parameterEditorButton = null;
        this._retryButton = null;
        releasePluginHostNode(this.cid, this.st, this._editorOpen);
        this._editorParamsPending = false;
        this._parameterEditor?.close();
        super.cleanup();
    }
}

window.HostedPlugin = HostedPlugin;
