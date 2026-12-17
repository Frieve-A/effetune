const ROOM_TUNING_REVERB_DSP = Object.freeze({
    cm: 'indep', lt: '128', cr: 'auto', dc: true, co: 0, dt: 100, tr: 100
});
const ROOM_ENGINE_IDLE_MS = 60_000;

class RoomTuningReverbPlugin extends PluginBase {
    static async loadDefinition() {
        const { getPluginExecutionChannelMode } = await import('../../js/audio/plugin-execution-capabilities.js');
        this.channelMode = getPluginExecutionChannelMode;
    }

    static get executionCapabilities() {
        return { requiresWasm: true, supportedChannelModes: ['stereo-pair'] };
    }

    constructor() {
        super('Room Tuning Reverb', 'Adds the predicted reflections and reverb from a saved room');
        this.ir = '';
        this.roomName = '';
        this.roomLayout = 'current';
        this.dw = 0;
        this.de = true;
        this.dl = 0;
        this.pd = 0;
        this.temporalCapability = 'reset-on-resume';
        this.offlineDspAssetErrorMessageKey = 'roomTuningReverb.error.offline';
        this.roomIrStatus = { state: 'idle' };
        this._format = {
            sampleRate: window.workletNode?.context?.sampleRate || window.audioManager?.getReportedSampleRate?.() ||
                window.audioContext?.sampleRate || 48000,
            outputChannelCount: window.audioManager?.getOutputChannelCount?.() || window.workletNode?.channelCount || 2
        };
        this._generation = 0;
        this._generatingRoom = false;
        this._needsRoomPreparation = false;
        this._roomEngine = null;
        this._roomEngineBusy = false;
        this._roomEngineTimer = null;
        this._comparison = { projectId: '', layout: 'current', entries: new Map() };
        this._pendingRoom = null;
        this._candidate = null;
        this._applied = null;
        this._residentIr = null;
        this._clearingIr = null;
        this._clearedRevision = null;
        this._offlineIrIds = new Map();
        this._disposed = false;
        this.registerProcessor(`
            const dry = parameters.de === false || parameters.dl <= -96 ? 0 : 10 ** ((parameters.dl || 0) / 20);
            if (dry === 0) data.fill(0);
            else if (dry !== 1) {
                for (let i = 0; i < data.length; i++) data[i] *= dry;
            }
            return data;
        `);
    }

    process(_context, data, parameters) {
        const dry = parameters.de === false || parameters.dl <= -96 ? 0 : 10 ** ((parameters.dl || 0) / 20);
        if (dry === 0) data.fill(0);
        else if (dry !== 1) {
            for (let i = 0; i < data.length; i++) data[i] *= dry;
        }
        return data;
    }

    getParameters({ sampleRate, outputChannelCount, commitSampleRate } = {}) {
        const next = {
            sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : this._format.sampleRate,
            outputChannelCount: Number.isInteger(outputChannelCount) && outputChannelCount > 0 && outputChannelCount <= 16
                ? outputChannelCount : this._format.outputChannelCount
        };
        if (commitSampleRate && (next.sampleRate !== this._format.sampleRate ||
            next.outputChannelCount !== this._format.outputChannelCount)) {
            this._format = next;
            this._restageRoomForFormat();
        } else if (commitSampleRate && this._needsRoomPreparation && this._hasPlayback()) {
            this._restageRoomForFormat();
        }
        return {
            ...super.getParameters(), ...ROOM_TUNING_REVERB_DSP,
            ir: this.ir, roomName: this.roomName, roomLayout: this.roomLayout,
            dw: this.dw, de: this.de, dl: this.dl, pd: this.pd
        };
    }

    setParameters(params = {}) {
        super._setValidatedParameters(params);
        this.dw = this.parseFiniteNumber(params.dw, -96, 12, this.dw);
        if (params.de !== undefined) this.de = Boolean(params.de);
        this.dl = this.parseFiniteNumber(params.dl, -96, 12, this.dl);
        this.pd = this.parseFiniteNumber(params.pd, 0, 500, this.pd);
        if (typeof params.ir === 'string') {
            const room = {
                ir: /^[a-f0-9]{24}$/.test(params.ir) ? params.ir : '',
                roomName: typeof params.roomName === 'string' ? params.roomName : '',
                layout: params.roomLayout === 'plan' ? 'plan' : 'current'
            };
            const requested = this._pendingRoom || this._candidate?.room;
            const replacing = this._generatingRoom || (requested && requested.ir !== room.ir);
            const missingDescriptor = room.ir && this._hasPlayback() && this._canUseRoomIr() && !requested &&
                this.getWasmAssets().get(0)?.externalAssetSignature !== this._roomAssetSignature(room);
            if (room.ir !== this.ir || room.roomName !== this.roomName || room.layout !== this.roomLayout ||
                replacing || missingDescriptor || this._comparison.projectId) {
                this._setRoomReference(room);
            }
        }
        this.updateParameters();
        this._syncUI?.();
    }

    get appliedRoom() {
        return this._executionBypassed ? null : this._applied?.room || null;
    }

    get externalAssetInfo() {
        const descriptor = this.getWasmAssets().get(0);
        const missing = this.roomIrStatus.error === 'missing' && !this._applied;
        const reference = this._pendingRoom || this._roomFromAsset(descriptor) ||
            ((!this._hasPlayback() || missing) ? this._committedRoom() : null);
        const protectedIds = new Set([
            this.ir, this._pendingRoom?.ir, this._residentIr, this._applied?.room.ir, this._clearingIr,
            ...this._offlineIrIds.keys()
        ].filter(Boolean));
        for (const { room } of this._comparison.entries.values()) protectedIds.add(room.ir);
        for (const revision of this.getWasmAssetDeliveryRevisions(0)) {
            const ir = this._getWasmAssetRevisionDescriptor(0, revision)?.externalAssetParameters?.ir;
            if (ir) protectedIds.add(ir);
        }
        if (descriptor?.externalAssetParameters?.ir) protectedIds.add(descriptor.externalAssetParameters.ir);
        if (!protectedIds.size) return null;
        return {
            kind: 'IR',
            ids: reference?.ir ? [reference.ir] : [],
            names: reference?.ir ? [reference.roomName || `IR ${reference.ir.slice(0, 8)}`] : [],
            assetSignature: this._pendingRoom?.assetSignature ?? descriptor?.externalAssetSignature,
            protectedIds: [...protectedIds],
            pending: Boolean(this._pendingRoom),
            missing
        };
    }

    getWorkletPluginData(parameters) {
        return { ...super.getWorkletPluginData(parameters), assetPending: Boolean(this._pendingRoom) };
    }

    get offlineDspAssetRequired() {
        return Boolean(this.ir);
    }

    get offlineDspAssetFromOriginal() {
        return true;
    }

    _committedRoom() {
        return { ir: this.ir, roomName: this.roomName, layout: this.roomLayout };
    }

    _roomAssetSignature(room, format = { ...this._format, channel: this.channel }) {
        return JSON.stringify([room.ir, format.sampleRate, format.outputChannelCount, format.channel]);
    }

    _roomFromAsset(descriptor) {
        const params = descriptor?.externalAssetParameters;
        return params?.ir ? { ir: params.ir, roomName: params.roomName, layout: params.roomLayout } : null;
    }

    _commitRoom(room) {
        this.ir = room.ir;
        this.roomName = room.roomName;
        this.roomLayout = room.layout;
    }

    _hasPlayback() {
        return !this._sessionStatus && this.audioHostActive !== false && this.hasLocalAudio !== false;
    }

    _canUseRoomIr() {
        const mode = this.constructor.channelMode?.(this.channel, this._format.outputChannelCount);
        return mode === undefined || mode === 'stereo-pair';
    }

    _setRoomState(state, details = {}) {
        this.roomIrStatus = { state, ...details };
        this._syncUI?.();
    }

    _beginRoomOperation() {
        const generation = ++this._generation;
        this._generatingRoom = false;
        if (this._roomEngineBusy) this._disposeRoomEngine();
        this._pendingRoom = null;
        return generation;
    }

    _disposeRoomEngine() {
        clearTimeout(this._roomEngineTimer);
        this._roomEngineTimer = null;
        this._roomEngine?.dispose();
        this._roomEngine = null;
        this._roomEngineBusy = false;
    }

    _isCurrentRoomOperation(generation) {
        return !this._disposed && this._generation === generation;
    }

    _setRoomReference(room) {
        this._resetRoomSelection?.();
        this._changeComparisonRoom('');
        const generation = this._beginRoomOperation();
        if (!this._hasPlayback() || !this._canUseRoomIr() || !this.ir || !room.ir) this._commitRoom(room);
        this._needsRoomPreparation = Boolean(room.ir) && !this._hasPlayback();
        if (!room.ir || !this._canUseRoomIr()) {
            this._clearRoomAsset();
            this._setRoomState('idle');
        } else if (this._hasPlayback()) {
            void this._requestRoom(room, generation);
        } else {
            this._setRoomState('idle');
        }
    }

    _restageRoomForFormat() {
        if (!this._hasPlayback() || this._disposed) return;
        const { projectId, layout } = this._comparison;
        const canUseRoomIr = this._canUseRoomIr();
        if (projectId && !canUseRoomIr) this._comparison.routePending = true;
        if (this._comparison.routePending && canUseRoomIr) {
            void this.selectRoomLayout(projectId, layout);
            return;
        }
        const committed = this._committedRoom();
        const cached = this._comparisonEntry(committed);
        const room = this._pendingRoom || this._candidate?.room || cached?.room || committed;
        if (!room.ir) return;
        const signature = this._roomAssetSignature(room);
        if ((this._pendingRoom?.assetSignature ?? this.getWasmAssets().get(0)?.externalAssetSignature) === signature) return;
        if (this._applied || this._candidate || this.getWasmAssets().has(0)) this._clearRoomAsset();
        if (this._generatingRoom) return;
        const generation = this._beginRoomOperation();
        void this._stageRoom(room, generation, null, this._comparisonEntry(room));
    }

    _cancelPendingReplacement() {
        if (!this._candidate || this._candidate.room.ir === this.ir) return;
        const applied = this._applied;
        const previous = applied?.descriptor?.externalAssetSignature === this._roomAssetSignature(this._committedRoom()) &&
            applied.descriptor;
        if (!previous) {
            this._clearRoomAsset();
        } else {
            const revision = this.setWasmAsset(0, previous);
            this._candidate = { ...applied, revision, generation: this._generation - 1 };
        }
    }

    _clearRoomAsset() {
        this._clearingIr = this._residentIr ?? this._applied?.room.ir ?? this._clearingIr;
        this._candidate = null;
        this._applied = null;
        this._residentIr = null;
        const targets = this.clearWasmAsset(0);
        this._clearedRevision = this.getWasmAssetOperationRevision(0);
        if (!targets) this._clearingIr = null;
    }

    _changeComparisonRoom(projectId) {
        if (projectId === this._comparison.projectId) return;
        this._comparison = { projectId, layout: 'current', entries: new Map() };
    }

    _comparisonEntry(room) {
        const entry = this._comparison.entries.get(room.layout);
        return entry?.room.ir === room.ir && entry.room.roomName === room.roomName ? entry : null;
    }

    _requestRoom(room, generation, prepared = null) {
        this._cancelPendingReplacement();
        const current = this._candidate || this._applied;
        const currentDescriptor = this.getWasmAssets().get(0);
        if (current?.room.ir === room.ir && current.room.roomName === room.roomName &&
            current.room.layout === room.layout &&
            currentDescriptor?.externalAssetSignature === this._roomAssetSignature(room)) {
            current.generation = generation;
            current.recoveryError = null;
            this._setRoomState(this._candidate ? 'preparing' : 'ready', { truncated: current.truncated });
            this.updateParameters();
            return true;
        }
        return this._stageRoom(room, generation, null, prepared);
    }

    generateRoomIr(projectId, layout) {
        return this.selectRoomLayout(projectId, layout, { force: true });
    }

    async selectRoomLayout(projectId, layout, { force = false } = {}) {
        if (this._disposed || !this._hasPlayback()) return false;
        if (!projectId && !this._comparison.projectId) return false;
        layout = layout === 'plan' ? layout : 'current';
        const sameSelection = projectId === this._comparison.projectId && layout === this._comparison.layout;
        if (!force && sameSelection && !this._comparison.routePending &&
            (this._generatingRoom || this._pendingRoom || this._candidate?.generation === this._generation)) return false;
        this._changeComparisonRoom(projectId);
        this._comparison.layout = layout;
        this._comparison.routePending = Boolean(projectId) && !this._canUseRoomIr();
        const generation = this._beginRoomOperation();
        if (!projectId || this._comparison.routePending) {
            this._cancelPendingReplacement();
            if (this.roomIrStatus.error !== 'roomMissing') this._setRoomState(this._applied ? 'ready' : 'idle');
            this.updateParameters();
            return false;
        }
        const prepared = !force && this._comparison.entries.get(layout);
        if (prepared) return this._requestRoom(prepared.room, generation, prepared);
        this._cancelPendingReplacement();
        return this._generateSelectedRoom(projectId, layout, generation);
    }

    async _generateSelectedRoom(projectId, layout, generation) {
        this._generatingRoom = true;
        const isCurrent = () => this._isCurrentRoomOperation(generation);
        let errorKey = 'generate';
        this._setRoomState('generating');
        try {
            const [{ RoomEngine }, { ProjectStore }, { saveRoomIr }] = await Promise.all([
                import('../../features/room-tuning/engine.js'),
                import('../../features/room-tuning/storage.js'),
                import('../../js/ir-library/room-tuning-ir.js')
            ]);
            if (!isCurrent()) return false;
            errorKey = 'roomMissing';
            const project = new ProjectStore().load(projectId);
            if (!project) throw new Error('Saved room unavailable');
            errorKey = 'generate';
            clearTimeout(this._roomEngineTimer);
            this._roomEngineTimer = null;
            const engine = this._roomEngine ??= new RoomEngine();
            this._roomEngineBusy = true;
            let pcm;
            try {
                pcm = await engine.generateIr(project, layout, {
                    mobile: document.body.classList.contains('layout-mobile'),
                    onProgress: progress => {
                        if (isCurrent()) this._setRoomState('generating', { progress });
                    }
                });
            } finally {
                if (engine === this._roomEngine) {
                    this._roomEngineBusy = false;
                    if (pcm) this._roomEngineTimer = setTimeout(() => this._disposeRoomEngine(), ROOM_ENGINE_IDLE_MS);
                    else this._disposeRoomEngine();
                }
            }
            if (!pcm || !isCurrent()) return false;
            errorKey = 'save';
            this._setRoomState('preparing');
            const ir = await saveRoomIr(pcm, { isCurrent });
            if (!isCurrent()) return false;
            if (!ir) throw new Error('Saved impulse response unavailable');
            this._generatingRoom = false;
            const room = { ir, roomName: project.name, layout, projectId };
            if (!this._comparison.entries.has(layout)) this._comparison.entries.set(layout, { room });
            return await this._stageRoom(room, generation);
        } catch (error) {
            if (isCurrent()) this._roomOperationFailed(errorKey, error, generation);
            return false;
        } finally {
            if (isCurrent()) this._generatingRoom = false;
        }
    }

    async _prepareRoom(room, format, isCurrent) {
        const { loadRoomIr, prepareRoomIrKernel } = await import('../../js/ir-library/room-tuning-ir.js');
        if (!isCurrent()) return null;
        const pcm = await loadRoomIr(room.ir, isCurrent);
        if (!isCurrent()) return null;
        if (!pcm) throw Object.assign(new Error('Room impulse response original unavailable'), { roomIrError: 'missing' });
        const result = await prepareRoomIrKernel(pcm, format);
        if (!isCurrent()) return null;
        return {
            ...result, descriptor: {
                ...result.descriptor,
                externalAssetSignature: this._roomAssetSignature(room, format),
                externalAssetParameters: { ir: room.ir, roomName: room.roomName, roomLayout: room.layout }
            }
        };
    }

    async _stageRoom({ ir, roomName, layout, projectId }, generation, recoveryError = null, prepared = null) {
        const isCurrent = () => this._isCurrentRoomOperation(generation);
        this._needsRoomPreparation = false;
        if (!this._canUseRoomIr()) {
            this._setRoomState('idle');
            return false;
        }
        const room = { ir, roomName, layout, ...(projectId && { projectId }) };
        const format = { ...this._format, channel: this.channel };
        const signature = this._roomAssetSignature(room, format);
        this._pendingRoom = { ...room, assetSignature: signature };
        this._setRoomState('preparing');
        this._notifyWasmAssetSnapshotChange();
        try {
            const result = prepared?.descriptor?.externalAssetSignature === signature
                ? prepared : await this._prepareRoom(room, format, isCurrent);
            if (!result || !isCurrent()) return false;
            // Playback format can change while the Room Engine or IR worker is running.
            if (format.sampleRate !== this._format.sampleRate ||
                format.outputChannelCount !== this._format.outputChannelCount || format.channel !== this.channel) {
                return this._stageRoom(room, generation, recoveryError, prepared);
            }
            this._pendingRoom = null;
            this.setWasmAsset(0, result.descriptor);
            this._candidate = { ...this._candidate, room, generation, truncated: result.truncated, recoveryError };
            const cached = projectId === this._comparison.projectId ? this._comparisonEntry(room) : null;
            if (cached && !cached.descriptor) {
                cached.descriptor = this._candidate.descriptor;
                cached.truncated = result.truncated;
            }
            this.updateParameters();
            return true;
        } catch (error) {
            if (!isCurrent()) return false;
            this._roomOperationFailed(error.roomIrError || 'prepare', error, generation, room, recoveryError);
            return false;
        }
    }

    _roomOperationFailed(key, error, generation, room, recoveryError) {
        this._pendingRoom = null;
        console.warn('Room Tuning Reverb could not apply an impulse response:', error);
        const previous = this._committedRoom();
        const holdsPrevious = previous.ir &&
            this._applied?.descriptor?.externalAssetSignature === this._roomAssetSignature(previous);
        if (!holdsPrevious && !recoveryError && previous.ir && previous.ir !== room?.ir) {
            this._clearRoomAsset();
            const prepared = this._comparisonEntry(previous);
            void this._stageRoom(prepared?.room || previous, generation, key, prepared);
            return;
        }
        if (!holdsPrevious) this._clearRoomAsset();
        if (recoveryError) key = 'recover';
        this._setRoomState('error', { error: key, truncated: this._applied?.truncated });
        this.updateParameters();
        if (key === 'missing' && !this._applied) window.uiManager?.queueMissingExternalAssetSummary?.();
    }

    async createOfflineDspState({ sampleRate, outputChannelCount, isCurrent = () => true, extensionPlayback = false }) {
        const parameters = this.getParameters({ sampleRate, outputChannelCount });
        const room = this._committedRoom();
        const assets = new Map();
        if (!room.ir || !isCurrent()) return { parameters, assets };
        this._offlineIrIds.set(room.ir, (this._offlineIrIds.get(room.ir) || 0) + 1);
        try {
            const result = await this._prepareRoom(room, { sampleRate, outputChannelCount, channel: parameters.channel }, isCurrent);
            if (result) assets.set(0, result.descriptor);
            return { parameters, assets };
        } catch (cause) {
            if (extensionPlayback && cause.roomIrError === 'missing') {
                this._needsRoomPreparation = false;
                this._setRoomState('error', { error: 'missing' });
                return { parameters, assets, dryOnly: true };
            }
            const error = new Error('Room Tuning Reverb could not prepare its impulse response for export', { cause });
            error.userMessageKey = this.offlineDspAssetErrorMessageKey;
            throw error;
        } finally {
            const count = this._offlineIrIds.get(room.ir);
            if (count > 1) this._offlineIrIds.set(room.ir, count - 1);
            else this._offlineIrIds.delete(room.ir);
        }
    }

    setWasmAsset(slot, descriptor) {
        const revision = super.setWasmAsset(slot, descriptor);
        const room = this._roomFromAsset(descriptor);
        if (slot === 0 && room) {
            this._needsRoomPreparation = false;
            this._candidate = {
                revision, generation: this._generation, room,
                descriptor: this._getWasmAssetRevisionDescriptor(slot, revision)
            };
        }
        return revision;
    }

    onWasmAssetResidency(slot, state, revision, descriptor) {
        if (this._disposed || slot !== 0) return;
        const status = state & 0xff;
        if (status === 0) {
            this._residentIr = null;
            this._applied = null;
        } else if ((status === 2 || status === 3) && !(revision <= this._clearedRevision)) {
            const room = this._roomFromAsset(descriptor);
            if (!room) return;
            this._residentIr = room.ir;
            const known = this._candidate?.revision === revision ? this._candidate : this._applied;
            this._applied = status === 2 ? null : known?.revision === revision ? known : { revision, room, descriptor };
            this._clearingIr = null;
        }
        this._syncUI?.();
    }

    onWasmAssetState(slot, state, revision) {
        if (this._disposed || slot !== 0 || !this._isCurrentWasmAssetOperation(slot, revision)) return;
        const status = state & 0xff;
        if (status === 0) {
            this._clearingIr = null;
        } else if (status === 2) {
            const descriptor = this._getWasmAssetRevisionDescriptor(slot, revision);
            if (descriptor && (this._applied || this._residentIr !== descriptor.externalAssetParameters?.ir)) {
                this.onWasmAssetResidency(slot, state, revision, descriptor);
            }
        } else if (status === 3) {
            const candidate = this._candidate?.revision === revision ? this._candidate : null;
            const current = candidate || (this._applied?.revision === revision ? this._applied : null);
            if (!current) return;
            this._candidate = null;
            this._residentIr = current.room.ir;
            this._clearingIr = null;
            this._applied = current;
            if (!this._isCurrentRoomOperation(current.generation)) {
                this._syncUI?.();
                return;
            }
            this._commitRoom(current.room);
            if (current.room.projectId && current.room.projectId === this._comparison.projectId) {
                this._comparison.entries.set(current.room.layout, { room: current.room, descriptor: current.descriptor,
                    truncated: current.truncated });
            }
            this._setRoomState(current.recoveryError ? 'error' : 'ready', {
                error: current.recoveryError, truncated: current.truncated
            });
            this.updateParameters();
        } else if (status === 4) {
            this.onWasmAssetRejected(slot, 'kernel rejected the impulse response', revision);
        } else if (status === 1 && !this._candidate && this._applied?.revision === revision) {
            const hasNewRequest = this._pendingRoom || this._generatingRoom;
            this._candidate = { ...this._applied, generation: hasNewRequest ? this._applied.generation : this._generation };
            this._applied = null;
            if (!hasNewRequest) this._setRoomState('preparing');
        }
    }

    onWasmAssetRejected(slot, reason, revision, retention = {}) {
        if (this._disposed || slot !== 0 || !this._isCurrentWasmAssetOperation(slot, revision)) return;
        const rejected = this._candidate?.revision === revision ? this._candidate :
            this._applied?.revision === revision ? this._applied : null;
        if (!rejected) return;
        this._candidate = null;
        if (!retention.residentRetained) {
            this._residentIr = null;
            this._applied = null;
        }
        if (!this._isCurrentRoomOperation(rejected.generation)) return;
        this._roomOperationFailed('activate', reason, rejected.generation, rejected.room, rejected.recoveryError);
    }

    onMessage(message) {
        if (this._disposed || message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this._executionBypassed = message.state === 'bypassed';
        this._executionReason = this._executionBypassed ? message.reason : null;
        this._syncUI?.();
    }

    cleanup() {
        this._disposed = true;
        this._beginRoomOperation();
        this._disposeRoomEngine();
        this._changeComparisonRoom('');
        this._candidate = null;
        this._applied = null;
        this._disposeUI?.();
        super.cleanup();
    }

    _roomError(key) {
        const errorId = 'roomTuningReverb.' + key;
        const translated = window.uiManager?.t?.(errorId);
        return translated && translated !== errorId ? translated : ({
            stereo: 'Room Tuning Reverb requires a stereo pair. Select Stereo or another available pair.',
            roomMissing: 'Room unavailable. Open Room Tuning and select a saved room again.',
            generate: 'Could not generate reverb. Check the speakers and main seat in Room Tuning.',
            save: 'Could not save the reverb. Free some storage space and try again.',
            missing: 'Reverb missing. Restore a backup or generate it again in the app.',
            prepare: 'Could not prepare the reverb. Restore a backup or generate it again in the app.',
            activate: 'Could not apply the reverb. Try again with fewer effects.',
            recover: 'Could not restore the previous reverb. Reload the preset or generate it again.',
            disabled: 'Room Tuning Reverb cannot run because audio processing is disabled.',
            unavailable: 'Room Tuning Reverb is unavailable. Check your audio settings and restart playback.',
            wasm: 'Reverb unavailable. Update your browser or app and try again.'
        })[key];
    }

    setPreparationStatusSource(source) {
        this._sessionStatus = source;
        return () => this._syncUI();
    }

    onPipelinePositionChanged() {
        this._syncUI();
    }

    onChannelSelectionChanged() {
        this._restageRoomForFormat();
        this._syncUI();
    }

    _setStatus(message, state) {
        this._statusMessage = message;
        this._statusState = state;
        if (this._roomUI) {
            const { status } = this._roomUI;
            status.dataset.state = state;
            status.textContent = message;
            status.title = message;
            status.scrollLeft = 0;
        }
    }

    _syncUI() {
        const ui = this._roomUI;
        const { state, truncated } = this.roomIrStatus;
        const stereoError = this._executionReason === 'unsupportedChannelMode' || !this._canUseRoomIr();
        let error = this.roomIrStatus.error;
        if (stereoError) error = 'stereo';
        else if (this._executionBypassed) {
            if (this._executionReason === 'wasmUnavailable') error = 'wasm';
            else if (this._executionReason === 'rolloutDisabled') error = 'disabled';
            else error = 'unavailable';
        }
        const bypassed = !this.enabled || this._sectionEnabled === false ||
            (this.audioManager || window.audioManager)?.masterBypass;
        const active = !bypassed && !stereoError && this.appliedRoom;
        const busy = state === 'generating' || state === 'preparing';
        if (ui?.select) {
            ui.select.disabled = stereoError || this._executionBypassed;
            const unavailable = ui.select.disabled || !ui.select.value;
            for (const radio of ui.radios) radio.disabled = unavailable;
            ui.update.disabled = unavailable || busy;
        }
        if (ui) for (const input of ui.dryInputs) input.disabled = !this.de;
        const session = this._sessionStatus?.();
        if (session?.message && !bypassed && !stereoError) {
            this._setStatus(session.message, session.state);
            return;
        }
        const parts = [];
        if (error || ui?.failed) parts.push(this._roomError(error || 'roomMissing'));
        else if (state === 'generating') parts.push('Generating reverb…');
        else if (bypassed) parts.push('Processing is bypassed for this effect.');
        else if (state === 'preparing') parts.push('Preparing reverb…');
        else if (truncated) parts.push('The end of the reverb was shortened to fit the available memory.');
        else if (ui?.empty) parts.push('Create a room in Settings > Room Tuning, then select it here.');
        else if (ui && !ui.select && !this.ir) parts.push('Restore a backup that includes the preset and its impulse response.');
        if (active || this.ir) {
            const name = active ? active.roomName : this.roomName;
            const layout = active ? active.layout : this.roomLayout;
            parts.push((active ? 'Active: ' : 'Saved: ') + (layout === 'plan' ? 'Plan' : 'Current') + ' · ' + name);
        }
        const text = parts.join(' · ');
        const status = error || ui?.failed ? 'error' : bypassed ? '' : state;
        if (this._statusMessage !== text || this._statusState !== status || (ui && ui.status.textContent !== text)) {
            this._setStatus(text, status);
        }
    }

    _resetRoomSelection() {
        this._selectedRoomId = '';
        if (this._roomUI?.select) this._roomUI.select.value = '';
    }

    async _listRooms(ui) {
        try {
            const { ProjectStore } = await import('../../features/room-tuning/storage.js');
            if (this._roomUI !== ui) return;
            const rooms = new ProjectStore().list();
            ui.select.replaceChildren(new window.Option('Select a room…', ''),
                ...rooms.map(room => new window.Option(room.name, room.id)));
            if (rooms.some(room => room.id === this._selectedRoomId)) ui.select.value = this._selectedRoomId;
            else if (this._selectedRoomId) {
                this._resetRoomSelection();
                this.selectRoomLayout('', this._layout);
            }
            ui.empty = !rooms.length;
            ui.failed = false;
            if (ui.empty && this.roomIrStatus.error === 'roomMissing') {
                this._setRoomState(this._applied ? 'ready' : 'idle');
                return;
            }
        } catch (error) {
            if (this._roomUI !== ui) return;
            console.error('Room list unavailable', error);
            ui.failed = true;
            ui.select.replaceChildren();
        }
        this._syncUI();
    }

    _disposeUI() {
        this._roomUI = null;
    }

    createUI() {
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui ir-reverb-ui';
        const status = document.createElement('div');
        status.className = 'ir-reverb-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        status.style.cssText = 'white-space: nowrap; line-height: 1.4em; height: 1.4em; overflow-x: auto; scrollbar-width: none;';
        const ui = this._roomUI = { status };
        if (this._hasPlayback() && !window.location.protocol.endsWith('-extension:')) {
            const applySelection = async (force = false) => {
                await this.selectRoomLayout(this._selectedRoomId, this._layout, { force });
                if (this._roomUI === ui && this.roomIrStatus.error === 'roomMissing') this._listRooms(ui);
            };
            const room = this.createSelectControl('Room', [], '', id => {
                this._selectedRoomId = id;
                applySelection();
            });
            const select = ui.select = room.querySelector('select');
            select.style.minWidth = '0';
            select.style.flex = '1';
            select.addEventListener('focus', () => this._listRooms(ui));
            if (!this._selectedRoomId) this._layout = this.roomLayout || 'current';
            const layout = this.createRadioGroup('Layout', [
                { value: 'current', label: 'Current' }, { value: 'plan', label: 'Plan' }
            ], this._layout, value => {
                this._layout = value;
                applySelection();
            });
            ui.radios = layout.querySelectorAll('input');
            const update = ui.update = document.createElement('button');
            update.type = 'button';
            update.textContent = 'Update';
            update.addEventListener('click', () => applySelection(true));
            room.appendChild(update);
            container.append(room, layout);
            this._listRooms(ui);
        }
        const dry = this.createParameterControl('Dry Level', -96, 12, 0.1, this.dl, value => this.setParameters({ dl: value }), 'dB', 'dl');
        ui.dryInputs = dry.querySelectorAll('input');
        container.append(
            this.createParameterControl('Wet Level', -96, 12, 0.1, this.dw, value => this.setParameters({ dw: value }), 'dB', 'dw'),
            this.createCheckboxControl('Dry', this.de, value => this.setParameters({ de: value }), 'de'),
            dry,
            this.createParameterControl('Pre Delay', 0, 500, 0.1, this.pd, value => this.setParameters({ pd: value }), 'ms', 'pd'),
            status);
        this._syncUI();
        return container;
    }
}

window.RoomTuningReverbPlugin = RoomTuningReverbPlugin;
