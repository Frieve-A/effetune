import { recordDiagnosticEvent, rememberDiagnosticNames } from '../diagnostics/diagnostic-log.js';
import { NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID } from './audio-device-constants.js';
import { findPreferredOutputDevice } from './output-device-selection.js';
import { getIOSBridge, isIOSHost } from '../ios/bridge.js';

/**
 * AudioContextManager - Manages the Web Audio API context
 */
export class AudioContextManager {
    /**
     * Create a new AudioContextManager instance
     */
    constructor() {
        this.audioContext = null;
        this.offlineContext = null;
        this.workletNode = null;
        this.outputChannelCount = null;
        this.useMediaStreamOutput = false;
        this.realtimeOutputKeepaliveNode = null;
        this._realtimeOutputKeepaliveContext = null;
        this._skipAudioInitDuringSampleRateChange = false;
        this._resumeGestureHandler = null;
        this._resumePromise = null;
        this.powerStateDelegate = null;
        this._intentionalPowerSuspend = false;
        
    }

    setPowerStateDelegate(delegate) {
        this.powerStateDelegate = delegate || null;
        if (this.powerStateDelegate?.enabled) {
            this.stopResumeOnUserGesture();
        }
    }

    async _loadAudioPreferences() {
        if (window.electronIntegration && typeof window.electronIntegration.loadAudioPreferences === 'function') {
            const preferences = await window.electronIntegration.loadAudioPreferences();
            if (preferences) {
                this._setEffectiveAudioPreferences(preferences);
                return preferences;
            }
        }
        return window.audioPreferences || null;
    }

    _setEffectiveAudioPreferences(preferences) {
        if (!preferences) return null;
        window.audioPreferences = preferences;
        if (window.electronIntegration) {
            window.electronIntegration.audioPreferences = preferences;
        }
        return preferences;
    }

    _isElectronEnvironment() {
        return !!(window.electronAPI ||
            window.electronIntegration?.isElectron ||
            window.electronIntegration?.isElectronEnvironment?.());
    }

    getRenderQuantumSize(context = this.audioContext) {
        const renderQuantumSize = context?.renderQuantumSize;
        return Number.isInteger(renderQuantumSize) && renderQuantumSize >= 128
            ? renderQuantumSize
            : 128;
    }

    captureDiagnosticRequest(preferences, nativeFeed = false) {
        const input = preferences?.inputDeviceId;
        const output = preferences?.outputDeviceId || 'default';
        const replacement = output === 'default' && this.pendingDiagnosticOutput;
        this.pendingDiagnosticOutput = null;
        this.diagnosticRequest = {
            sampleRate: Number.isFinite(preferences?.sampleRate) ? preferences.sampleRate : null,
            outputChannels: Number.isInteger(preferences?.outputChannels) ? preferences.outputChannels : null,
            creationOutputSelection: output === 'default' ? 'default' : 'explicit',
            outputSelection: replacement || output !== 'default' ? 'explicit' : 'default',
            outputDeviceLabel: replacement?.label || preferences?.outputDeviceLabel || '',
            nativeFeed
        };
        this.diagnosticRequestedOutputId = replacement?.id || output;
        this.diagnosticOutputMatch = replacement ? 'unknown' : null;
        rememberDiagnosticNames('id', [input, output].filter(id => id && !['default', NO_AUDIO_INPUT_DEVICE_ID, SYSTEM_AUDIO_INPUT_DEVICE_ID].includes(id)));
        rememberDiagnosticNames('device', [preferences?.inputDeviceLabel, this.diagnosticRequest.outputDeviceLabel]);
        return {
            inputSelection: input === NO_AUDIO_INPUT_DEVICE_ID ? 'none' :
                (input && input !== 'default' ? 'explicit' : 'default'),
            inputDeviceLabel: input === NO_AUDIO_INPUT_DEVICE_ID ? '' : preferences?.inputDeviceLabel
        };
    }

    createPluginProcessorNode(context = this.audioContext, {
        channelCount = (context === this.audioContext ? this.outputChannelCount : null) ??
            context?.destination?.channelCount ?? 2
    } = {}) {
        const node = new AudioWorkletNode(context, 'plugin-processor', {
            channelCount,
            outputChannelCount: [channelCount],
            processorOptions: {
                initialOutputChannelCount: channelCount,
                maxFrameCount: this.getRenderQuantumSize(context)
            },
            channelCountMode: 'explicit',
            channelInterpretation: 'discrete'
        });
        node.addEventListener?.('processorerror', () => recordDiagnosticEvent('processorerror', {
            role: node === this.workletNode ? 'primary' : 'parallel'
        }));
        return node;
    }

    _createAudioContextWithFallback(AudioContext, audioContextOptions) {
        const fallbackOrder = ['sampleRate', 'latencyHint', 'sinkId'];
        const options = { ...audioContextOptions };
        const removedOptions = [];

        while (true) {
            try {
                return {
                    audioContext: new AudioContext(options),
                    options,
                    removedOptions
                };
            } catch (error) {
                const removableOptions = fallbackOrder.filter(option => Object.prototype.hasOwnProperty.call(options, option));
                if (!removableOptions.length) {
                    throw error;
                }

                for (const optionToRemove of removableOptions) {
                    const candidateOptions = { ...options };
                    delete candidateOptions[optionToRemove];
                    try {
                        const audioContext = new AudioContext(candidateOptions);
                        console.warn(`AudioContext rejected ${optionToRemove}; retrying without it:`, error);
                        removedOptions.push(optionToRemove);
                        return {
                            audioContext,
                            options: candidateOptions,
                            removedOptions
                        };
                    } catch {
                        // Try the next single-option fallback before removing a valid preference.
                    }
                }

                const optionToRemove = removableOptions[0];
                console.warn(`AudioContext rejected ${optionToRemove}; retrying without it:`, error);
                delete options[optionToRemove];
                removedOptions.push(optionToRemove);
            }
        }
    }
    
    /**
     * Initialize the audio context
     * @param {Object|null} audioPreferences - Preferences already selected for this reset
     * @returns {Promise<string>} - Empty string on success, error message on failure
     */
    async initAudioContext(audioPreferences = null, { nativeFeed = false } = {}) {
        try {
            // Create audio context if not exists
            if (!this.audioContext) {
                // Enhanced browser compatibility for AudioContext
                const AudioContext = window.AudioContext ||
                                    window.webkitAudioContext ||
                                    window.mozAudioContext ||
                                    window.msAudioContext;
                
                if (!AudioContext) {
                    throw new Error('Web Audio API is not supported in this browser');
                }
                
                const preferences = audioPreferences || await this._loadAudioPreferences();
                if (isIOSHost() && !nativeFeed) {
                    await getIOSBridge().request('audio.prepareOutput', {
                        channels: preferences?.outputChannels || 2, sampleRate: preferences?.sampleRate || null
                    });
                }

                const isElectron = this._isElectronEnvironment();
                this.resolvedOutputDeviceId = preferences?.outputDeviceId;
                if (isElectron && !nativeFeed && this.resolvedOutputDeviceId &&
                    this.resolvedOutputDeviceId !== 'default' && preferences.outputDeviceLabel) {
                    try {
                        const devices = await navigator.mediaDevices.enumerateDevices();
                        const device = findPreferredOutputDevice(devices, preferences);
                        if (device) this.resolvedOutputDeviceId = device.deviceId;
                    } catch (error) {
                        console.warn('Could not resolve the saved audio output:', error);
                    }
                }

                const inputSelection = this.captureDiagnosticRequest(preferences && {
                    ...preferences, outputDeviceId: this.resolvedOutputDeviceId
                }, nativeFeed);
                // Default audio context options
                let audioContextOptions = { };
                
                if (preferences?.sampleRate) {
                    audioContextOptions.sampleRate = preferences.sampleRate;
                }

                // The native driver owns device buffering. Chromium only supplies its audio feed.
                audioContextOptions.latencyHint = nativeFeed ? 'interactive' : preferences?.latencyHint || 'interactive';

                // Try to set sinkId if available (experimental Chrome/Chromium feature)
                if (nativeFeed) {
                    audioContextOptions.sinkId = {type:'none'};
                } else if (this.resolvedOutputDeviceId && this.resolvedOutputDeviceId !== 'default' &&
                    (isElectron || typeof AudioContext.prototype?.setSinkId === 'function')) {
                    audioContextOptions.sinkId = this.resolvedOutputDeviceId;
                    console.log('Attempting to use sinkId in AudioContext:', this.resolvedOutputDeviceId);
                }
                
                // Create audio context with options
                let contextResult;
                if (isElectron) {
                    try {
                        contextResult = { audioContext: new AudioContext(audioContextOptions),
                            options: audioContextOptions, removedOptions: [] };
                    } catch (error) {
                        if (typeof audioContextOptions.sinkId !== 'string' || error.name !== 'NotFoundError') throw error;
                        const { sinkId, ...defaultOptions } = audioContextOptions;
                        contextResult = { audioContext: new AudioContext(defaultOptions),
                            options: defaultOptions, removedOptions: ['sinkId'] };
                    }
                } else {
                    contextResult = this._createAudioContextWithFallback(AudioContext, audioContextOptions);
                }
                this.audioContext = contextResult.audioContext;
                this._intentionalPowerSuspend = false;
                console.log('AudioContext created with options:', contextResult.options);
                window.audioContext = this.audioContext; // Global reference
                this.nativeOwnsOutput = nativeFeed && isIOSHost();
                if (this.nativeOwnsOutput) {
                    // RemoteIO owns the physical device. WebKit runs only for a connected PCM feeder.
                    await this.audioContext.suspend();
                } else this.resumeOnUserGesture();
                if (preferences) {
                    this._setEffectiveAudioPreferences({
                        ...preferences,
                        sampleRate: this.audioContext.sampleRate,
                        ...(!isElectron && contextResult.removedOptions.includes('sinkId')
                            ? { outputDeviceId: 'default', outputDeviceLabel: '' } : {})
                    });
                }

                // Detect AudioContext interruption caused by audio device changes on macOS
                const context = this.audioContext;
                context.addEventListener?.('statechange', () => recordDiagnosticEvent('contextState', {
                    state: context.state, intentional: this._intentionalPowerSuspend
                }));
                const recordCreation = () => recordDiagnosticEvent('contextCreated', {
                    ...this.diagnosticRequest, ...inputSelection, appliedSampleRate: context.sampleRate,
                    appliedChannels: context.destination?.channelCount, removedOptions: contextResult.removedOptions
                });
                if (contextResult.removedOptions.includes('sinkId')) {
                    this.diagnosticOutputMatch = context.sinkId === '' || context.sinkId === 'default'
                        ? 'fellBackToDefault' : 'unknown';
                    recordDiagnosticEvent('outputFallback', { ...this.diagnosticRequest,
                        reason: 'contextOptionRejected', result: this.diagnosticOutputMatch });
                }
                this.audioContext.onstatechange = () => {
                    const state = this.audioContext?.state;
                    if (this.nativeOwnsOutput && state !== 'closed') return;
                    if (this.powerStateDelegate?.enabled) {
                        this.powerStateDelegate.handleContextStateChange?.({
                            state,
                            intentional: this._intentionalPowerSuspend
                        });
                        if (state === 'suspended' || state === 'interrupted') {
                            return;
                        }
                    }
                    if (state === 'suspended') {
                        this.audioContext.resume().catch(err =>
                            console.warn('[AudioContext] resume after suspended failed:', err)
                        );
                    } else if (state === 'closed') {
                        console.warn('[AudioContext] closed unexpectedly');
                        // On macOS, ctx going to 'closed' typically means HDMI failed.
                        // reset(null) cannot recover — CoreAudio renderer needs a full
                        // process restart — and reset(null) → closeAudioContext can
                        // itself hang on the same stuck state, looping.  Defer to App's
                        // macOS relaunch handler (gated by cooldown + startup grace).
                        if (window.electronAPI?.platform === 'darwin' && window.app?._doMacosRelaunch) {
                            window.app._doMacosRelaunch().catch(err =>
                                console.error('[AudioContext] _doMacosRelaunch from closed-state failed:', err)
                            );
                        } else if (window.audioManager) {
                            // Other platforms: full reinit. Pass null so _doReset does not call
                            // saveAudioPreferences (which would schedule mainWindow.reload()).
                            window.audioManager.reset(null).catch(err =>
                                console.error('[AudioContext] reset after closed-state failed:', err)
                            );
                        }
                    }
                };
                if (nativeFeed) { recordCreation(); return ''; }
                
                // Set audio context destination channel count based on preferences
                {
                    const activePreferences = window.audioPreferences || preferences;
                    if (activePreferences && activePreferences.outputChannels) {
                        // Check if requested channel count doesn't exceed the maximum supported
                        const maxChannels = this.audioContext.destination.maxChannelCount || 2;
                        const requestedChannels = activePreferences.outputChannels;
                        const actualChannels = requestedChannels > maxChannels ? maxChannels : requestedChannels;

                        // Linux Pulse can report only its server default width. Preserve
                        // the requested DSP width when MediaStream output is available.
                        this.useMediaStreamOutput = this._isElectronEnvironment() &&
                            window.electronAPI?.platform === 'linux' &&
                            requestedChannels > maxChannels && Number.isInteger(requestedChannels) &&
                            requestedChannels >= 3 && requestedChannels <= 8 &&
                            typeof this.audioContext.createMediaStreamDestination === 'function';
                        const outputChannels = this.useMediaStreamOutput ? requestedChannels : actualChannels;
                        
                        // Log channel count information
                        console.log(`Audio output: requested=${requestedChannels}, maximum=${maxChannels}, actual=${actualChannels}`);
                        
                        // Set the channel count to the appropriate value
                        this.audioContext.destination.channelCount = actualChannels;
                        this.audioContext.destination.channelInterpretation = 'discrete';
                        this.audioContext.destination.channelCountMode = 'explicit';
                        
                        // Update global audio preferences for AudioWorklet context
                        activePreferences.outputChannels = outputChannels;
                        activePreferences.sampleRate = this.audioContext.sampleRate;
                        this._setEffectiveAudioPreferences(activePreferences);
                        
                        // Notify the worklet about audio config update
                        // (Will be applied after the worklet is created)
                        this._pendingAudioConfig = {
                            outputChannels,
                            ...(this.audioContext.sampleRate !== undefined && {
                                sampleRate: this.audioContext.sampleRate
                            })
                        };
                    } else {
                        // Default to stereo (2ch)
                        this.audioContext.destination.channelCount = 2;
                        this.audioContext.destination.channelInterpretation = 'discrete';
                        this.audioContext.destination.channelCountMode = 'explicit';
                        this._setEffectiveAudioPreferences({
                            ...(activePreferences || {}),
                            sampleRate: this.audioContext.sampleRate,
                            outputChannels: 2
                        });
                        this._pendingAudioConfig = {
                            outputChannels: 2,
                            ...(this.audioContext.sampleRate !== undefined && {
                                sampleRate: this.audioContext.sampleRate
                            })
                        };
                    }
                    this.outputChannelCount = this._pendingAudioConfig.outputChannels;
                }
                recordCreation();
                
            }
            
            // Note: AudioWorklet loading is now deferred to loadAudioWorklet method
            // This allows GUI to be fully rendered before AudioWorklet is created
            
            return '';
        } catch (error) {
            console.error('Audio context initialization error:', error);
            return `Audio Error: ${error.message}`;
        }
    }

    async _addAudioWorkletModuleFromBlob(moduleUrl) {
        if (typeof fetch !== 'function' ||
            typeof Blob === 'undefined' ||
            typeof URL === 'undefined' ||
            typeof URL.createObjectURL !== 'function') {
            throw new Error('AudioWorklet Blob fallback is not available');
        }

        const response = await fetch(moduleUrl, { cache: 'no-store' });
        if (!response?.ok) {
            throw new Error(`AudioWorklet Blob fallback fetch failed: ${response?.status ?? 'unknown'}`);
        }

        const source = await response.text();
        const helperUrl = new URL('multires-spectrum.js', new URL(moduleUrl, window.location.href)).href;
        const helperResponse = await fetch(helperUrl, { cache: 'no-store' });
        if (!helperResponse?.ok) throw new Error('AudioWorklet analysis helper could not be loaded');
        const helperSource = await helperResponse.text();
        const blobUrl = URL.createObjectURL(new Blob([helperSource, '\n', source], { type: 'text/javascript' }));
        try {
            await this.audioContext.audioWorklet.addModule(blobUrl);
        } finally {
            if (typeof URL.revokeObjectURL === 'function') {
                URL.revokeObjectURL(blobUrl);
            }
        }
    }
    
    /**
     * Load audio worklet and create worklet node
     * This is separated from initAudioContext to allow GUI to be fully rendered first
     * @returns {Promise<string>} - Empty string on success, error message on failure
     */
    async loadAudioWorklet({ moduleUrl: requestedModuleUrl = null, allowBlobFallback = true } = {}) {
        try {
            if (!this.audioContext) {
                throw new Error('Audio context not initialized');
            }
            
            // Load audio worklet with absolute path
            const currentPath = window.location.pathname;
            const basePath = currentPath.substring(0, currentPath.lastIndexOf('/'));
            
            // Check if AudioWorklet is supported
            if (this.audioContext.audioWorklet) {
                try {
                    const moduleUrl = requestedModuleUrl || `${basePath}/plugins/audio-processor.js`;
                    if (isIOSHost()) {
                        await this.audioContext.audioWorklet.addModule(
                            new URL('ios-au-renderer.js', new URL(moduleUrl, window.location.href)).href
                        );
                    }
                    try {
                        // addModule performs asynchronous fetch, parse, and worklet
                        // registration. A cold but valid load must be allowed to finish;
                        // racing it with a timeout leaves the registration running while
                        // incorrectly starting the failure fallback in parallel.
                        await this.audioContext.audioWorklet.addModule(
                            new URL('multires-spectrum.js', new URL(moduleUrl, window.location.href)).href
                        );
                        await this.audioContext.audioWorklet.addModule(moduleUrl);
                    } catch (moduleError) {
                        if (!allowBlobFallback) throw moduleError;
                        if (moduleError.message?.includes('already')) {
                            throw moduleError;
                        }
                        if (!moduleError.message) {
                            throw moduleError;
                        }
                        try {
                            await this._addAudioWorkletModuleFromBlob(moduleUrl);
                        } catch (fallbackError) {
                            if (fallbackError.message?.includes('not available')) {
                                throw moduleError;
                            }
                            throw fallbackError;
                        }
                    }
                } catch (error) {
                    // If module is already registered (reconnect recovery), ignore and continue
                    if (!error.message?.includes('already')) {
                        console.error('Failed to load audio worklet module:', error);
                        throw new Error(`AudioWorklet failed to load: ${error.message}`);
                    }
                }
            } else {
                throw new Error('AudioWorklet is not supported in this browser. Please use a modern browser.');
            }
            
            this.workletNode = this.createPluginProcessorNode(this.audioContext);
            window.workletNode = this.workletNode;

            // Apply pending audio configuration if exists
            if (this._pendingAudioConfig) {
                this.workletNode.port.postMessage({
                    type: 'updateAudioConfig',
                    outputChannels: this._pendingAudioConfig.outputChannels,
                    ...(this._pendingAudioConfig.sampleRate !== undefined && {
                        sampleRate: this._pendingAudioConfig.sampleRate
                    })
                });
                this._pendingAudioConfig = null;
            }

            // We'll set up the message handler in the AudioManager class
            // to ensure proper event dispatching
            
            return '';
        } catch (error) {
            console.error('Failed to load audio worklet:', error);
            return `Audio Error: ${error.message}`;
        }
    }

    /**
     * Keep Chromium's real audio sink active while a source-generating or
     * stateful effect must process every render quantum. A zero-output
     * AudioWorkletNode is an automatic-pull node, so it prevents the browser
     * from replacing the real sink with its irregular silent-sink callbacks.
     * @param {boolean} enabled
     * @returns {boolean} Whether the requested state is active
     */
    setRealtimeOutputKeepaliveEnabled(enabled) {
        const context = this.audioContext;
        if (enabled && this.realtimeOutputKeepaliveNode &&
            this._realtimeOutputKeepaliveContext === context) {
            return true;
        }

        if (this.realtimeOutputKeepaliveNode) {
            try {
                this.realtimeOutputKeepaliveNode.port.postMessage({ type: 'stop' });
            } catch (error) {
                console.warn('[AudioContext] Failed to stop realtime output keepalive:', error);
            }
            this.realtimeOutputKeepaliveNode = null;
            this._realtimeOutputKeepaliveContext = null;
        }

        if (!enabled || !context || !this.workletNode ||
            typeof globalThis.AudioWorkletNode !== 'function') {
            return false;
        }

        try {
            this.realtimeOutputKeepaliveNode = new AudioWorkletNode(
                context,
                'realtime-output-keepalive-processor',
                {
                    numberOfInputs: 1,
                    numberOfOutputs: 0,
                    channelCount: 1,
                    channelCountMode: 'explicit',
                    channelInterpretation: 'discrete'
                }
            );
            this._realtimeOutputKeepaliveContext = context;
            return true;
        } catch (error) {
            this.realtimeOutputKeepaliveNode = null;
            this._realtimeOutputKeepaliveContext = null;
            console.warn('[AudioContext] Failed to start realtime output keepalive:', error);
            return false;
        }
    }
    
    /**
     * Create an offline audio context for rendering
     * @param {number} numberOfChannels - Number of audio channels
     * @param {number} length - Buffer length in samples
     * @param {number} sampleRate - Sample rate in Hz
     * @returns {OfflineAudioContext} - The created offline audio context
     */
    createOfflineContext(numberOfChannels, length, sampleRate) {
        // Handle browser compatibility for OfflineAudioContext
        const OfflineAudioCtx = window.OfflineAudioContext ||
                               window.webkitOfflineAudioContext ||
                               window.mozOfflineAudioContext;
        
        if (!OfflineAudioCtx) {
            throw new Error('OfflineAudioContext is not supported in this browser');
        }
        
        // Create offline context for final rendering
        // Different browsers may have different constructor signatures
        try {
            // Modern constructor with options object
            return new OfflineAudioCtx({
                numberOfChannels,
                length,
                sampleRate
            });
        } catch (error) {
            try {
                // Legacy constructor with separate arguments
                return new OfflineAudioCtx(numberOfChannels, length, sampleRate);
            } catch (legacyError) {
                throw new Error(`Failed to create OfflineAudioContext: ${legacyError.message}`);
            }
        }
    }
    
    /**
     * Close and clean up the audio context
     * @returns {Promise<void>}
     */
    async closeAudioContext() {
        this.stopResumeOnUserGesture();
        this._resumePromise = null;
        this.setRealtimeOutputKeepaliveEnabled(false);

        // Close audio context and clear global reference
        if (this.audioContext) {
            // Detach handler before close to prevent spurious 'closed' state trigger
            this.audioContext.onstatechange = null;
            // close() can hang indefinitely on macOS when HDMI is in a stuck CoreAudio
            // state (the renderer cannot release the device).  Apply a 5 s timeout and
            // continue regardless so the app does not freeze.  Any leaked resources are
            // reclaimed when the new context is created or when app.relaunch() runs.
            let closeTimerId;
            try {
                await Promise.race([
                    this.audioContext.close().finally(() => clearTimeout(closeTimerId)),
                    new Promise((_, reject) => {
                        closeTimerId = setTimeout(
                            () => reject(new Error('audioContext.close timed out after 5 s')),
                            5000
                        );
                    })
                ]);
            } catch (err) {
                console.warn('[closeAudioContext] close() failed or timed out:', err.message);
            }
            this.audioContext = null;
            this.outputChannelCount = null;
            this.useMediaStreamOutput = false;
            this._intentionalPowerSuspend = false;
            window.audioContext = null;
        }
        
        // Clear worklet node
        window.effetuneIOSPluginHost?.closeWorklet(this.workletNode);
        if (window.workletNode && (!this.workletNode || window.workletNode === this.workletNode)) {
            window.workletNode = null;
        }
        this.workletNode = null;
    }
    
    /**
     * Resume the audio context if suspended
     * @returns {Promise<void>}
     */
    async resumeAudioContext({ bypassPowerPolicy = false, resumeKind = 'unexpected-recovery' } = {}) {
        if (!bypassPowerPolicy && (this.powerStateDelegate?.enabled ||
            this.powerStateDelegate?.audioManager?.needsSystemResumeRecovery)) {
            return this.powerStateDelegate.ensureActive?.(resumeKind);
        }
        if (this.nativeOwnsOutput && !this.requiresWebAudioFeed?.()) return;
        if (this.audioContext && this.audioContext.state === 'running') {
            this._intentionalPowerSuspend = false;
            this.stopResumeOnUserGesture();
            return;
        }

        if (this.audioContext &&
            (this.audioContext.state === 'suspended' || this.audioContext.state === 'interrupted')) {
            // resume() can hang when the AudioContext's sinkId points to an HDMI device
            // that CoreAudio hasn't finished initialising yet.  Use a timeout so that
            // a reconnect-triggered reset never freezes the app.  The HDMI retry
            // mechanism will restore audio once the device is ready.
            // Issue a fresh attempt for every call. WebKit can leave a resume() made
            // outside user activation pending, and reusing only that attempt would
            // prevent a later user gesture from unlocking the context.
            const resumeAttempt = this.audioContext.resume().catch(() => {});
            if (!this._resumePromise) {
                let timerId;
                const operation = Promise.race([
                    resumeAttempt.finally(() => clearTimeout(timerId)),
                    new Promise(resolve => { timerId = setTimeout(resolve, 10000); })
                ]);
                const sharedPromise = operation.finally(() => {
                    if (this._resumePromise === sharedPromise) this._resumePromise = null;
                });
                this._resumePromise = sharedPromise;
            }
            await Promise.race([this._resumePromise, resumeAttempt]);
            if (this.audioContext?.state !== 'running') {
                console.warn('[AudioContext] resumeAudioContext: context not running after resume attempt, state:', this.audioContext?.state);
            } else {
                this._intentionalPowerSuspend = false;
                this.stopResumeOnUserGesture();
            }
        }
    }

    async suspendForPowerPolicy() {
        const context = this.audioContext;
        if (!context || context.state === 'closed') return false;
        if (context.state === 'suspended') {
            this._intentionalPowerSuspend = true;
            this.stopResumeOnUserGesture();
            return true;
        }
        this._intentionalPowerSuspend = true;
        try {
            await context.suspend();
            const suspended = context.state === 'suspended';
            if (!suspended) this._intentionalPowerSuspend = false;
            if (suspended) this.stopResumeOnUserGesture();
            return suspended;
        } catch (error) {
            this._intentionalPowerSuspend = false;
            throw error;
        }
    }

    async resumeForPowerPolicy(resumeKind = 'unexpected-recovery') {
        await this.resumeAudioContext({ bypassPowerPolicy: true, resumeKind });
        const running = this.audioContext?.state === 'running';
        if (running) this._intentionalPowerSuspend = false;
        return running;
    }

    /**
     * Register a web gesture hook that unlocks suspended AudioContexts.
     * Touch input grants user activation at pointerup/touchend, not at
     * pointerdown (which activates only for mouse), so listen on the
     * activation-granting events and keep the hook armed until the context
     * is actually running: resumeAudioContext() deregisters it on success.
     */
    resumeOnUserGesture() {
        if (this.nativeOwnsOutput || this._isElectronEnvironment() ||
            this.powerStateDelegate?.enabled ||
            this._resumeGestureHandler ||
            !this.audioContext ||
            (this.audioContext.state !== 'suspended' &&
                this.audioContext.state !== 'interrupted') ||
            typeof document === 'undefined' ||
            typeof document.addEventListener !== 'function') {
            return;
        }

        const handler = () => {
            const resume = this.resumeAudioContext();
            Promise.resolve(resume).catch(error => {
                console.warn('[AudioContext] resume on user gesture failed:', error);
            });
        };

        this._resumeGestureHandler = handler;
        document.addEventListener('pointerup', handler, { passive: true });
        document.addEventListener('touchend', handler, { passive: true });
        document.addEventListener('keydown', handler);
    }

    /**
     * Remove the pending gesture resume hook (called once resume succeeds).
     */
    stopResumeOnUserGesture() {
        if (!this._resumeGestureHandler ||
            typeof document === 'undefined' ||
            typeof document.removeEventListener !== 'function') {
            this._resumeGestureHandler = null;
            return;
        }

        document.removeEventListener('pointerup', this._resumeGestureHandler);
        document.removeEventListener('touchend', this._resumeGestureHandler);
        document.removeEventListener('keydown', this._resumeGestureHandler);
        this._resumeGestureHandler = null;
    }
    
    /**
     * Set the flag to skip audio initialization during sample rate change
     * @param {boolean} skip - Whether to skip initialization
     */
    setSkipAudioInitDuringSampleRateChange(skip) {
        this._skipAudioInitDuringSampleRateChange = skip;
    }
    
    /**
     * Get the flag to skip audio initialization during sample rate change
     * @returns {boolean} - Whether to skip initialization
     */
    getSkipAudioInitDuringSampleRateChange() {
        return this._skipAudioInitDuringSampleRateChange;
    }
}
