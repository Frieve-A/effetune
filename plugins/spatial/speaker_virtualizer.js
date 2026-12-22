const SPEAKER_VIRTUALIZER_LATENCIES = Object.freeze(['0', '128', '256', '512', '1024']);
const SPEAKER_VIRTUALIZER_DESIGN_DEBOUNCE_MS = 150;
const SPEAKER_VIRTUALIZER_STEREO_PAIRS = [null, '34', '56', '78', '910', '1112', '1314', '1516'];
const SPEAKER_VIRTUALIZER_STATUS = Object.freeze({
    preparing: 'Preparing the virtual speakers…',
    ready: 'The virtual speakers are ready.',
    designError: 'The virtual speakers could not be prepared. Adjust the settings or remove and re-add the effect.',
    activationError: 'The virtual speakers could not be activated. Try less Room Decay or a higher Latency.'
});
const SPEAKER_VIRTUALIZER_BYPASS_MESSAGES = Object.freeze({
    unsupportedSampleRate: 'Speaker Virtualizer is bypassed at this sample rate.',
    unsupportedChannelMode: 'Speaker Virtualizer requires a stereo channel pair and is bypassed.',
    wasmUnavailable: 'Speaker Virtualizer is bypassed because WebAssembly audio processing is unavailable.',
    rolloutDisabled: 'Speaker Virtualizer is bypassed because DSP processing is disabled.',
    runtimeFallback: 'Speaker Virtualizer is bypassed because audio processing was interrupted.',
    engineStopped: 'Speaker Virtualizer is bypassed because audio processing has stopped.'
});

class SpeakerVirtualizerPlugin extends PluginBase {
    static async loadDefinition() {
        const [config, layouts, { HRIR_DATA }] = await Promise.all([
            import('../../js/speaker-virtualizer/config.js'),
            import('../../js/speaker-virtualizer/layouts.js'),
            import('../../js/speaker-virtualizer/hrir-data.generated.js')
        ]);
        this.config = config;
        this.layouts = layouts;
        this.heads = HRIR_DATA.heads.map(({ id, label }) => ({ value: id, label }));
        this.angles = HRIR_DATA.angles;
    }

    static get executionCapabilities() {
        return {
            requiresWasm: true,
            supportedSampleRates: this.config.SPEAKER_VIRTUALIZER_SAMPLE_RATES,
            supportedChannelModes: ['stereo-pair', 'all']
        };
    }

    get executionCapabilities() {
        return {
            ...SpeakerVirtualizerPlugin.executionCapabilities,
            supportedChannelModes: [this.ly === '2.0' ? 'stereo-pair' : 'all'],
            minimumChannelCount: this._layoutRouting().lc
        };
    }

    constructor() {
        super('Speaker Virtualizer', 'Recreates virtual speakers for listening on headphones');
        Object.assign(this, SpeakerVirtualizerPlugin.config.SPEAKER_VIRTUALIZER_DEFAULTS);
        this.st = 100;
        this.og = 0;
        this.lt = '128';
        this._sampleRate = this._getEngineSampleRate();
        this._outputChannelCount = this._getEngineChannelCount();
        this._lfeGain = 0;
        this.fd = SpeakerVirtualizerPlugin.config.fdFor(this._sampleRate);
        this.temporalCapability = 'reset-on-resume';
        this.offlineDspAssetErrorMessageKey = 'speakerVirtualizer.error.design';
        this._runtimePromise = null;
        this._designTimer = null;
        this._designGeneration = 0;
        this._designer = null;
        this._lastDesign = null;
        this._candidateAssetRevision = null;
        this._effectiveAssetRevision = null;
        this._assetState = 0;
        this._disposed = false;
        this._statusState = '';
        this._statusMessage = '';
        this._statusElement = null;
        this._detailsElement = null;
        this._roomDecayControl = null;
        this._layoutControls = null;
        this.executionState = { state: 'pending', reason: null };
        this.registerProcessor('return data;');
        this._scheduleDesign(0);
    }

    getTemporalCapability() {
        return 'reset-on-resume';
    }

    process(_context, data) {
        return data;
    }

    _getEngineSampleRate() {
        const app = globalThis.window || globalThis;
        const value = app.audioManager?.getNativeSampleRate?.() || app.workletNode?.context?.sampleRate || app.audioContext?.sampleRate ||
            app.uiManager?.audioManager?.audioContext?.sampleRate;
        return Number.isFinite(value) && value > 0 ? value : SpeakerVirtualizerPlugin.config.HRIR_SAMPLE_RATE;
    }

    _getEngineChannelCount() {
        const app = globalThis.window || globalThis;
        return app.audioManager?.getOutputChannelCount?.() ?? app.audioManager?.outputChannelCount ??
            app.workletNode?.channelCount ?? app.audioContext?.destination?.channelCount ?? 2;
    }

    _layoutRouting() {
        return SpeakerVirtualizerPlugin.layouts.layoutRouting(this.ly);
    }

    get channel() {
        return this.ly !== undefined && this.ly !== '2.0' ? 'A' : this._stereoChannel ?? null;
    }

    set channel(value) {
        this._stereoChannel = SPEAKER_VIRTUALIZER_STEREO_PAIRS.includes(value) ? value : null;
    }

    updateParameters() {
        const previous = this._lastUpdatedChannel;
        super.updateParameters();
        const core = window.uiManager?.pipelineManager?.core;
        if (previous !== this.channel && core?.pipelineList) {
            core.routingDialog?.updateBusInfo(this, { saveHistory: false });
        }
    }

    getWorkletPluginData(parameters = this.getParameters()) {
        return { ...super.getWorkletPluginData(parameters), executionCapabilities: this.executionCapabilities };
    }

    _runtimeParameters() {
        return {
            ...super.getParameters(),
            lt: this.lt,
            fd: SpeakerVirtualizerPlugin.config.fdFor(this._sampleRate),
            st: this.st,
            og: this.og,
            ...this._layoutRouting(),
            lf: this._lfeGain,
            lg: this.lg
        };
    }

    getParameters({ sampleRate, outputChannelCount, commitSampleRate } = {}) {
        if (commitSampleRate && Number.isInteger(outputChannelCount) && outputChannelCount > 0) {
            this._outputChannelCount = outputChannelCount;
            this._renderStatus();
        }
        if (commitSampleRate && Number.isFinite(sampleRate) && sampleRate > 0 && sampleRate !== this._sampleRate) {
            this._sampleRate = sampleRate;
            this.fd = SpeakerVirtualizerPlugin.config.fdFor(sampleRate);
            this._scheduleDesign(0);
        }
        const { ly, hd, sa, su, ra, ha, hs, tc, rm, rd } = this;
        return { ...this._runtimeParameters(), ly, hd, sa, su, ra, ha, hs, tc, rm, rd };
    }

    getSerializableParameters() {
        const { lc, li, lm, cm, lf, ...parameters } = super.getSerializableParameters();
        return parameters;
    }

    setSerializedParameters(params) {
        const { ly, su, ra, ha, lg } = SpeakerVirtualizerPlugin.config.SPEAKER_VIRTUALIZER_DEFAULTS;
        super.setSerializedParameters({ ly, su, ra, ha, lg, ...params });
    }

    setParameters(params = {}) {
        if (!params || typeof params !== 'object') return;
        const previousDesign = this._designSignature();
        const previousLatency = this.lt;
        const { SPEAKER_VIRTUALIZER_HEAD_SIZE: size, SPEAKER_VIRTUALIZER_ROOM_DECAY: decay, fdFor } = SpeakerVirtualizerPlugin.config;
        const { SPEAKER_VIRTUALIZER_LAYOUTS, SURROUND_ANGLES, REAR_ANGLES, HEIGHT_ANGLES } = SpeakerVirtualizerPlugin.layouts;
        super._setValidatedParameters(params);
        if (typeof params.ly === 'string' && Object.hasOwn(SPEAKER_VIRTUALIZER_LAYOUTS, params.ly)) this.ly = params.ly;
        if (SpeakerVirtualizerPlugin.heads.some(head => head.value === params.hd)) this.hd = params.hd;
        const angle = Number(params.sa);
        if (SpeakerVirtualizerPlugin.angles.includes(angle)) this.sa = angle;
        if (SURROUND_ANGLES.includes(Number(params.su))) this.su = Number(params.su);
        if (REAR_ANGLES.includes(Number(params.ra))) this.ra = Number(params.ra);
        if (HEIGHT_ANGLES.includes(Number(params.ha))) this.ha = Number(params.ha);
        if (params.lg !== undefined) this.lg = this.parseFiniteNumber(params.lg, -24, 24, this.lg);
        if (params.hs !== undefined) this.hs = this.parseFiniteNumber(params.hs, size.min, size.max, this.hs);
        if (params.tc !== undefined) this.tc = this.parseFiniteNumber(params.tc, 0, 100, this.tc);
        if (params.rm !== undefined) this.rm = this.parseFiniteNumber(params.rm, 0, 100, this.rm);
        if (params.rd !== undefined) this.rd = this.parseFiniteNumber(params.rd, decay.min, decay.max, this.rd);
        if (params.st !== undefined) this.st = this.parseFiniteNumber(params.st, 0, 100, this.st);
        if (params.og !== undefined) this.og = this.parseFiniteNumber(params.og, -24, 24, this.og);
        if (SPEAKER_VIRTUALIZER_LATENCIES.includes(String(params.lt))) this.lt = String(params.lt);
        this.fd = fdFor(this._sampleRate);
        this.updateParameters();
        if (previousDesign !== this._designSignature()) this._scheduleDesign();
        else if (previousLatency !== this.lt) {
            this._lastDesign ??= this._registeredDesign(previousLatency);
            if (this._lastDesign) this._stageDesign(this._lastDesign);
        }
        this._renderStatus();
        this._syncControls();
    }

    _designConfig(sampleRate = this._sampleRate) {
        const { hd, sa, hs, tc, rm, rd } = this;
        const config = { sampleRate, hd, sa, hs, tc, rm, rd };
        if (this.ly !== '2.0') Object.assign(config, { ly: this.ly, su: this.su, ra: this.ra, ha: this.ha });
        return config;
    }

    _designSignature() {
        return JSON.stringify(this._designConfig());
    }

    _getRuntime() {
        this._runtimePromise ??= Promise.all([
            import('../../js/speaker-virtualizer/designer.js'),
            import('../../js/ir-library/ir-plugin-contract.js'),
            import('../../js/ir-library/ir-asset-payload.js')
        ]).then(([designer, contract, payload]) => ({ ...designer, ...contract, ...payload }));
        return this._runtimePromise;
    }

    _canDesignLive() {
        return !this._disposed && this.audioHostActive !== false && this.hasLocalAudio !== false;
    }

    _scheduleDesign(delay = SPEAKER_VIRTUALIZER_DESIGN_DEBOUNCE_MS) {
        if (!this._canDesignLive()) return;
        if (this._designTimer !== null) clearTimeout(this._designTimer);
        const generation = ++this._designGeneration;
        this._candidateAssetRevision = null;
        this._effectiveAssetRevision = null;
        this._lastDesign = null;
        this._setStatus(SPEAKER_VIRTUALIZER_STATUS.preparing, 'preparing');
        this._designTimer = setTimeout(() => {
            this._designTimer = null;
            if (this._canDesignLive() && generation === this._designGeneration && !this._registeredDesign(this.lt)) {
                this._designAndStage(generation);
            }
        }, delay);
    }

    _isCurrentDesign(generation, hydration) {
        return this._designGeneration === generation && (hydration ? hydration.isCurrent() : this._canDesignLive());
    }

    async _designAndStage(generation, hydration = null) {
        const current = () => this._isCurrentDesign(generation, hydration);
        try {
            const runtime = await this._getRuntime();
            if (!current()) return false;
            this._designer ??= runtime.createSpeakerVirtualizerDesigner();
            const result = await this._designer.design(this._designConfig(hydration?.sampleRate));
            if (!current()) return false;
            if (!hydration) this._lastDesign = result;
            return await this._stageDesign(result, generation, hydration);
        } catch (error) {
            if (!current() || error?.code === 'design-superseded') return false;
            console.error('Speaker Virtualizer design failed:', error);
            if (this._designer?.closed) this._designer = null;
            if (!hydration) {
                this._effectiveAssetRevision = null;
                this._assetState = 0;
                this.clearWasmAsset(0);
                this.updateParameters();
            }
            this._setStatus(SPEAKER_VIRTUALIZER_STATUS.designError, 'error');
            return false;
        }
    }

    _assetSignature(config, latency) {
        return JSON.stringify([1, config, latency]);
    }

    async hydrateExternalAsset(definition, mutationOptions) {
        const signature = definition?.externalAssetSignature;
        let sampleRate;
        try {
            const format = JSON.parse(signature);
            if (!Array.isArray(format) || format.length !== 3 || format[0] !== 1) return false;
            sampleRate = format[1]?.sampleRate;
        } catch {
            return false;
        }
        if (!SpeakerVirtualizerPlugin.config.SPEAKER_VIRTUALIZER_SAMPLE_RATES.includes(sampleRate)) return false;
        const isCurrent = () => !this._disposed && mutationOptions?.isCurrent?.() !== false &&
            sampleRate === this._getEngineSampleRate() && signature === this._assetSignature(this._designConfig(sampleRate), this.lt);
        if (!isCurrent()) return false;
        if (this._designTimer !== null) clearTimeout(this._designTimer);
        this._designTimer = null;
        const generation = ++this._designGeneration;
        // The host already holds the coefficients. Recreate the matching design locally,
        // including its derived LFE gain, even when the restored pipeline is inactive.
        return this._designAndStage(generation, { ...mutationOptions, signature, sampleRate, isCurrent });
    }

    _registeredDesign(latency) {
        // The extension installs its initial offline design directly into slot 0.
        // Reuse only the registered filter for this instance's current design and rate.
        if (this.ly !== '2.0') return null;
        const asset = this.getWasmAssets().get(0);
        const config = this._designConfig();
        if (!asset || !this._tracksDesignAsset(0, asset.operationRevision) ||
            asset.externalAssetSignature !== this._assetSignature(config, latency)) return null;
        const { payload } = asset;
        const taps = new DataView(payload).getUint32(8, true);
        return { payload, taps, config };
    }

    _assetDescriptor(result, latency, runtime) {
        const { config, payload, taps, tailPayload, tailTaps } = result;
        const headBlock = Number(latency);
        const processingChannels = config.ly ? SpeakerVirtualizerPlugin.layouts.layoutRouting(config.ly).lc : 2;
        const stereoFootprint = frames => runtime.estimateIrKernelCommitFootprint({
            frames,
            assetChannels: 4,
            topology: runtime.IR_ASSET_TOPOLOGY.trueStereo,
            processingChannels: 2,
            headBlock
        });
        const multichannel = processingChannels > 2;
        let footprintBytes = multichannel ? 32 + 2 * runtime.estimateIrKernelCommitFootprint({
            frames: taps,
            assetChannels: processingChannels - 1,
            topology: runtime.IR_ASSET_TOPOLOGY.matrix,
            pathCount: processingChannels - 1,
            inputCount: processingChannels,
            processingChannels: 1,
            headBlock
        }) : stereoFootprint(taps);
        if (tailPayload) footprintBytes += stereoFootprint(tailTaps);
        return {
            payload: multichannel ? runtime.packSpeakerVirtualizerAsset(payload, tailPayload) : payload,
            formatTag: runtime.IR_ASSET_FORMAT_TAG,
            headBlock,
            rateDivider: 1,
            pathCount: 0,
            inputCount: 0,
            processingChannels,
            footprintBytes,
            externalAssetSignature: this._assetSignature(config, latency)
        };
    }

    async _stageDesign(result, generation = this._designGeneration, hydration = null) {
        const latency = this.lt;
        const current = () => this._isCurrentDesign(generation, hydration) &&
            (hydration || result === this._lastDesign) && latency === this.lt;
        if (!current()) return false;
        this._candidateAssetRevision = null;
        this._effectiveAssetRevision = null;
        this._setStatus(SPEAKER_VIRTUALIZER_STATUS.preparing, 'preparing');
        try {
            const runtime = await this._getRuntime();
            if (!current()) return false;
            const descriptor = this._assetDescriptor(result, latency, runtime);
            if (hydration && descriptor.externalAssetSignature !== hydration.signature) return false;
            const commit = () => {
                if (!current()) return false;
                this._candidateAssetRevision = this.setWasmAsset(0, descriptor);
                this._lfeGain = result.lfeGain ?? 0;
                this._assetState = 1;
                if (hydration) {
                    this._lastDesign = result;
                    this._sampleRate = result.config.sampleRate;
                    this.fd = SpeakerVirtualizerPlugin.config.fdFor(this._sampleRate);
                } else this.updateParameters();
                return true;
            };
            const audioManager = window.audioManager;
            return hydration && audioManager?.withMutationOptions
                ? await audioManager.withMutationOptions(hydration, commit) : commit();
        } catch (error) {
            if (!current()) return false;
            console.error('Speaker Virtualizer asset staging failed:', error);
            this._setStatus(SPEAKER_VIRTUALIZER_STATUS.activationError, 'error');
            return false;
        }
    }

    _tracksDesignAsset(slot, operationRevision) {
        return !this._disposed && slot === 0 && this._isCurrentWasmAssetOperation(slot, operationRevision) &&
            (operationRevision === this._candidateAssetRevision || operationRevision === this._effectiveAssetRevision);
    }

    onWasmAssetState(slot, state, operationRevision) {
        if (!this._tracksDesignAsset(slot, operationRevision)) return;
        const status = state & 0xff;
        this._assetState = status;
        if (status === 1 || status === 2) {
            this._setStatus(SPEAKER_VIRTUALIZER_STATUS.preparing, 'preparing');
        } else if (status === 3) {
            this._effectiveAssetRevision = operationRevision;
            this._candidateAssetRevision = null;
            this._setStatus(SPEAKER_VIRTUALIZER_STATUS.ready, 'ready');
        } else if (status === 4) {
            this._candidateAssetRevision = null;
            this._effectiveAssetRevision = null;
            this._setStatus(SPEAKER_VIRTUALIZER_STATUS.activationError, 'error');
        }
        this.updateParameters();
        this._renderStatus();
    }

    onWasmAssetRejected(slot, reason, operationRevision) {
        if (!this._tracksDesignAsset(slot, operationRevision)) return;
        console.warn('Speaker Virtualizer asset admission rejected:', reason);
        this.onWasmAssetState(slot, 4, operationRevision);
    }

    onMessage(message) {
        if (this._disposed || message?.type !== 'dspExecutionState' || message.pluginId !== this.id ||
            message.pluginType !== this.constructor.name || message.validated !== true) return;
        this.executionState = { state: message.state, reason: message.reason || null };
        this._renderStatus();
    }

    _setStatus(message, state = '') {
        if (this._disposed) return;
        this._statusMessage = message;
        this._statusState = state;
        this._renderStatusMessage();
    }

    _renderStatus() {
        this._renderStatusMessage();
    }

    _renderStatusMessage() {
        if (!this._statusElement) return;
        const required = this._layoutRouting().lc;
        const insufficientWidth = this.ly !== '2.0' && this._outputChannelCount < required;
        const bypassed = insufficientWidth || this.executionState.state === 'bypassed';
        const reason = this.executionState.reason;
        const bypassMessage = insufficientWidth
            ? `Speaker Virtualizer is bypassed. Set Output Channels to at least ${required} in Audio Configuration for this Layout.`
            : Object.hasOwn(SPEAKER_VIRTUALIZER_BYPASS_MESSAGES, reason)
            ? SPEAKER_VIRTUALIZER_BYPASS_MESSAGES[reason]
            : 'Speaker Virtualizer is bypassed.';
        this._statusElement.textContent = bypassed ? bypassMessage : this._statusMessage;
        this._statusElement.dataset.state = bypassed ? 'error' : this._statusState;
        if (!this._detailsElement) return;
        this._detailsElement.textContent = '';
        if (!bypassed && this._assetState === 3 && this._statusState === 'ready') {
            const samples = Number(this.lt) + this.fd;
            const milliseconds = samples * 1000 / this._sampleRate;
            this._detailsElement.textContent = `${samples} samples / ${milliseconds.toFixed(1)} ms`;
        }
    }

    _syncControls() {
        if (this._roomDecayControl) this._roomDecayControl.disabled = this.rm === 0;
        if (!this._layoutControls) return;
        const layout = SpeakerVirtualizerPlugin.layouts.SPEAKER_VIRTUALIZER_LAYOUTS[this.ly];
        this._layoutControls.su.disabled = !layout.includes('Ls');
        this._layoutControls.ra.disabled = !layout.includes('Lb');
        this._layoutControls.ha.disabled = !layout.some(speaker => speaker.startsWith('Lt'));
        this._layoutControls.lg.disabled = !layout.includes('LFE');
    }

    _setLayoutFromUI(ly) {
        const { surroundDefault } = SpeakerVirtualizerPlugin.layouts;
        const previousDefault = surroundDefault(this.ly);
        const nextDefault = surroundDefault(ly);
        this.setParameters({ ly, ...(nextDefault !== null && nextDefault !== previousDefault && { su: nextDefault }) });
        this.syncUIControls();
    }

    createUI() {
        const { SPEAKER_VIRTUALIZER_HEAD_SIZE: size, SPEAKER_VIRTUALIZER_ROOM_DECAY: decay } = SpeakerVirtualizerPlugin.config;
        const { SPEAKER_VIRTUALIZER_LAYOUTS, SURROUND_ANGLES, REAR_ANGLES, HEIGHT_ANGLES } = SpeakerVirtualizerPlugin.layouts;
        const container = document.createElement('div');
        container.className = 'plugin-parameter-ui speaker-virtualizer-ui';
        const controls = document.createElement('div');
        controls.className = 'speaker-virtualizer-controls';
        const set = key => value => this.setParameters({ [key]: value });
        const fieldset = control => {
            const element = document.createElement('fieldset');
            element.className = 'speaker-virtualizer-conditional-control';
            element.appendChild(control);
            return element;
        };
        const radioAngles = (label, angles, key, prefix = '') => this.createRadioGroup(label,
            angles.map(value => ({ value, label: `${prefix}${value}°` })), this[key], set(key), key);
        const layoutOptions = window.location?.protocol === 'chrome-extension:' ? ['2.0'] : Object.keys(SPEAKER_VIRTUALIZER_LAYOUTS);
        const surround = fieldset(radioAngles('Surround Angle', SURROUND_ANGLES, 'su'));
        const rear = fieldset(radioAngles('Rear Angle', REAR_ANGLES, 'ra'));
        const height = fieldset(radioAngles('Height Angle', HEIGHT_ANGLES, 'ha', '+'));
        const lfe = fieldset(this.createParameterControl('LFE Gain', -24, 24, 0.1, this.lg, set('lg'), 'dB', 'lg'));
        this._layoutControls = { su: surround, ra: rear, ha: height, lg: lfe };
        const roomDecay = fieldset(this.createParameterControl('Room Decay', decay.min, decay.max, decay.step,
            this.rd, set('rd'), 'ms', 'rd'));
        this._roomDecayControl = roomDecay;
        const speakerControls = document.createElement('div');
        speakerControls.className = 'speaker-virtualizer-column';
        speakerControls.append(
            this.createSelectControl('Layout', layoutOptions, this.ly, value => this._setLayoutFromUI(value), 'ly'),
            radioAngles('Speaker Angle', SpeakerVirtualizerPlugin.angles, 'sa'),
            surround, rear, height, lfe
        );
        const listeningControls = document.createElement('div');
        listeningControls.className = 'speaker-virtualizer-column';
        listeningControls.append(
            this.createSelectControl('Head', SpeakerVirtualizerPlugin.heads, this.hd, set('hd'), 'hd'),
            this.createParameterControl('Head Size', size.min, size.max, size.step, this.hs, set('hs'), '%', 'hs'),
            this.createParameterControl('Tone Correction', 0, 100, 1, this.tc, set('tc'), '%', 'tc'),
            this.createParameterControl('Room', 0, 100, 1, this.rm, set('rm'), '%', 'rm'),
            roomDecay,
            this.createParameterControl('Strength', 0, 100, 1, this.st, set('st'), '%', 'st'),
            this.createParameterControl('Output Gain', -24, 24, 0.1, this.og, set('og'), 'dB', 'og'),
            this.createSelectControl('Latency', SPEAKER_VIRTUALIZER_LATENCIES.map(value => ({
                value, label: `${value} samples`
            })), this.lt, set('lt'), 'lt')
        );
        controls.append(speakerControls, listeningControls);
        this._syncControls();
        const statusLine = document.createElement('div');
        statusLine.className = 'speaker-virtualizer-status-line local-audio-only';
        const status = document.createElement('div');
        status.className = 'speaker-virtualizer-status';
        status.setAttribute('role', 'status');
        status.setAttribute('aria-live', 'polite');
        const details = document.createElement('div');
        details.className = 'speaker-virtualizer-details';
        statusLine.append(status, details);
        container.append(controls, statusLine);
        this._statusElement = status;
        this._detailsElement = details;
        this._renderStatus();
        return container;
    }

    get offlineDspAssetRequired() {
        return true;
    }

    get offlineDspAssetFromOriginal() {
        return true;
    }

    isOfflineDspAssetRequired() {
        return true;
    }

    _offlineStaleError() {
        const error = new Error('Speaker Virtualizer settings changed during offline preparation.');
        error.userMessageKey = this.offlineDspAssetErrorMessageKey;
        return error;
    }

    async resolveOfflineDspAssetRequirement({ isCurrent = () => true } = {}) {
        if (this._disposed || !isCurrent()) throw this._offlineStaleError();
        return { required: true, signature: this._designSignature(), latency: this.lt };
    }

    async createOfflineDspState({
        sampleRate, isCurrent = () => true, offlineDspAssetRequirement = null
    } = {}) {
        const signature = this._designSignature();
        const config = this._designConfig(sampleRate);
        const latency = this.lt;
        const parameters = { ...this._runtimeParameters(), fd: SpeakerVirtualizerPlugin.config.fdFor(config.sampleRate) };
        const current = () => !this._disposed && isCurrent() && signature === this._designSignature() && latency === this.lt;
        if (!current() || (offlineDspAssetRequirement && (offlineDspAssetRequirement.signature !== signature ||
            offlineDspAssetRequirement.latency !== latency))) throw this._offlineStaleError();
        let designer;
        try {
            const runtime = await this._getRuntime();
            if (!current()) throw this._offlineStaleError();
            designer = runtime.createSpeakerVirtualizerDesigner();
            const result = await designer.design(config);
            if (!current()) throw this._offlineStaleError();
            const descriptor = this._assetDescriptor(result, latency, runtime);
            parameters.lf = result.lfeGain ?? 0;
            return {
                parameters,
                assets: new Map([[0, { ...descriptor, warmupSamples: Number(latency) + parameters.fd }]]),
                offlineDspAssetRequired: true
            };
        } catch (error) {
            error.userMessageKey = this.offlineDspAssetErrorMessageKey;
            throw error;
        } finally {
            designer?.close();
        }
    }

    cleanup() {
        if (this._disposed) return;
        this._disposed = true;
        ++this._designGeneration;
        if (this._designTimer !== null) clearTimeout(this._designTimer);
        this._designTimer = null;
        this._designer?.close();
        this._designer = null;
        this._lastDesign = null;
        this._statusElement = null;
        this._detailsElement = null;
        this._roomDecayControl = null;
        this._layoutControls = null;
        this.clearWasmAsset(0);
        super.cleanup();
    }
}

globalThis.window.SpeakerVirtualizerPlugin = SpeakerVirtualizerPlugin;
